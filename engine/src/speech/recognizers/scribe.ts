// ElevenLabs Scribe realtime (scribe_v3_live) as a call source. Facts (ElevenLabs realtime speech-to-text documentation, checked
// 2026): `turn_prediction` must be requested explicitly and only scribe_v3_live accepts it; committed text never waits for
// its timestamps or diarization, which follow in commit order and may never come (only the diarized message names its segment
// index, so metadata is joined to its commit by commit order, and by segment index where both carry one); a phrase may be closed
// with no words, and its metadata still follows; the server closes after 15 s without a client message, so audio, silence included,
// flows for the whole session. `previous_text` is never sent: sessions given the last words of the call can show text
// within 0.3 s, before they could have heard anything, and never commit it.
// Manual commits follow the last sent audio in three cases: the speaker pauses where a sentence, or a long enough piece of the speech,
// is complete (the service itself waits about a second longer to call a phrase over), a speaker has talked past the configured age
// without a committed phrase (the safeguard), or the owner asks for a phrase whose text stands still. At most one is outstanding; a refused or unanswered one is
// reported and further ones wait for the next commit, so no word is dropped and the session stays. A commit with less than 0.3 s of
// sound since the last one ends the session (`commit_throttled`; the service documentation does not mention it).
import { Recognizer } from './recognizer.ts';
import { RecognizerSocket } from './socket.ts';
import { withPlainStops } from '../plain-stops.ts';
import type { ScribeCommitProfile } from '../../voice/interfaces.ts';
import type { ProviderWord, WireChunk } from '../../voice/source-events.ts';

/** PCM rates the realtime endpoint accepts as `pcm_<rate>`. */
export const SCRIBE_PCM_RATES: readonly number[] = [8000, 16000, 22050, 24000, 44100, 48000];
export const SCRIBE_KEYTERMS_MAX = 100;
export const SCRIBE_KEYTERMS_CHARS = 1000;
/** Error message types the endpoint documents; each ends or refuses something specific. */
const SCRIBE_ERRORS = new Set(['error', 'auth_error', 'quota_exceeded', 'commit_throttled', 'unaccepted_terms', 'rate_limited', 'queue_overflow',
  'resource_exhausted', 'session_time_limit_exceeded', 'input_error', 'invalid_request', 'chunk_size_exceeded', 'insufficient_audio_activity',
  'transcriber_error']);
/** A pause that may end an older clause, and one long enough without a clause end; the second only for a phrase this many times older
 *  than a piece need be. */
const PIECE_PAUSE_MS = 300, PIECE_LONG_PAUSE_MS = 600, PIECE_LONG_AGE = 1.6;
/** Quiet this long is a pause: the open text is reported as likely complete. */
const PAUSE_MS = 150;
/** A pause that ends a finished sentence: as long as the open text may lag behind the sound, so the text is all that was said. */
const SENTENCE_PAUSE_MS = 500;
/** With less speech than this in it a phrase is left to the service. It writes a full stop after almost any draft and, over a quiet
 *  moment, a word nobody said ("Yes."), which it takes back itself; ended here, that word became a phrase, and the quiet after it
 *  the next one. */
const SENTENCE_MIN_SAID_MS = 1500;
/** The service's own estimate that the turn is over, from which a pause counts as a clause end. */
const PIECE_TURN_PROBABILITY = 0.5;
/** Quiet is this far below the loudest of the recent speech, or below any speech at all (of 16-bit full scale); the memory of the
 *  loudest halves over this time. */
const QUIET_SHARE = 0.1, QUIET_LEVEL = 30, LOUDEST_HALVES_MS = 10_000;
/** Three dots are no end: the service writes them where the speaker broke off. */
const SENTENCE_END = /(?<!\.)[.!?؟।。！？][\p{Pe}\p{Pf}"']*\s*$/u;
const CLAUSE_END = /[.!?…;:,،؛؟।—、。！？；：，][\p{Pe}\p{Pf}"']*\s*$/u;
/** The last word holds a digit: more of the number may follow. */
const NUMBER_END = /\p{N}\S*\s*$/u;
/** Errors after which the session keeps running. */
const SCRIBE_NONFATAL = new Set(['insufficient_audio_activity']);

export type ScribeOptions = { url: string; key: string; startSample: number; sampleRate: number; profile: ScribeCommitProfile;
  /** open text this old may be ended at a pause as a finished piece */
  pieceAfterMs: number;
  keyterms: string[]; openTimeoutMs: number; pingEveryMs: number;
  /** the languages to expect, base codes; none, and it guesses among all it knows, wrongly for many a short phrase. A phrase in
   *  another language keeps its words and is marked as one of these. */
  languages?: readonly string[];
  /** commits still waiting for their metadata, at most */
  pendingMetadata: number };

export function scribeUrl(o: Pick<ScribeOptions, 'url' | 'sampleRate' | 'profile' | 'keyterms' | 'languages'>): string {
  if (!SCRIBE_PCM_RATES.includes(o.sampleRate)) throw new Error(`format_unsupported: pcm_${o.sampleRate}`);
  checkKeyterms(o.keyterms);
  const q = new URLSearchParams({ model_id: 'scribe_v3_live', audio_format: `pcm_${o.sampleRate}`, commit_strategy: o.profile.strategy,
    end_of_turn_threshold: String(o.profile.end_of_turn_threshold), vad_silence_threshold_secs: String(o.profile.vad_silence_threshold_secs),
    include_timestamps: 'true', include_language_detection: 'true', diarize: 'true', multilang_mode: 'true' });
  const [first, ...others] = o.languages ?? [];
  if (first) q.set('language_code', first);
  for (const language of others) q.append('secondary_languages', language);
  for (const term of o.keyterms) q.append('keyterms', term);
  return `${o.url}?${q}`;
}
function checkKeyterms(keyterms: string[]): void {
  if (keyterms.length > SCRIBE_KEYTERMS_MAX || keyterms.join('').length > SCRIBE_KEYTERMS_CHARS) throw new Error('glossary_over_scribe_limit');
}

/** Provider words (none when the message carries no list), or null when the list or any word is malformed (the item is dropped as
 *  a health observation, the session stays). */
function words(raw: unknown): ProviderWord[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return null;
  const out: ProviderWord[] = [];
  for (const w of raw as Record<string, unknown>[]) {
    if (!w || typeof w.text !== 'string' || typeof w.start !== 'number' || typeof w.end !== 'number' || !(w.end >= w.start) || w.start < 0) return null;
    const type = w.type === 'spacing' || w.type === 'audio_event' ? w.type : 'word';
    out.push({ text: w.text, start_s: w.start, end_s: w.end, type, speaker_id: typeof w.speaker_id === 'string' ? w.speaker_id : null,
      logprob: typeof w.logprob === 'number' ? w.logprob : null });
  }
  return out;
}

type Awaiting = { seq: number; index: number | null; text: string; timestamps: boolean; diarization: boolean };
const sameText = (a: string, b: string) => a.normalize('NFC').replace(/\s+/g, ' ').trim() === b.normalize('NFC').replace(/\s+/g, ' ').trim();

export class ScribeRecognizer extends Recognizer {
  readonly provider = 'elevenlabs' as const;
  private readonly o: ScribeOptions;
  private readonly socket: RecognizerSocket;
  private openedAt = 0;
  /** open partial text since the last commit, and when it first appeared */
  private openText = '';
  private openSince = 0;
  /** the language of the open text, and the text last reported as standing at a pause */
  private openLanguage: string | null = null;
  private pausedText = '';
  private lastTurnProbability = 0;
  private lastCommitHr: bigint | null = null;
  /** the manual commit waiting for its answer, and the cause its phrase will carry */
  private asked: { ms: number; cause: 'safeguard' | 'finalize' } | null = null;
  private askingSuspended = false;
  private drainCommitSentMs = 0;
  /** loudness of the recent speech, how much of the last sent audio was quiet, and how much of the open phrase was not */
  private loudest = 0;
  private quietMs = 0;
  private saidMs = 0;
  private commitSeq = 0;
  /** non-empty commits in commit order, until both metadata messages arrived */
  private readonly awaiting: Awaiting[] = [];
  commitsSeen = 0;
  constructor(o: ScribeOptions) {
    super(o.startSample, o.sampleRate);
    this.o = o;
    this.socket = new RecognizerSocket({ url: scribeUrl(o), headers: { 'xi-api-key': o.key }, openTimeoutMs: o.openTimeoutMs, pingEveryMs: o.pingEveryMs });
    this.socket.on('frame', (data: string | Buffer, binary: boolean) => { if (!binary) this.onMessage(String(data)); });
    this.socket.on('protocol_error', (detail: string) => this.emit('vendor_error', { provider: this.provider, type: 'protocol_error', message: detail, fatal: true }));
    this.socket.on('closed', (c: { code: number; reason: string }) => this.emit('closed', { ...c, expected: this.drained }));
  }
  get lastNetworkMs(): number { return this.socket.lastNetworkMs; }
  async open(): Promise<void> { this.openedAt = Date.now(); await this.socket.connect(); }
  sendAudio(chunk: WireChunk): boolean {
    if (this.finishing || !this.providerSession) return false;
    const message = { message_type: 'input_audio_chunk', audio_base_64: chunk.bytes.toString('base64'), commit: false, sample_rate: this.sampleRate };
    if (!this.socket.send(JSON.stringify(message))) return false;
    this.sentSamples += chunk.range.end_exclusive - chunk.range.first;
    this.listen(chunk.bytes);
    this.atPause(Date.now());
    return true;
  }
  /** Follows how loud the sent audio (mono, 16-bit) is, to know a pause. */
  private listen(pcm: Buffer): void {
    const samples = pcm.length >> 1, ms = samples * 1000 / this.sampleRate;
    if (!samples) return;
    let sum = 0, counted = 0;
    for (let i = 0; i < samples; i += 4) { const v = pcm.readInt16LE(i * 2); sum += v * v; counted++; }
    const level = Math.sqrt(sum / counted);
    this.loudest = Math.max(level, this.loudest * 2 ** (-ms / LOUDEST_HALVES_MS));
    if (level <= Math.max(QUIET_LEVEL, this.loudest * QUIET_SHARE)) this.quietMs += ms; else { this.quietMs = 0; this.saidMs += ms; }
  }
  /** What a pause means for the open text: it is reported as likely complete, and ended where it is complete: a finished sentence
   *  soon, an older piece at a clause end, a much older one at a longer pause. Never after a number, which may go on. */
  private atPause(nowMs: number): void {
    if (this.quietMs < PAUSE_MS) { this.pausedText = ''; return; }
    if (!this.openSince) return;
    if (this.openText !== this.pausedText) { this.pausedText = this.openText; this.emit('paused', { text: this.openText, language_code: this.openLanguage }); }
    if (this.quietMs < PIECE_PAUSE_MS || NUMBER_END.test(this.openText)) return;
    // the service is ending the phrase itself: asked as well, it would find no sound left to end and close the session
    if (this.lastTurnProbability >= this.o.profile.end_of_turn_threshold) return;
    const age = nowMs - this.openSince, after = this.o.pieceAfterMs;
    const sentence = this.quietMs >= SENTENCE_PAUSE_MS && this.saidMs >= SENTENCE_MIN_SAID_MS && (SENTENCE_END.test(this.openText) || this.lastTurnProbability >= PIECE_TURN_PROBABILITY);
    if (sentence || (age >= after && CLAUSE_END.test(this.openText)) || (age >= after * PIECE_LONG_AGE && this.quietMs >= PIECE_LONG_PAUSE_MS)) this.askToCommit(nowMs, 'finalize');
  }
  private commitChunk(): boolean {
    return this.socket.send(JSON.stringify({ message_type: 'input_audio_chunk', audio_base_64: '', commit: true, sample_rate: this.sampleRate }));
  }
  override tick(nowMs: number): void {
    if (!this.providerSession) return;
    const p = this.o.profile;
    // a drain commit the service does not answer is not waited for longer than a safeguard reply: the owner's bound decides the rest
    if (this.finishing) {
      if (this.drainCommitSentMs && nowMs - this.drainCommitSentMs >= p.safeguard_reply_timeout_ms) {
        this.drainCommitSentMs = 0; this.emit('health', { reason: 'commit_safeguard_unavailable', detail: 'drain_commit_unanswered' }); this.checkDrained();
      }
      return;
    }
    if (this.asked && nowMs - this.asked.ms >= p.safeguard_reply_timeout_ms) this.askingFailed('no_commit_reply');
    if (!this.openText.trim() || !this.openSince) return;
    if (nowMs - this.openSince < p.safeguard_after_ms) return;
    this.askToCommit(nowMs, 'safeguard');
  }
  override finishPhrase(nowMs: number): boolean { return !!this.providerSession && !this.finishing && this.askToCommit(nowMs, 'finalize'); }
  private askToCommit(nowMs: number, cause: 'safeguard' | 'finalize'): boolean {
    if (this.askingSuspended || this.asked || !this.commitChunk()) return false;
    this.asked = { ms: nowMs, cause }; this.persist();
    return true;
  }
  private askingFailed(detail: string): void {
    this.asked = null; this.askingSuspended = true; this.persist();
    this.emit('health', { reason: 'commit_safeguard_unavailable', detail });
  }
  drain(): void {
    if (this.finishing) return;
    this.finishing = true;
    // audio sent in the last moments may still become text whose partial has not arrived: once any audio was sent, or text is open,
    // the final commit goes out and completion waits for its answer and for the metadata of every commit
    if ((this.sentSamples > 0 || this.openText.trim()) && this.commitChunk()) this.drainCommitSentMs = Date.now();
    this.checkDrained();
  }
  close(): void { this.socket.close(this.drained ? 1000 : 4000); }
  /** A changed glossary mid-session; the service answers keyterms_updated or keyterms_update_rejected. */
  updateKeyterms(keyterms: string[]): boolean {
    checkKeyterms(keyterms);
    return this.socket.send(JSON.stringify({ message_type: 'update_keyterms', keyterms }));
  }
  private persist(): void {
    this.emit('state', { key: 'scribe', payload: { last_commit_hr: this.lastCommitHr?.toString() ?? null, outstanding_safeguard: this.asked !== null,
      commits_seen: this.commitsSeen } });
  }
  private onMessage(raw: string): void {
    const m = withPlainStops(JSON.parse(raw) as Record<string, unknown>);
    const type = String(m.message_type ?? '');
    if (SCRIBE_ERRORS.has(type)) { this.onError(type, String(m.error ?? m.message ?? '')); return; }
    switch (type) {
      case 'session_started': {
        const config = (m.config ?? {}) as Record<string, unknown>;
        if ((config.sample_rate !== undefined && config.sample_rate !== this.sampleRate) ||
            (config.audio_format !== undefined && config.audio_format !== `pcm_${this.sampleRate}`)) throw new Error('scribe_negotiated_format_mismatch');
        if (typeof m.session_id !== 'string' || !m.session_id) throw new Error('scribe_session_without_id');
        this.providerSession = m.session_id; this.lastCommitHr = process.hrtime.bigint();
        this.emit('ready', { provider_session: this.providerSession, cold_start_ms: Date.now() - this.openedAt });
        return;
      }
      case 'partial_transcript': {
        const text = typeof m.text === 'string' ? m.text : '';
        if (text.trim() && !this.openText.trim()) this.openSince = Date.now();
        if (!text.trim()) this.openSince = 0;
        this.openText = text; this.openLanguage = typeof m.language_code === 'string' ? m.language_code : null;
        this.lastTurnProbability = typeof m.turn_probability === 'number' ? m.turn_probability : 0;
        this.emit('partial', { provider_session: this.providerSession, text, language_code: typeof m.language_code === 'string' ? m.language_code : null,
          turn_probability: typeof m.turn_probability === 'number' ? m.turn_probability : null });
        this.atPause(Date.now());
        return;
      }
      case 'committed_transcript': this.onCommitted(m); return;
      case 'committed_transcript_with_timestamps': this.onMetadata(m, 'timestamps'); return;
      case 'diarized_transcript': this.onMetadata(m, 'diarization'); return;
      case 'keyterms_updated': return;
      case 'keyterms_update_rejected': this.emit('health', { reason: 'keyterms_rejected', detail: String(m.reason ?? m.error ?? '') }); return;
      case 'speakers_merged':
        if (typeof m.from_speaker_id === 'string' && typeof m.to_speaker_id === 'string') {
          this.emit('speakers_merged', { provider_session: this.providerSession, from_speaker_id: m.from_speaker_id, to_speaker_id: m.to_speaker_id });
        }
        return;
      default: return;
    }
  }
  private onCommitted(m: Record<string, unknown>): void {
    if (typeof m.text !== 'string' || !this.providerSession) { this.emit('health', { reason: 'protocol_item_dropped', detail: 'committed_transcript' }); return; }
    const index = typeof m.segment_index === 'number' && Number.isSafeInteger(m.segment_index) && m.segment_index >= 0 ? m.segment_index : null;
    // every commit is handled alike whatever caused it; the cause is the best known one
    const cause = this.finishing ? 'drain' : this.asked ? this.asked.cause
      : this.lastTurnProbability >= this.o.profile.end_of_turn_threshold ? 'turn_prediction' : 'vad_silence';
    this.commitsSeen++; this.lastCommitHr = process.hrtime.bigint();
    this.phraseClosed();
    if (!m.text.trim()) { this.emit('health', { reason: 'empty_commit' }); this.emit('closed_empty'); this.checkDrained(); return; }
    const seq = ++this.commitSeq;
    this.awaiting.push({ seq, index, text: m.text, timestamps: false, diarization: false });
    // metadata may never come: the oldest wait is given up so the list stays bounded (the owner times out that final's timing)
    if (this.awaiting.length > this.o.pendingMetadata) { this.awaiting.shift(); this.emit('health', { reason: 'metadata_wait_dropped' }); }
    this.emit('committed', { provider_session: this.providerSession, commit_seq: seq, ...(index !== null ? { provider_segment_index: index } : {}),
      text: m.text, language_code: typeof m.language_code === 'string' ? m.language_code : null, cause, words: null });
    this.checkDrained();
  }
  /** The open phrase ended, with words or without: nothing is waited for, and the next phrase starts clean. */
  private phraseClosed(): void {
    this.openText = ''; this.openSince = 0; this.lastTurnProbability = 0; this.pausedText = ''; this.saidMs = 0;
    this.asked = null; this.askingSuspended = false;
    if (this.finishing) this.drainCommitSentMs = 0;
    this.persist();
  }
  /** Joins a metadata message to its commit: by segment index where both name one, else the oldest commit missing it whose text is
   *  the same, else the oldest commit missing it (enriched text may differ from the committed text). Metadata with no words belongs to a
   *  phrase closed without words, never to a commit. */
  private onMetadata(m: Record<string, unknown>, kind: 'timestamps' | 'diarization'): void {
    const index = typeof m.segment_index === 'number' && Number.isSafeInteger(m.segment_index) && m.segment_index >= 0 ? m.segment_index : null;
    const missing = (a: Awaiting) => (kind === 'timestamps' ? !a.timestamps : !a.diarization);
    const text = typeof m.text === 'string' ? m.text : null;
    const parsed = words(m.words);
    if (text !== null && !text.trim() && parsed !== null && !parsed.some((w) => w.text.trim())) return;
    const target = (index !== null ? this.awaiting.find((a) => a.index === index && missing(a)) : undefined)
      ?? (text !== null ? this.awaiting.find((a) => missing(a) && sameText(a.text, text)) : undefined) ?? this.awaiting.find(missing);
    if (!target || parsed === null) { this.emit('health', { reason: 'protocol_item_dropped', detail: kind }); return; }
    if (kind === 'timestamps') target.timestamps = true; else target.diarization = true;
    if (target.timestamps && target.diarization) this.awaiting.splice(this.awaiting.indexOf(target), 1);
    this.emit('metadata', { provider_session: this.providerSession, commit_seq: target.seq, kind,
      text: typeof m.text === 'string' ? m.text : null, language_code: typeof m.language_code === 'string' ? m.language_code : null, words: parsed });
    this.checkDrained();
  }
  private onError(type: string, message: string): void {
    // asked for the phrase, the service says it holds no speech: that is the answer, and the text it had shown is taken back
    if (this.asked && type === 'insufficient_audio_activity') { this.phraseClosed(); this.emit('health', { reason: 'empty_commit', detail: type }); this.emit('closed_empty'); return; }
    // the last commit crossed one of the service's own: with no text open, nothing was left to finish
    if (this.finishing && type === 'commit_throttled') { this.drainCommitSentMs = 0; this.checkDrained(); return; }
    if (this.asked && (SCRIBE_NONFATAL.has(type) || type === 'invalid_request')) { this.askingFailed(type); return; }
    this.emit('vendor_error', { provider: this.provider, type, message: message.slice(0, 200), fatal: !SCRIBE_NONFATAL.has(type) });
  }
  private checkDrained(): void {
    if (this.finishing && !this.drainCommitSentMs && !this.openText.trim() && this.awaiting.length === 0) this.markDrained('scribe_commit_correlated');
  }
}
