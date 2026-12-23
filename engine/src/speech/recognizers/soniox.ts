// Soniox real-time (stt-rt-v6) as a call source. Facts (Soniox WebSocket, endpoint detection, keepalive and reconnect
// documentation): raw PCM needs rate and channel count; an empty text frame ends the stream, an empty binary
// frame does not; `<end>` and `<fin>` are control tokens, always final; the keepalive is a JSON ping every quarter of the idle
// timeout (protocol pings do not count); with reconnect enabled every non-ping message after the start request is numbered from 1
// and kept until a pong confirms it; a resume sends only `reconnect` until `reconnected` names the last request received, then
// resends the rest unchanged; closing an old socket with 1000 ends the stream.
import { Recognizer } from './recognizer.ts';
import { RecognizerSocket } from './socket.ts';
import type { SonioxCommitProfile } from '../../voice/interfaces.ts';
import type { ProviderWord, WireChunk } from '../../voice/source-events.ts';

/** A final's provider identity {session, seq, token_index} as one integer: seq × 2^20 + token index (a response holds far fewer
 *  than 2^20 tokens; seq < 2^33 keeps it a safe integer). Injective and provider-derived, never a text or sample hash. */
export function sonioxFinalIndex(seq: number, tokenIndex: number): number {
  if (!Number.isSafeInteger(seq) || seq < 0 || seq >= 2 ** 33 || !Number.isSafeInteger(tokenIndex) || tokenIndex < 0 || tokenIndex >= 2 ** 20) {
    throw new Error('soniox_final_identity_out_of_range');
  }
  return seq * 2 ** 20 + tokenIndex;
}
const CONTROL_TOKENS = new Set(['<end>', '<fin>']);
/** The largest binary frame the endpoint takes. */
const SONIOX_MAX_FRAME_BYTES = 2_097_144;

type Token = { text: string; start_ms?: number; end_ms?: number; confidence?: number; is_final: boolean; speaker?: string; language?: string };
type Numbered = { n: number; data: Buffer | string };
export type SonioxOptions = { url: string; key: string; startSample: number; sampleRate: number; profile: SonioxCommitProfile;
  /** Soniox's own codes for the call's expected languages, mapped by the route manifest */
  languageHints: string[]; context: { general: { key: string; value: string }[]; text: string; terms: string[] } | null;
  clientReferenceId: string; openTimeoutMs: number;
  /** the oldest numbered message kept for a resume, in milliseconds of audio (the lane's wire retention) */
  retentionMs: number };

export class SonioxRecognizer extends Recognizer {
  readonly provider = 'soniox' as const;
  private readonly o: SonioxOptions;
  private socket: RecognizerSocket;
  private openedAt = 0;
  private requestCount = 0;
  private ackedRequest = 0;
  private readonly sent: Numbered[] = [];
  private sentAudioMs = 0;
  private lastSeq = -1;
  private reconnectToken = '';
  private reconnectUrl = '';
  private bootstrapped = false;
  private resuming = false;
  private pingId = 0;
  private readonly pings = new Map<number, { at: number; requests: number }>();
  private lastPingMs = 0;
  private finalTokens: Token[] = [];
  private networkMs = 0;
  private commitSeq = 0;
  constructor(o: SonioxOptions) {
    super(o.startSample, o.sampleRate);
    this.o = o;
    this.socket = this.newSocket(o.url);
  }
  get lastNetworkMs(): number { return Math.max(this.networkMs, this.socket.lastNetworkMs); }
  private newSocket(url: string): RecognizerSocket {
    const socket = new RecognizerSocket({ url, headers: { Authorization: `Bearer ${this.o.key}` }, openTimeoutMs: this.o.openTimeoutMs, pingEveryMs: 0 });
    socket.on('frame', (data: string | Buffer, binary: boolean) => { if (socket === this.socket && !binary) this.onMessage(String(data)); });
    socket.on('protocol_error', (detail: string) => { if (socket === this.socket) this.emit('vendor_error', { provider: this.provider, type: 'protocol_error', message: detail, fatal: true }); });
    socket.on('closed', (c: { code: number; reason: string }) => { if (socket === this.socket && !this.resuming) this.emit('closed', { ...c, expected: this.drained }); });
    return socket;
  }
  async open(): Promise<void> {
    this.openedAt = Date.now();
    await this.socket.connect();
    const ctx = this.o.context;
    this.socket.send(JSON.stringify({ model: 'stt-rt-v6', audio_format: 'pcm_s16le', sample_rate: this.sampleRate, num_channels: 1,
      ...(this.o.languageHints.length ? { language_hints: [...new Set(this.o.languageHints)] } : {}), enable_language_identification: true,
      enable_endpoint_detection: true, max_endpoint_delay_ms: this.o.profile.max_endpoint_delay_ms, idle_timeout_ms: this.o.profile.idle_timeout_ms,
      enable_reconnect: true, client_reference_id: this.o.clientReferenceId, ...(ctx ? { context: ctx } : {}) }));
    this.providerSession = `soniox:${this.o.clientReferenceId}:${this.startSample}`;
    this.emit('ready', { provider_session: this.providerSession, cold_start_ms: Date.now() - this.openedAt });
  }
  /** Numbers and keeps one message; sent now unless a resume is in progress (then it waits for the resend). */
  private push(data: Buffer | string, audioMs: number): boolean {
    this.requestCount++;
    this.sent.push({ n: this.requestCount, data }); this.sentAudioMs += audioMs;
    // unconfirmed messages past twice the retention while a ping waits for its pong mean the pongs stopped: a resume could not
    // resend them all (audio sent before the first ping is not yet confirmable, so it is not a fault)
    if (this.sentAudioMs > 2 * this.o.retentionMs && this.sent[0]!.n > this.ackedRequest && this.pings.size > 0) {
      this.emit('vendor_error', { provider: this.provider, type: 'retention_exhausted', message: 'unconfirmed audio past retention', fatal: true });
    }
    while (this.sent.length > 1 && this.sentAudioMs > this.o.retentionMs && this.sent[0]!.n <= this.ackedRequest) {
      const dropped = this.sent.shift()!; if (Buffer.isBuffer(dropped.data)) this.sentAudioMs -= dropped.data.length / 2 / this.sampleRate * 1000;
    }
    this.persist();
    return this.resuming ? true : this.socket.send(data);
  }
  sendAudio(chunk: WireChunk): boolean {
    if (this.finishing || !this.providerSession) return false;
    if (chunk.bytes.length === 0) return true;
    if (chunk.bytes.length > SONIOX_MAX_FRAME_BYTES) throw new Error('soniox_frame_over_limit');
    const frames = chunk.range.end_exclusive - chunk.range.first;
    if (!this.push(chunk.bytes, frames * 1000 / this.sampleRate)) return false;
    this.sentSamples += frames;
    return true;
  }
  override tick(nowMs: number): void {
    if (!this.bootstrapped || this.resuming || this.drained) return;
    const period = this.o.profile.idle_timeout_ms / 4;
    for (const [id, ping] of this.pings) {
      if (nowMs - ping.at >= period) { this.pings.clear(); this.emit('health', { reason: 'ping_deadline_missed', detail: String(id) }); void this.resume(); return; }
    }
    if (nowMs - this.lastPingMs >= period) {
      this.pingId++; this.lastPingMs = nowMs; this.pings.set(this.pingId, { at: nowMs, requests: this.requestCount });
      this.socket.send(JSON.stringify({ type: 'ping', id: this.pingId }));
    }
  }
  drain(): void {
    if (this.finishing) return;
    this.finishing = true;
    this.push('', 0);
  }
  close(): void { this.socket.close(this.drained ? 1000 : 4000); }
  private persist(): void {
    this.emit('state', { key: 'soniox', payload: { reconnect_token: this.reconnectToken, last_seq: this.lastSeq,
      request_count: this.requestCount, acked_request: this.ackedRequest } });
  }
  /** The documented resume on a lost socket: a new connection to the reconnect URL, `reconnect` first, nothing else until
   *  `reconnected`, then every kept message after `last_request`, unthrottled. A prefix no longer kept is a retention fault. */
  async resume(): Promise<boolean> {
    if (this.resuming) return false;
    if (!this.reconnectUrl || !this.reconnectToken) { this.socket.terminate(); return false; }
    this.resuming = true;
    const old = this.socket;
    old.detach();
    this.socket = this.newSocket(this.reconnectUrl);
    try { await this.socket.connect(); }
    catch (error) {
      this.resuming = false;
      this.emit('vendor_error', { provider: this.provider, type: 'reconnect_failed', message: String(error instanceof Error ? error.message : error), fatal: true });
      return false;
    }
    // responses are numbered from 1: with none received yet the last one seen is 0, never a negative number the service refuses
    this.socket.send(JSON.stringify({ type: 'reconnect', reconnect_token: this.reconnectToken, last_seq: Math.max(0, this.lastSeq) }));
    return true;
  }
  private onReconnected(m: Record<string, unknown>): void {
    const lastRequest = typeof m.last_request === 'number' && Number.isSafeInteger(m.last_request) ? m.last_request : -1;
    if (typeof m.reconnect_token === 'string' && m.reconnect_token) this.reconnectToken = m.reconnect_token;
    const oldest = this.sent[0]?.n ?? this.requestCount + 1;
    if (lastRequest < 0 || lastRequest + 1 < oldest) {
      this.resuming = false; this.persist();
      this.emit('vendor_error', { provider: this.provider, type: 'retention_exhausted', message: `last_request ${lastRequest}, oldest kept ${oldest}`, fatal: true });
      return;
    }
    this.resuming = false; this.ackedRequest = Math.max(this.ackedRequest, lastRequest); this.pings.clear(); this.lastPingMs = Date.now();
    for (const message of this.sent) if (message.n > lastRequest) this.socket.send(message.data);
    this.persist();
    this.emit('health', { reason: 'resumed', detail: `resent_after_${lastRequest}` });
  }
  private onMessage(raw: string): void {
    const m = JSON.parse(raw) as Record<string, unknown>;
    this.networkMs = Date.now();
    if (typeof m.reconnect_token === 'string' && typeof m.reconnect_url === 'string' && m.type !== 'reconnected') {
      this.reconnectToken = m.reconnect_token; this.reconnectUrl = m.reconnect_url; this.bootstrapped = true; this.lastPingMs = Date.now(); this.persist();
    }
    if (m.type === 'reconnected') { this.onReconnected(m); return; }
    if (m.type === 'pong') {
      const ping = typeof m.id === 'number' ? this.pings.get(m.id) : undefined;
      if (ping) {
        for (const id of [...this.pings.keys()]) if (id <= (m.id as number)) this.pings.delete(id);
        this.ackedRequest = Math.max(this.ackedRequest, ping.requests); this.persist();
      }
      return;
    }
    if (m.error_code !== undefined || m.error_type !== undefined) {
      const type = String(m.error_type ?? 'error');
      if (type === 'connection_replaced') return;
      this.emit('vendor_error', { provider: this.provider, type, message: String(m.error_message ?? '').slice(0, 200), fatal: true });
      return;
    }
    if (typeof m.seq === 'number') { if (m.seq <= this.lastSeq) return; this.lastSeq = m.seq; }
    const tokens = Array.isArray(m.tokens) ? m.tokens as Token[] : [];
    const seq = typeof m.seq === 'number' ? m.seq : this.lastSeq;
    // this response's final tokens and its terminal flag are handled together: payload first, then the end
    let partial = '';
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i]!;
      if (!t.is_final) { if (!CONTROL_TOKENS.has(t.text)) partial += t.text; continue; }
      if (CONTROL_TOKENS.has(t.text)) { this.commitFinal(seq, i, t.text === '<fin>' ? 'finalize' : 'endpoint'); continue; }
      this.finalTokens.push(t);
    }
    if (m.finished === true) { this.commitFinal(seq, tokens.length, this.finishing ? 'drain' : 'endpoint'); this.persist(); this.markDrained('finished'); return; }
    const open = this.finalTokens.map((t) => t.text).join('') + partial;
    if (open || partial) this.emit('partial', { provider_session: this.providerSession, text: open, language_code: tokens.find((t) => t.language)?.language ?? null, turn_probability: null });
  }
  private commitFinal(seq: number, tokenIndex: number, cause: 'endpoint' | 'finalize' | 'drain'): void {
    const tokens = this.finalTokens; this.finalTokens = [];
    const text = tokens.map((t) => t.text).join('');
    if (!text.trim()) { if (tokens.length) this.emit('health', { reason: 'empty_commit' }); return; }
    const words: ProviderWord[] = [];
    for (const t of tokens) {
      if (t.start_ms === undefined) continue;
      const startS = t.start_ms / 1000, endS = (t.end_ms ?? t.start_ms) / 1000;
      const last = words.at(-1);
      if (last && !/^\s/.test(t.text) && last.type === 'word') { last.text += t.text; last.end_s = endS; }
      else words.push({ text: t.text.trim(), start_s: startS, end_s: endS, type: 'word', speaker_id: t.speaker ?? null,
        logprob: typeof t.confidence === 'number' && t.confidence > 0 ? Math.log(t.confidence) : null });
    }
    this.emit('committed', { provider_session: this.providerSession, commit_seq: ++this.commitSeq, provider_segment_index: sonioxFinalIndex(seq, tokenIndex), text,
      language_code: tokens.find((t) => t.language)?.language ?? null, cause, words: words.length ? words : null });
  }
}
