import { MockServer, OPEN, sendJson, type Admission, type UpgradeRequest, type WsPeer } from './ws-host.ts';
import { waitFor, waitForValue } from '../fixtures/wait.ts';

export type SafeguardMode = 'accept' | 'ignore' | 'refuse_invalid_request' | 'refuse_throttled' | 'refuse_no_speech';

export type ScribeMockOptions = {
  apiKey?: string;
  safeguard?: SafeguardMode;
  inactivityMs?: number;
  autoCommitAudioSeconds?: number | null;
  strictProfile?: boolean;
  timestampsCarrySegmentIndex?: boolean;
};

export const SCRIBE_MODELS = ['scribe_v3_live', 'scribe_v2_realtime'];
export const SCRIBE_AUDIO_FORMATS = ['pcm_8000', 'pcm_16000', 'pcm_22050', 'pcm_24000', 'pcm_44100', 'pcm_48000', 'ulaw_8000'];
export const SCRIBE_STRATEGIES = ['manual', 'vad', 'turn_prediction'];
export const PROFILE_QUERY_PARAMS = [
  'model_id', 'audio_format', 'commit_strategy', 'end_of_turn_threshold', 'vad_silence_threshold_secs', 'include_timestamps',
  'include_language_detection', 'diarize', 'multilang_mode', 'keyterms', 'language_code', 'secondary_languages',
];
export const DOCUMENTED_QUERY_PARAMS = [
  ...PROFILE_QUERY_PARAMS, 'num_channels', 'eager_end_of_turn_threshold', 'filter_background_audio', 'keepalive_interval_ms',
  'entity_redaction', 'entity_detection', 'transcript_edit', 'token', 'no_verbatim',
];
export const MAX_KEYTERMS = 100;
export const MAX_KEYTERM_CHARS = 1000;
export const SERVER_AUTO_COMMIT_SECONDS = 36;
export const DEFAULT_INACTIVITY_MS = 15000;
/** A client commit with less sound than this since the last commit closes the session. */
export const COMMIT_MIN_SECONDS = 0.3;
const CHUNK_KEYS = ['message_type', 'audio_base_64', 'commit', 'sample_rate', 'previous_text'];

export type ChunkRecord = { index: number; commit: boolean; previousText: string | undefined; sampleRate: number; bytes: Buffer; empty: boolean };
export type ScribeWord = { text: string; start: number; end: number; type?: 'word' | 'spacing' | 'audio_event'; speaker_id?: string | null; logprob?: number | null };

function numberParam(query: URLSearchParams, name: string): number | null {
  const raw = query.get(name);
  if (raw === null) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

export function validateScribeQuery(query: URLSearchParams, strictProfile: boolean): string | null {
  const known = strictProfile ? PROFILE_QUERY_PARAMS : DOCUMENTED_QUERY_PARAMS;
  for (const name of new Set(query.keys())) if (!known.includes(name)) return `unsupported parameter ${name}`;
  const model = query.get('model_id') ?? 'scribe_v2_realtime';
  if (!SCRIBE_MODELS.includes(model)) return `unknown model_id ${model}`;
  const format = query.get('audio_format') ?? 'pcm_16000';
  if (!SCRIBE_AUDIO_FORMATS.includes(format)) return `unsupported audio_format ${format}`;
  const strategy = query.get('commit_strategy') ?? 'manual';
  if (!SCRIBE_STRATEGIES.includes(strategy)) return `unknown commit_strategy ${strategy}`;
  if (strategy === 'turn_prediction' && model !== 'scribe_v3_live') return 'turn_prediction needs scribe_v3_live';
  const endOfTurn = numberParam(query, 'end_of_turn_threshold');
  const silence = numberParam(query, 'vad_silence_threshold_secs');
  const eager = numberParam(query, 'eager_end_of_turn_threshold');
  if ((endOfTurn !== null || eager !== null) && strategy !== 'turn_prediction') return 'tuning parameter without turn_prediction';
  if (silence !== null && strategy === 'manual') return 'tuning parameter without turn_prediction';
  if (endOfTurn !== null && !(endOfTurn >= 0.7 && endOfTurn <= 0.95)) return 'end_of_turn_threshold out of range';
  if (silence !== null && !(silence >= 0.192 && silence <= 3)) return 'vad_silence_threshold_secs out of range';
  if (eager !== null && !(eager >= 0.3 && eager <= 0.95)) return 'eager_end_of_turn_threshold out of range';
  if (eager !== null && eager > (endOfTurn ?? 0.9)) return 'eager_end_of_turn_threshold above end_of_turn_threshold';
  if (query.get('multilang_mode') === 'true' && model !== 'scribe_v3_live') return 'multilang_mode needs scribe_v3_live';
  if (query.get('filter_background_audio') === 'true' && query.get('include_timestamps') === 'true') return 'filter_background_audio is incompatible with include_timestamps';
  if (query.has('secondary_languages') && !query.has('language_code')) return 'secondary_languages needs language_code';
  const terms = query.getAll('keyterms');
  if (terms.length > MAX_KEYTERMS) return 'too_many_terms';
  if (terms.reduce((sum, term) => sum + term.length, 0) > MAX_KEYTERM_CHARS) return 'too_many_characters';
  return null;
}

export class ScribeSession {
  readonly query: URLSearchParams;
  readonly peer: WsPeer;
  readonly sessionId: string;
  readonly rate: number;
  readonly chunks: ChunkRecord[] = [];
  readonly commitChunks: ChunkRecord[] = [];
  readonly serverCommits: { index: number; text: string; autoInitiated: boolean }[] = [];
  closedCode: number | null = null;
  inactivityClosed = false;
  audioBytes = 0;
  audioBytesSinceCommit = 0;
  openText = '';
  /** the session's keyterms: the query's, then each accepted `update_keyterms` */
  keyterms: string[];
  private segmentCounter = 0;

  constructor(peer: WsPeer, query: URLSearchParams, sessionId: string) {
    this.peer = peer;
    this.query = query;
    this.sessionId = sessionId;
    this.rate = Number((query.get('audio_format') ?? 'pcm_16000').split('_')[1]);
    this.keyterms = query.getAll('keyterms');
  }

  get diarize(): boolean {
    return this.query.get('diarize') === 'true';
  }

  /** phrases ended so far, by the service or by the client */
  get commits(): number { return this.segmentCounter; }

  get audioSeconds(): number {
    return this.audioBytes / 2 / this.rate;
  }

  get wireBytes(): Buffer {
    return Buffer.concat(this.chunks.map((chunk) => chunk.bytes));
  }

  get nonCommitChunks(): ChunkRecord[] {
    return this.chunks.filter((chunk) => !chunk.commit);
  }

  partial(text: string, turnProbability = 0.2): void {
    this.openText = text;
    sendJson(this.peer, { message_type: 'partial_transcript', text, turn_probability: turnProbability });
  }

  commit(text: string, withSegmentIndex = true): number {
    const index = this.segmentCounter++;
    this.openText = '';
    this.audioBytesSinceCommit = 0;
    const body: Record<string, unknown> = { message_type: 'committed_transcript', text };
    if (withSegmentIndex && this.diarize) body.segment_index = index;
    sendJson(this.peer, body);
    return index;
  }

  timestamps(index: number, text: string, words: ScribeWord[], languageCode = 'en', carryIndex = false): void {
    const body: Record<string, unknown> = {
      message_type: 'committed_transcript_with_timestamps', text, language_code: languageCode,
      words: words.map((word) => ({ type: 'word', speaker_id: null, logprob: -0.1, ...word })),
    };
    if (carryIndex) body.segment_index = index;
    sendJson(this.peer, body);
  }

  diarized(index: number, text: string, words: ScribeWord[]): void {
    sendJson(this.peer, {
      message_type: 'diarized_transcript', segment_index: index, text,
      words: words.map((word) => ({ type: 'word', speaker_id: null, logprob: -0.1, ...word })),
    });
  }

  speakersMerged(from: string, to: string): void {
    sendJson(this.peer, { message_type: 'speakers_merged', from_speaker_id: from, to_speaker_id: to });
  }

  errorEvent(type: string, message: string): void {
    sendJson(this.peer, { message_type: type, error: message });
  }

  record(chunk: ChunkRecord): void {
    this.chunks.push(chunk);
    if (chunk.commit) this.commitChunks.push(chunk);
    this.audioBytes += chunk.bytes.length;
    this.audioBytesSinceCommit += chunk.bytes.length;
  }

  drop(): void {
    this.peer.terminate();
  }

  async waitForChunks(count: number, boundMs = 5000): Promise<void> {
    await waitFor(() => this.chunks.length >= count, boundMs, `${count} chunks`);
  }

  async waitForCommitChunks(count: number, boundMs = 5000): Promise<void> {
    await waitFor(() => this.commitChunks.length >= count, boundMs, `${count} commit chunks`);
  }
}

export class ScribeMock extends MockServer {
  readonly sessions: ScribeSession[] = [];
  readonly options: Required<ScribeMockOptions>;
  readonly upgradeHeaders: Record<string, string | string[] | undefined>[] = [];
  private nextSession = 1;

  constructor(options: ScribeMockOptions = {}) {
    super();
    this.options = {
      apiKey: options.apiKey ?? 'test-elevenlabs-key',
      safeguard: options.safeguard ?? 'accept',
      inactivityMs: options.inactivityMs ?? DEFAULT_INACTIVITY_MS,
      autoCommitAudioSeconds: options.autoCommitAudioSeconds === undefined ? SERVER_AUTO_COMMIT_SECONDS : options.autoCommitAudioSeconds,
      strictProfile: options.strictProfile ?? true,
      timestampsCarrySegmentIndex: options.timestampsCarrySegmentIndex ?? false,
    };
  }

  get endpoint(): string {
    return `${this.url}/v1/speech-to-text/realtime`;
  }

  setSafeguard(mode: SafeguardMode): void {
    this.options.safeguard = mode;
  }

  protected admit(request: UpgradeRequest): Admission {
    this.upgradeHeaders.push(request.headers);
    if (request.url.pathname !== '/v1/speech-to-text/realtime') return { accepted: false, status: 404, message: 'Not Found' };
    if (request.headers['xi-api-key'] !== this.options.apiKey) return { accepted: false, status: 401, message: 'Unauthorized' };
    return { accepted: true };
  }

  protected connected(peer: WsPeer, request: UpgradeRequest): void {
    const session = new ScribeSession(peer, request.url.searchParams, `scribe-session-${this.nextSession++}`);
    this.sessions.push(session);
    const queryProblem = validateScribeQuery(request.url.searchParams, this.options.strictProfile);
    let inactivity: ReturnType<typeof setTimeout> | null = null;
    const rearm = (): void => {
      if (inactivity !== null) clearTimeout(inactivity);
      inactivity = setTimeout(() => { session.inactivityClosed = true; peer.terminate(); }, this.options.inactivityMs);
      inactivity.unref();
    };
    peer.on('close', ((code: number) => { session.closedCode = code; if (inactivity !== null) clearTimeout(inactivity); }) as (...args: never[]) => void);
    if (queryProblem !== null) { this.fail(session, 'invalid_request', queryProblem); return; }
    sendJson(peer, { message_type: 'session_started', session_id: session.sessionId, config: Object.fromEntries(request.url.searchParams) });
    rearm();
    peer.on('message', ((data: Buffer, isBinary: boolean) => { rearm(); this.onMessage(session, data, isBinary); }) as (...args: never[]) => void);
  }

  private fail(session: ScribeSession, type: string, detail: string): void {
    this.refuse(type, detail);
    session.errorEvent(type, detail);
    session.peer.close(1008, type);
  }

  /** The service's mid-session keyterm change: `{message_type: 'update_keyterms', keyterms: string[]}`, answered `keyterms_updated`
   *  with the count, or `keyterms_update_rejected` with a reason (the realtime limits: 100 terms, 1000 characters in total). */
  private updateKeyterms(session: ScribeSession, message: Record<string, unknown>): void {
    for (const key of Object.keys(message)) if (key !== 'message_type' && key !== 'keyterms') { this.fail(session, 'invalid_request', `unknown field ${key}`); return; }
    const terms = message.keyterms;
    const reject = (reason: string, detail: string): void => { this.refuse('keyterms_update_rejected', reason); sendJson(session.peer, { message_type: 'keyterms_update_rejected', reason, detail }); };
    if (!Array.isArray(terms) || terms.some((term) => typeof term !== 'string' || term.trim() === '')) { reject('invalid_keyterm', 'keyterms must be non-empty strings'); return; }
    if (terms.length > MAX_KEYTERMS) { reject('too_many_terms', `${terms.length} terms`); return; }
    if ((terms as string[]).reduce((sum, term) => sum + term.length, 0) > MAX_KEYTERM_CHARS) { reject('too_many_characters', 'over the character limit'); return; }
    session.keyterms = terms as string[];
    sendJson(session.peer, { message_type: 'keyterms_updated', keyterm_count: terms.length });
  }

  private onMessage(session: ScribeSession, data: Buffer, isBinary: boolean): void {
    if (isBinary) { this.fail(session, 'invalid_request', 'binary frame'); return; }
    let message: Record<string, unknown>;
    try { message = JSON.parse(data.toString('utf8')) as Record<string, unknown>; } catch { this.fail(session, 'invalid_request', 'not json'); return; }
    if (message.message_type === 'update_keyterms') { this.updateKeyterms(session, message); return; }
    if (message.message_type !== 'input_audio_chunk') { this.fail(session, 'invalid_request', `unknown message_type ${String(message.message_type)}`); return; }
    for (const key of Object.keys(message)) if (!CHUNK_KEYS.includes(key)) { this.fail(session, 'invalid_request', `unknown field ${key}`); return; }
    if (typeof message.commit !== 'boolean') { this.fail(session, 'invalid_request', 'commit is required'); return; }
    if (typeof message.audio_base_64 !== 'string') { this.fail(session, 'invalid_request', 'audio_base_64 is required'); return; }
    if (message.sample_rate !== session.rate) { this.fail(session, 'input_error', `sample_rate ${String(message.sample_rate)} disagrees with the session format`); return; }
    const previousText = message.previous_text;
    if (previousText !== undefined && (typeof previousText !== 'string' || session.chunks.length > 0)) {
      this.fail(session, 'invalid_request', 'previous_text is allowed on the first chunk only');
      return;
    }
    const bytes = Buffer.from(message.audio_base_64, 'base64');
    const chunk: ChunkRecord = {
      index: session.chunks.length, commit: message.commit, previousText: previousText as string | undefined,
      sampleRate: session.rate, bytes, empty: bytes.length === 0,
    };
    session.record(chunk);
    if (chunk.commit) this.onClientCommit(session);
    this.maybeAutoCommit(session);
  }

  private onClientCommit(session: ScribeSession): void {
    const mode = this.options.safeguard;
    if (mode === 'ignore') return;
    if (mode === 'refuse_invalid_request') { session.errorEvent('invalid_request', 'commit refused'); this.refuse('safeguard_commit', 'invalid_request'); return; }
    const unheard = session.audioBytesSinceCommit / 2 / session.rate;
    if (mode === 'refuse_throttled' || (session.commits > 0 && unheard < COMMIT_MIN_SECONDS)) {
      this.fail(session, 'commit_throttled', `Session closed: only ${unheard.toFixed(2)}s of uncommitted audio. You need at least 0.3s of uncommitted audio before committing.`);
      return;
    }
    if (mode === 'refuse_no_speech') { session.errorEvent('insufficient_audio_activity', 'no speech to commit'); this.refuse('safeguard_commit', 'insufficient_audio_activity'); return; }
    if (session.openText.length === 0) return;
    const text = session.openText;
    const index = session.commit(text);
    session.serverCommits.push({ index, text, autoInitiated: false });
  }

  private maybeAutoCommit(session: ScribeSession): void {
    const limit = this.options.autoCommitAudioSeconds;
    if (limit === null || session.openText.length === 0) return;
    if (session.audioBytesSinceCommit / 2 / session.rate < limit) return;
    const text = session.openText;
    const index = session.commit(text);
    session.serverCommits.push({ index, text, autoInitiated: true });
  }

  async waitForSession(count: number, boundMs = 5000): Promise<ScribeSession> {
    return waitForValue(() => this.sessions[count - 1], boundMs, `scribe session ${count}`);
  }

  sessionWithRate(rate: number): ScribeSession | undefined {
    return this.sessions.find((session) => session.rate === rate);
  }

  get openSockets(): number {
    return this.sessions.filter((session) => session.peer.readyState === OPEN).length;
  }
}
