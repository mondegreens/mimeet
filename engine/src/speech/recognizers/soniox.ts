// Soniox real-time (stt-rt-v6) as a call source. Facts (Soniox WebSocket, endpoint detection, keepalive and reconnect
// documentation): raw PCM needs rate and channel count; an empty text frame ends the stream, an empty binary
// frame does not; `<end>` and `<fin>` are control tokens, always final; the keepalive is a JSON ping every quarter of the idle
// timeout (protocol pings do not count); with reconnect enabled every non-ping message after the start request is numbered from 1
// and kept until a pong confirms it; a resume sends only `reconnect` until `reconnected` names the last request received, then
// resends the rest unchanged; closing an old socket with 1000 ends the stream; with one-way translation the tokens of a finished clause
// are followed by its translation, whose tokens carry `translation_status: "translation"`. Where a clause is finished is all that is
// taken from them: Mimeet's own translator writes what is said, so their text is never used.
import { Recognizer } from './recognizer.ts';
import { RecognizerSocket } from './socket.ts';
import { REPEATS_IN_DOUBT, WordLoop } from './word-loop.ts';
import { tokens as wordsIn } from '../../voice/interpreting.ts';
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

type Token = { text: string; start_ms?: number; end_ms?: number; confidence?: number; is_final: boolean; speaker?: string; language?: string;
  translation_status?: 'original' | 'translation' | 'none' };
/** The language of the first word heard; a translation's own language says nothing of it. */
const spokenIn = (tokens: readonly Token[]): string | null => tokens.find((t) => t.language && t.translation_status !== 'translation')?.language ?? null;
/** The language most of these words are in: a phrase may begin with a word of another one. */
function mostlyIn(tokens: readonly Token[]): string | null {
  const share = new Map<string, number>();
  for (const t of tokens) if (t.language) share.set(t.language, (share.get(t.language) ?? 0) + t.text.length);
  return [...share].reduce<[string, number] | null>((most, one) => (most && most[1] >= one[1] ? most : one), null)?.[0] ?? null;
}
/** So many words in a row tell that somebody else goes on, in the other language; fewer once a side was heard in two voices. */
const ANOTHER_VOICE_WORDS = 3, KNOWN_VOICE_WORDS = 2;
/** Repeated words wait this long for the next one before they are taken as said: a loop writes several a second. */
const DOUBT_LASTS_MS = 1200;
type Cause = 'endpoint' | 'finalize' | 'drain';
type Numbered = { n: number; data: Buffer | string };
export type SonioxOptions = { url: string; key: string; startSample: number; sampleRate: number; profile: SonioxCommitProfile;
  /** Soniox's own codes for the call's expected languages, mapped by the route manifest */
  languageHints: string[]; context: { general: { key: string; value: string }[]; text: string; terms: string[] } | null;
  clientReferenceId: string; openTimeoutMs: number;
  /** Soniox's code of the language the lane is translated into: the session then tells each clause as it is finished */
  translateTo?: string | null;
  /** A side may be heard in two voices: the person's own, and what an app of theirs says for them in the language it is translated into.
   *  Then a phrase ends where the words go over from one to the other. */
  twoVoices?: boolean;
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
  /** how many of them belong to clauses already told */
  private inClauses = 0;
  /** whether the last final word is in the language translated into, and where the words of that kind began */
  private inTarget: boolean | null = null;
  private turnedAt: number | null = null;
  private twoHeard = false;
  private readonly loop = new WordLoop();
  /** the last words repeat, and may be the beginning of a loop: the phrases that ended in them wait */
  private inDoubt = false;
  private readonly waiting: { tokens: number; seq: number; tokenIndex: number; cause: Cause }[] = [];
  private wordMs = 0;
  /** how far into the sound sent to it the provider says it has gone */
  private heardMs: number | null = null;
  /** it writes one word over and over and no longer hears: nothing more is taken from it */
  private looped = false;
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
      enable_reconnect: true, client_reference_id: this.o.clientReferenceId,
      enable_speaker_diarization: true,
      ...(this.o.translateTo ? { translation: { type: 'one_way', target_language: this.o.translateTo } } : {}), ...(ctx ? { context: ctx } : {}) }));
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
    if (this.inDoubt && nowMs - this.wordMs >= DOUBT_LASTS_MS) this.believe();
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
  override get unheardMs(): number | null { return this.heardMs === null ? null : Math.max(0, Math.round(this.sentSamples * 1000 / this.sampleRate - this.heardMs)); }
  override finishPhrase(): boolean {
    if (!this.providerSession || this.finishing || this.looped) return false;
    return this.push(JSON.stringify({ type: 'finalize' }), 0);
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
    if (this.looped) { if (m.finished === true) this.markDrained('finished'); return; }
    if (typeof m.total_audio_proc_ms === 'number') this.heardMs = m.total_audio_proc_ms;
    const tokens = Array.isArray(m.tokens) ? m.tokens as Token[] : [];
    const seq = typeof m.seq === 'number' ? m.seq : this.lastSeq;
    // this response's final tokens and its terminal flag are handled together: payload first, then the end
    let partial = '';
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i]!;
      if (t.is_final) this.writtenTokens++;
      if (t.translation_status === 'translation') { if (t.is_final) this.clauseFinished(); continue; }
      if (!t.is_final) { if (!CONTROL_TOKENS.has(t.text)) partial += t.text; continue; }
      if (CONTROL_TOKENS.has(t.text)) { this.phraseEnded(seq, i, t.text === '<fin>' ? 'finalize' : 'endpoint'); continue; }
      const { repeats, loop } = this.loop.add(t);
      if (this.inDoubt && repeats < REPEATS_IN_DOUBT) this.believe();
      this.inDoubt = repeats >= REPEATS_IN_DOUBT; this.wordMs = this.networkMs;
      this.finalTokens.push(t);
      const ended = loop ? null : this.otherVoiceFrom(t);
      if (ended !== null) this.commitFinal(seq, i, 'endpoint', ended);
      if (loop) { this.leaveLoop(seq, i, loop); if (m.finished === true) this.markDrained('finished'); return; }
    }
    if (m.finished === true) { this.believe(); this.commitFinal(seq, tokens.length, this.finishing ? 'drain' : 'endpoint'); this.persist(); this.markDrained('finished'); return; }
    const open = this.finalTokens.map((t) => t.text).join('') + partial;
    if (open || partial) this.emit('partial', { provider_session: this.providerSession, text: open, language_code: spokenIn(tokens), turn_probability: null });
  }
  /** The final word just heard may be the one that tells that another voice goes on: where its words began, else null. */
  private otherVoiceFrom(word: Token): number | null {
    if (!this.o.twoVoices || !this.o.translateTo || !word.language) return null;
    const inTarget = word.language === this.o.translateTo;
    if (this.inTarget !== null && this.inTarget !== inTarget) this.turnedAt = this.finalTokens.length - 1;
    this.inTarget = inTarget;
    if (this.turnedAt === null || this.inDoubt || this.waiting.length) return null;
    const from = this.turnedAt, before = this.finalTokens.slice(0, from), enough = (words: readonly Token[]): boolean => {
      const { list, perWord } = wordsIn(words.map((t) => t.text).join(''));
      return list.length >= (this.twoHeard ? KNOWN_VOICE_WORDS : ANOTHER_VOICE_WORDS) * perWord;
    };
    if (!enough(this.finalTokens.slice(from))) return null;
    this.turnedAt = null;
    // a word or two of the other language in a phrase, or before it, are no other voice
    if (!enough(before) || (mostlyIn(before) === this.o.translateTo) === inTarget) return null;
    this.twoHeard = true;
    return from;
  }
  /** A translation follows the words it is of, so every final word before it is of a finished clause. Words that may be another voice's
   *  stay for the next one: a phrase ends before them if they are. */
  private clauseFinished(): void {
    if (this.inDoubt) return;
    const upTo = Math.max(this.inClauses, this.turnedAt ?? this.finalTokens.length);
    const words = this.finalTokens.slice(this.inClauses, upTo), timed = words.filter((t) => t.start_ms !== undefined);
    if (!timed.length) return;
    const from = this.finalTokens.slice(0, this.inClauses).reduce((n, t) => n + t.text.length, 0);
    this.inClauses = upTo;
    this.emit('clause', { provider_session: this.providerSession, text: words.map((t) => t.text).join(''), from, language_code: mostlyIn(words),
      start_s: timed[0]!.start_ms! / 1000, end_s: (timed.at(-1)!.end_ms ?? timed.at(-1)!.start_ms!) / 1000 });
  }
  private phraseEnded(seq: number, tokenIndex: number, cause: Cause): void {
    if (this.inDoubt) this.waiting.push({ tokens: this.finalTokens.length, seq, tokenIndex, cause });
    else this.commitFinal(seq, tokenIndex, cause);
  }
  /** The repeated words were said: the phrases that waited are given as they ended. */
  private believe(): void {
    this.inDoubt = false;
    let given = 0;
    for (const end of this.waiting.splice(0)) { this.commitFinal(end.seq, end.tokenIndex, end.cause, end.tokens - given); given = end.tokens; }
  }
  /** What came before the loop was said; the loop itself is not, and its sound is heard again by another session. */
  private leaveLoop(seq: number, tokenIndex: number, pieces: number): void {
    this.looped = true; this.inDoubt = false; this.waiting.length = 0;
    // words already told as clauses stay in the phrase: the listener has heard them
    this.finalTokens = this.finalTokens.slice(0, Math.max(this.inClauses, this.finalTokens.length - pieces));
    this.commitFinal(seq, tokenIndex, 'endpoint');
    this.emit('looped');
  }
  /** Gives the first `count` final tokens as a phrase; the rest, words that came after its end, stay. */
  private commitFinal(seq: number, tokenIndex: number, cause: Cause, count = this.finalTokens.length): void {
    const tokens = this.finalTokens.splice(0, count);
    this.inClauses = 0; this.turnedAt = null;
    if (!this.finalTokens.length) this.inTarget = null;
    const text = tokens.map((t) => t.text).join('');
    if (!text.trim()) {
      if (tokens.length) this.emit('health', { reason: 'empty_commit' });
      if (cause === 'finalize') this.emit('closed_empty');
      return;
    }
    const words: ProviderWord[] = [];
    for (const t of tokens) {
      if (t.start_ms === undefined) continue;
      const startS = t.start_ms / 1000, endS = (t.end_ms ?? t.start_ms) / 1000;
      const last = words.at(-1);
      if (last && !/^\s/.test(t.text) && last.type === 'word' && (t.speaker ?? null) === last.speaker_id) { last.text += t.text; last.end_s = endS; }
      else words.push({ text: t.text.trim(), start_s: startS, end_s: endS, type: 'word', speaker_id: t.speaker ?? null,
        logprob: typeof t.confidence === 'number' && t.confidence > 0 ? Math.log(t.confidence) : null });
    }
    this.emit('committed', { provider_session: this.providerSession, commit_seq: ++this.commitSeq, provider_segment_index: sonioxFinalIndex(seq, tokenIndex), text,
      language_code: mostlyIn(tokens), cause, words: words.length ? words : null });
  }
}
