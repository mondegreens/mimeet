import { MockServer, sendJson, type Admission, type UpgradeRequest, type WsPeer } from './ws-host.ts';
import { waitFor, waitForValue } from '../fixtures/wait.ts';

export type SonioxMockOptions = {
  apiKey?: string;
  maxConcurrent?: number;
  maxStreamAudioMs?: number;
  retainResponses?: number;
};

export const SONIOX_MODEL = 'stt-rt-v6';
export const START_FIELDS = [
  'model', 'audio_format', 'sample_rate', 'num_channels', 'language_hints', 'enable_language_identification',
  'enable_endpoint_detection', 'max_endpoint_delay_ms', 'idle_timeout_ms', 'enable_reconnect', 'client_reference_id', 'context', 'translation',
  'enable_speaker_diarization',
];
export const MAX_FRAME_BYTES = 2_097_144;
export const MAX_CONTEXT_TOKENS = 8000;
export const MAX_STREAM_AUDIO_MS = 300 * 60 * 1000;

export type SonioxToken = { text: string; start_ms?: number; end_ms?: number; confidence?: number; is_final?: boolean; speaker?: string; language?: string;
  translation_status?: 'original' | 'translation' | 'none'; source_language?: string };
export type ReceivedMessage = { n: number; kind: 'audio' | 'empty_audio' | 'finalize' | 'keepalive' | 'end'; bytes: Buffer; connectionIndex: number };

export function wordTokens(words: string[], startMs: number, wordMs = 280, speaker = '1', language = 'en', isFinal = true): SonioxToken[] {
  return words.map((word, i) => ({
    text: i === 0 ? word : ` ${word}`, start_ms: startMs + i * wordMs, end_ms: startMs + i * wordMs + wordMs - 20,
    confidence: 0.9, is_final: isFinal, speaker, language,
  }));
}

/** A finished clause as a translating session sends it: its words, then their translation, which has no times. */
export function clauseTokens(words: string[], startMs: number, translation = words.join(' ').toUpperCase(), language = 'en', to = 'ru'): SonioxToken[] {
  return [...wordTokens(words, startMs, 280, '1', language).map((t, i) => ({ ...t, text: i === 0 && startMs > 0 ? ` ${t.text}` : t.text, translation_status: 'original' as const })),
    ...translation.split(' ').map((word) => ({ text: ` ${word}`, confidence: 0.9, is_final: true, language: to, source_language: language, translation_status: 'translation' as const }))];
}

export const END_TOKEN: SonioxToken = { text: '<end>', is_final: true };
export const FIN_TOKEN: SonioxToken = { text: '<fin>', is_final: true };

class Connection {
  readonly peer: WsPeer;
  readonly index: number;
  readonly isReconnect: boolean;
  reconnected = false;
  replaced = false;
  serverClosed = false;
  constructor(peer: WsPeer, index: number, isReconnect: boolean) {
    this.peer = peer;
    this.index = index;
    this.isReconnect = isReconnect;
  }
}

type StoredResponse = { seq: number; body: Record<string, unknown> };

export class SonioxStream {
  readonly id: string;
  readonly connections: Connection[] = [];
  readonly messages: ReceivedMessage[] = [];
  readonly pingIds: number[] = [];
  readonly clientCloseCodes: number[] = [];
  config: Record<string, unknown> = {};
  requests = 0;
  pongsSent = 0;
  seq = 0;
  token = '';
  audioMs = 0;
  inputEnded = false;
  finished = false;
  holdPongs = false;
  holdFinished = false;
  holdReconnected = false;
  retain = 1000;
  reportedLastRequest: number | null = null;
  dropAtRequest: number | null = null;
  idleClosed = false;
  private readonly responses: StoredResponse[] = [];
  private readonly staleTokens = new Set<string>();
  private pendingReconnected: (() => void) | null = null;

  constructor(id: string) {
    this.id = id;
  }

  get active(): Connection | null {
    for (let i = this.connections.length - 1; i >= 0; i--) {
      const candidate = this.connections[i];
      if (!candidate.replaced && !candidate.serverClosed) return candidate;
    }
    return null;
  }

  get enableReconnect(): boolean {
    return this.config.enable_reconnect === true;
  }

  get sampleRate(): number {
    return Number(this.config.sample_rate ?? 16000);
  }

  get audioBytes(): Buffer[] {
    return this.messages.filter((m) => m.kind === 'audio').map((m) => m.bytes);
  }

  get oldestRetainedSeq(): number {
    return this.responses.length === 0 ? this.seq + 1 : this.responses[0].seq;
  }

  /** The service names speakers only in a session that asked for them. */
  emit(said: SonioxToken[], extra: Record<string, unknown> = {}): number {
    const tokens = this.config.enable_speaker_diarization === true ? said : said.map(({ speaker: _speaker, ...t }) => t);
    const body: Record<string, unknown> = { tokens, final_audio_proc_ms: Math.round(this.audioMs), total_audio_proc_ms: Math.round(this.audioMs), ...extra };
    let seq = 0;
    if (this.enableReconnect) {
      seq = ++this.seq;
      body.seq = seq;
      this.responses.push({ seq, body });
      while (this.responses.length > this.retain) this.responses.shift();
    }
    const connection = this.active;
    if (connection !== null && connection.peer.readyState === 1 && (!connection.isReconnect || connection.reconnected)) sendJson(connection.peer, body);
    return seq;
  }

  emitFinalWords(words: string[], startMs: number, speaker = '1'): number {
    return this.emit([...wordTokens(words, startMs, 280, speaker), END_TOKEN]);
  }

  emitPartialWords(words: string[], startMs: number): number {
    return this.emit(wordTokens(words, startMs, 280, '1', 'en', false));
  }

  emitWithFinished(tokens: SonioxToken[]): void {
    this.emit(tokens, { finished: true });
    this.finished = true;
    this.closeActive(1000);
  }

  finish(): void {
    this.emit([], { finished: true });
    this.finished = true;
    this.closeActive(1000);
  }

  drop(): void {
    const connection = this.active;
    if (connection === null) return;
    connection.serverClosed = true;
    connection.peer.terminate();
  }

  closeActive(code: number): void {
    const connection = this.active;
    if (connection === null) return;
    connection.serverClosed = true;
    connection.peer.close(code);
  }

  releaseReconnected(): void {
    this.holdReconnected = false;
    const pending = this.pendingReconnected;
    this.pendingReconnected = null;
    if (pending !== null) pending();
  }

  deferReconnected(action: () => void): void {
    this.pendingReconnected = action;
  }

  replayAfter(lastSeq: number): StoredResponse[] {
    return this.responses.filter((response) => response.seq > lastSeq);
  }

  retire(token: string): void {
    this.staleTokens.add(token);
  }

  isStale(token: string): boolean {
    return this.staleTokens.has(token);
  }

  async waitForRequests(count: number, boundMs = 5000): Promise<void> {
    await waitFor(() => this.requests >= count, boundMs, `${count} requests`);
  }

  async waitForConnections(count: number, boundMs = 5000): Promise<void> {
    await waitFor(() => this.connections.length >= count, boundMs, `${count} connections`);
  }
}

export class SonioxMock extends MockServer {
  readonly streams: SonioxStream[] = [];
  readonly options: Required<SonioxMockOptions>;
  private nextStream = 1;
  private nextToken = 1;
  private readonly byToken = new Map<string, SonioxStream>();

  constructor(options: SonioxMockOptions = {}) {
    super();
    this.options = {
      apiKey: options.apiKey ?? 'test-soniox-key',
      maxConcurrent: options.maxConcurrent ?? 10,
      maxStreamAudioMs: options.maxStreamAudioMs ?? MAX_STREAM_AUDIO_MS,
      retainResponses: options.retainResponses ?? 1000,
    };
  }

  get endpoint(): string {
    return `${this.url}/transcribe-websocket`;
  }

  protected admit(request: UpgradeRequest): Admission {
    if (request.url.pathname !== '/transcribe-websocket' && request.url.pathname !== '/reconnect') return { accepted: false, status: 404, message: 'Not Found' };
    const bearer = request.headers.authorization;
    const viaBearer = bearer !== undefined && bearer === `Bearer ${this.options.apiKey}`;
    const viaProtocol = request.protocols.includes('soniox-api-key');
    if (viaBearer && viaProtocol) return { accepted: false, status: 400, message: 'both authentication forms' };
    const resuming = request.url.pathname === '/reconnect';
    if (!viaBearer && !viaProtocol && !resuming) return { accepted: false, status: 401, message: 'Unauthorized' };
    return { accepted: true };
  }

  protected connected(peer: WsPeer, request: UpgradeRequest): void {
    const isReconnect = request.url.pathname === '/reconnect';
    let stream: SonioxStream | null = null;
    let connection: Connection | null = null;
    let idle: ReturnType<typeof setTimeout> | null = null;
    const idleMs = (): number => Number(stream?.config.idle_timeout_ms ?? 20000);
    const arm = (): void => {
      if (stream === null || connection === null) return;
      if (idle !== null) clearTimeout(idle);
      const owner = stream;
      idle = setTimeout(() => {
        owner.idleClosed = true;
        this.sendError(peer, 408, 'request_timeout', 'idle');
        peer.close(1008);
      }, idleMs());
      idle.unref();
    };
    peer.on('close', ((code: number) => {
      if (idle !== null) clearTimeout(idle);
      if (stream !== null && connection !== null && !connection.serverClosed) {
        stream.clientCloseCodes.push(code);
        if (code === 1000 && !stream.finished) this.refuse('client_closed_1000', `stream ${stream.id} ended by a 1000 close`);
      }
    }) as (...args: never[]) => void);
    peer.on('message', ((data: Buffer, isBinary: boolean) => {
      if (connection === null) {
        if (isBinary) { this.refuse('binary_before_start', 'binary before the start request'); peer.close(1008); return; }
        const first = this.parseJson(data);
        if (first === null) { this.failStream(peer, 400, 'invalid_request', 'start message is not json'); return; }
        if (isReconnect) {
          const resumed = this.resume(peer, first);
          if (resumed === null) return;
          stream = resumed.stream;
          connection = resumed.connection;
        } else {
          const started = this.start(peer, first);
          if (started === null) return;
          stream = started.stream;
          connection = started.connection;
        }
        arm();
        return;
      }
      arm();
      this.onMessage(stream as SonioxStream, connection, data, isBinary);
    }) as (...args: never[]) => void);
  }

  private parseJson(data: Buffer): Record<string, unknown> | null {
    try {
      const parsed = JSON.parse(data.toString('utf8')) as unknown;
      return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    } catch { return null; }
  }

  private sendError(peer: WsPeer, status: number, type: string, message: string): void {
    sendJson(peer, { error_code: status, error_type: type, error_message: message, request_id: `request-${this.nextStream}` });
  }

  private failStream(peer: WsPeer, status: number, type: string, message: string): void {
    this.refuse(type, message);
    this.sendError(peer, status, type, message);
    peer.close(1008);
  }

  private validateStart(config: Record<string, unknown>): string | null {
    for (const key of Object.keys(config)) {
      if (key === 'api_key') return 'api_key in the start message is deprecated';
      if (!START_FIELDS.includes(key)) return `unsupported field ${key}`;
    }
    if (config.model !== SONIOX_MODEL) return `unknown model ${String(config.model)}`;
    if (config.audio_format !== 'pcm_s16le') return `unsupported audio_format ${String(config.audio_format)}`;
    if (!Number.isInteger(config.sample_rate) || !Number.isInteger(config.num_channels)) return 'raw audio needs sample_rate and num_channels';
    const delay = config.max_endpoint_delay_ms;
    if (delay !== undefined && !(typeof delay === 'number' && delay >= 500 && delay <= 3000)) return 'max_endpoint_delay_ms out of range';
    const idle = config.idle_timeout_ms;
    if (idle !== undefined && !(typeof idle === 'number' && idle >= 3000 && idle <= 20000)) return 'idle_timeout_ms out of range';
    const reference = config.client_reference_id;
    if (reference !== undefined && !(typeof reference === 'string' && reference.length <= 256)) return 'client_reference_id too long';
    if (config.translation !== undefined) {
      const { type, target_language: target, ...rest } = config.translation as Record<string, unknown>;
      if (type !== 'one_way' || typeof target !== 'string' || !/^[a-z]{2,3}$/.test(target) || Object.keys(rest).length) return 'translation needs type one_way and a target_language';
    }
    if (config.context !== undefined && JSON.stringify(config.context).length / 4 > MAX_CONTEXT_TOKENS) return 'context over 8000 tokens';
    return null;
  }

  private start(peer: WsPeer, config: Record<string, unknown>): { stream: SonioxStream; connection: Connection } | null {
    const problem = this.validateStart(config);
    if (problem !== null) { this.failStream(peer, 400, 'invalid_request', problem); return null; }
    const active = this.streams.filter((s) => !s.finished && s.active !== null).length;
    if (active >= this.options.maxConcurrent) { this.failStream(peer, 429, 'max_concurrent_connections_reached', 'too many streams'); return null; }
    const stream = new SonioxStream(`soniox-stream-${this.nextStream++}`);
    stream.config = config;
    stream.retain = this.options.retainResponses;
    const connection = new Connection(peer, 0, false);
    stream.connections.push(connection);
    this.streams.push(stream);
    if (stream.enableReconnect) {
      stream.token = `reconnect-token-${this.nextToken++}`;
      this.byToken.set(stream.token, stream);
      sendJson(peer, { reconnect_token: stream.token, reconnect_url: `${this.url}/reconnect` });
    }
    return { stream, connection };
  }

  private resume(peer: WsPeer, message: Record<string, unknown>): { stream: SonioxStream; connection: Connection } | null {
    const token = message.reconnect_token;
    const lastSeq = message.last_seq;
    if (message.type !== 'reconnect' || typeof token !== 'string' || typeof lastSeq !== 'number') { this.failStream(peer, 400, 'reconnect_failed', 'the first message must be reconnect'); return null; }
    const stream = this.byToken.get(token);
    if (stream === undefined || stream.isStale(token) || stream.token !== token) { this.failStream(peer, 400, 'reconnect_failed', 'stale or unknown token'); return null; }
    if (lastSeq > stream.seq || lastSeq + 1 < stream.oldestRetainedSeq) { this.failStream(peer, 400, 'reconnect_failed', 'last_seq outside the retained window'); return null; }
    const connection = new Connection(peer, stream.connections.length, true);
    const previous = stream.active;
    stream.connections.push(connection);
    if (previous !== null) {
      previous.replaced = true;
      this.sendError(previous.peer, 400, 'connection_replaced', 'replaced by a newer connection');
      previous.serverClosed = true;
      previous.peer.close(4000);
    }
    stream.retire(token);
    stream.token = `reconnect-token-${this.nextToken++}`;
    this.byToken.set(stream.token, stream);
    if (stream.reportedLastRequest !== null) stream.requests = stream.reportedLastRequest;
    const complete = (): void => {
      connection.reconnected = true;
      sendJson(peer, { type: 'reconnected', reconnect_token: stream.token, last_request: stream.requests });
      for (const response of stream.replayAfter(lastSeq)) sendJson(peer, response.body);
    };
    if (stream.holdReconnected) stream.deferReconnected(complete);
    else complete();
    return { stream, connection };
  }

  private onMessage(stream: SonioxStream, connection: Connection, data: Buffer, isBinary: boolean): void {
    if (connection.isReconnect && !connection.reconnected) {
      this.refuse('message_before_reconnected', `stream ${stream.id}`);
      connection.serverClosed = true;
      connection.peer.close(1008);
      return;
    }
    if (isBinary) { this.onAudio(stream, connection, data); return; }
    const text = data.toString('utf8');
    if (text.length === 0) { this.count(stream, connection, 'end', Buffer.alloc(0)); stream.inputEnded = true; if (!stream.holdFinished) stream.finish(); return; }
    const message = this.parseJson(data);
    if (message === null) { this.failStream(connection.peer, 400, 'invalid_request', 'not json'); return; }
    if (message.type === 'ping') {
      stream.pingIds.push(Number(message.id));
      if (!stream.holdPongs) { sendJson(connection.peer, { type: 'pong', id: message.id }); stream.pongsSent += 1; }
      return;
    }
    if (message.type === 'finalize') { this.count(stream, connection, 'finalize', Buffer.alloc(0)); return; }
    if (message.type === 'keepalive') { this.count(stream, connection, 'keepalive', Buffer.alloc(0)); return; }
    this.failStream(connection.peer, 400, 'invalid_request', `unknown message type ${String(message.type)}`);
  }

  private onAudio(stream: SonioxStream, connection: Connection, data: Buffer): void {
    if (data.length > MAX_FRAME_BYTES) { this.failStream(connection.peer, 400, 'invalid_request', 'frame over the size limit'); return; }
    if (data.length === 0) { this.refuse('empty_binary_frame', `stream ${stream.id}`); this.count(stream, connection, 'empty_audio', data); return; }
    stream.audioMs += (data.length / 2 / stream.sampleRate) * 1000;
    this.count(stream, connection, 'audio', data);
    if (stream.audioMs > this.options.maxStreamAudioMs) this.failStream(connection.peer, 413, 'max_duration_reached', 'stream duration cap');
  }

  private count(stream: SonioxStream, connection: Connection, kind: ReceivedMessage['kind'], bytes: Buffer): void {
    stream.requests += 1;
    stream.messages.push({ n: stream.requests, kind, bytes, connectionIndex: connection.index });
    if (stream.dropAtRequest !== null && stream.requests === stream.dropAtRequest) { stream.dropAtRequest = null; stream.drop(); }
  }

  async waitForStream(count: number, boundMs = 5000): Promise<SonioxStream> {
    return waitForValue(() => this.streams[count - 1], boundMs, `soniox stream ${count}`);
  }
}
