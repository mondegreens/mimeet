// The single source owner of a call: the voice worker is the only place where call speech becomes source, chosen at call start.
// One lane per source (microphone → Speak, call tap → Listen), each independent of the other. A lane reads its processed view from
// the acknowledged start or its durable cursor, streams every chunk (silence included) to exactly one recognizer session at a time,
// and turns each provider commit into a durable final before anything hears of it: journal first, then main's stream, then the
// lane's admission. Session changes happen at an explicit boundary with disjoint input. Where a replaced session may already have
// committed words whose timing is unknown, the replacement's words over that interval are a correction interval, never a second
// spoken copy; everywhere else every word is admitted. Nothing here gates speech: no echo guard, own-voice filter, word overlap,
// filler list, VAD or majority rule touches admission.
import { randomUUID } from 'node:crypto';
import type { CaptureClock } from './source-clock.ts';
import { Coverage } from './source-coverage.ts';
import { buildFinal, buildRevision, metadataWords, textConflicts, wordSpan } from './source-final.ts';
import { SourceFeed } from './source-feed.ts';
import { LocalRecovery } from './source-local.ts';
import { sourceEventOf, type SourceOutbox } from './source-outbox.ts';
import { OpenCapabilities, resolveSource, type CloudProvider, type SourceCapabilities, type SourceChoice } from './source-resolver.ts';
import { anchorOf, mapViewSample } from './source-mapping.ts';
import { recognitionCapability } from './route-resolver.ts';
import { parseTarget } from './language-tag.ts';
import {
  InterfaceError, LANE_OF_SOURCE, finalKey, formatHostNs, journalKeys, parseHostNs, recognizerRefused, ringPaths, snapshotKeys,
  fluxProfile, scribeProfile, sonioxProfile,
  type CaptureHello, type CoverageSnapshot, type CoverageState, type CursorSnapshot, type FinalKey, type FinalTiming, type JournalEvent,
  type JournalLane, type JournalPort, type JournalRecord, type MetadataRevision, type MetadataWord, type RawMap, type SampleRange,
  type ScribeSnapshot, type SourceDrainResult, type SourceFinal, type SourceHealth, type SourceKind, type SourceRef, type UsageRecord,
  type VoiceLane, type VoiceTunables,
} from './interfaces.ts';
import type { ProviderClause, ProviderCommitted, ProviderMetadata, ProviderPartial, WireChunk } from './source-events.ts';
import type { Recognizer } from '../speech/recognizers/recognizer.ts';
import { ScribeRecognizer } from '../speech/recognizers/scribe.ts';
import { langBase } from '../speech/lang.ts';
import { SonioxRecognizer } from '../speech/recognizers/soniox.ts';
import { FluxRecognizer } from '../speech/recognizers/flux.ts';
import { WireReplay } from '../speech/recognizers/wire-replay.ts';

/** What the lane's admission (the worker) receives from the source path. Only `final` admits speech. */
export interface SourceSink {
  /** a durable final to admit; words ending inside `excluded` were committed by a replaced session and are not voiced again */
  final(lane: VoiceLane, final: SourceFinal, cursor: number, excluded: SampleRange | null): Promise<void>;
  /** a final that may repeat words a replaced session already gave, with nothing to tell where it lies: never voiced unasked */
  withheld(lane: VoiceLane, final: SourceFinal, cursor: number): Promise<void>;
  metadata(lane: VoiceLane, revision: MetadataRevision, final: SourceFinal, cursor: number): Promise<void>;
  /** a pending final's timing will not come: translated whole, exact cuts and seeks never applied to it */
  timingUnknown(lane: VoiceLane, key: FinalKey): void;
  /** whether a unit from this final already has rendered frames (a content conflict then never replaces it) */
  isAudible(key: FinalKey): boolean;
  /** `inClauses`: this session tells the phrase's finished clauses, so nothing has to be guessed from the open text */
  partial(lane: VoiceLane, payload: { source_kind: SourceKind; text: string; language: string | null }, inClauses?: boolean): void;
  /** a finished clause of the open phrase: its words are the final's, and the person is still speaking */
  clause?(lane: VoiceLane, clause: SourceClause): void;
  /** the speaker paused with this text open: likely the whole phrase, still only a draft */
  paused?(lane: VoiceLane, text: string, language: string | null): void;
  /** the open text was closed without words: no final comes for it */
  phraseEmpty?(lane: VoiceLane): void;
  status(lane: VoiceLane, source: { provider: string; owner_id: string; capture_epoch: number; health: SourceHealth }): void;
  fault(lane: VoiceLane, reason: string, interval?: SampleRange): void;
  /** recognition works again: these reasons, reported as faults before, no longer hold */
  recovered(lane: VoiceLane, reasons: readonly string[]): void;
  /** an observation that is not a fault: an empty commit, a dropped malformed provider item, a session's cold start */
  health(lane: VoiceLane, observation: { reason: string; provider: string; detail?: string; cold_start_ms?: number; cold?: boolean; chosen?: boolean }): void;
  /** the lane's source audio as it is read (mono 16-bit at `sampleRate`), for evidence such as the speaker's pitch; never stored */
  audio?(lane: VoiceLane, pcm: Int16Array, sampleRate: number): void;
}
/** Words that can no longer change: exactly those the phrase's final will hold from its character `from` on. */
export type SourceClause = { provider_session: string; text: string; from: number; language: string | null; source_ref: SourceRef; range: SampleRange };
export type SourcePathOptions = {
  callId: string; captureInstance: string; mc: string; buildSha: string;
  tunables: VoiceTunables; journal: JournalPort; outbox: SourceOutbox; sink: SourceSink;
  keys: () => Partial<Record<CloudProvider, string>>;
  capabilities: SourceCapabilities;
  clock: CaptureClock;
  /** the bounded glossary as recognizer keyterms */
  keyterms: () => string[];
  /** call context for Soniox's start request */
  context: () => { general: { key: string; value: string }[]; text: string; terms: string[] } | null;
  /** the language this lane is being translated into now by the way that can follow clauses, else null */
  interpretingInto?: (lane: VoiceLane) => string | null;
  /** the languages this lane's speech is expected in, where a phrase marked with the wrong one of them does no harm; else none */
  expecting?: (lane: VoiceLane) => readonly string[];
};

/** Journal errors that mean pressure on this lane only: the lane pauses and recovers from retained input. */
const PRESSURE = new Set(['journal_mailbox_full', 'journal_lane_full', 'journal_timeout']);
/** Provider refusals that will not pass by reconnecting at once: the provider ranks last for this lane until its cooldown ends. */
const REFUSALS = /^(auth_error|quota_exceeded|unaccepted_terms|invalid_request|insufficient|unauthori[sz]ed|forbidden|http_4(0[0-7]|09|1\d|2[0-8]|[3-9]\d))/;
/** The durable cursor's owner id: the lane is the source owner of its kind; recognizer sessions are named in each final. */
const LANE_OWNER = 'lane';
const POLL_MS = 20;
const CHUNKS_PER_POLL = 10;
const TICK_MS = 250;
/** Speech heard since the text last changed, from which on it is more than the tail of the last word. */
const UNTOLD_SPEECH_MS = 1000;
/** Words told this long after they were said are late: the log then says where the time went. */
const LATE_WORDS_MS = 1500;
/** So many clauses may wait for the finals before them to be written down. */
const BEHIND_FINALS_KEPT = 64;
/** Backlog a new session may be sent at once: starting at the oldest kept audio, it must get ahead of the moving retention window. */
const BACKLOG_START_MS = 1000;
const SESSION_HISTORY = 64;

const reasonOf = (error: unknown): string => error instanceof InterfaceError ? error.reason : String(error instanceof Error ? error.message : error).split(':')[0]!;
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref());
/** Soniox's own codes for the expected languages; a language its list does not document is left out rather than sent under a code
 *  Soniox does not publish. */
const sonioxHints = (languages: readonly string[]): string[] =>
  languages.flatMap((tag) => recognitionCapability('soniox', tag).vendor ?? []);
/** The wait before a failing interpreting service is tried again doubles this many times. */
const INTERPRETER_BACKOFF_DOUBLINGS = 5;
/** A first word or two may be taken for another language: this many letters are enough to tell the recognizer which one it hears. */
const LANGUAGE_TOLD_BY = 12;
/** A single phrase is taken for a neighbouring language now and then; two in a row are in it. */
const PHRASES_IN_ANOTHER_LANGUAGE = 2;
/** The languages one side may mix; more would tell the service nothing. */
const LANGUAGES_OF_A_SIDE = 3;
const lettersIn = (text: string): number => text.match(/\p{L}/gu)?.length ?? 0;
const intersect = (a: SampleRange, b: SampleRange): SampleRange | null => {
  const first = Math.max(a.first, b.first), end = Math.min(a.end_exclusive, b.end_exclusive);
  return end > first ? { first, end_exclusive: end } : null;
};

type Session = {
  ownerId: string; provider: CloudProvider | 'local'; rec: Recognizer | null; ref: SourceRef;
  startSample: number; nextSample: number; fenceAt: number | null; ready: boolean; openedMs: number; cold: boolean;
  /** when it could first hear, 0 until then */
  readyMs: number;
  role: UsageRecord['role'];
  /** end of the audio whose words this session committed with known timing */
  committedThrough: number;
  /** audio a committed final without known timing may cover: its words may be anywhere in it */
  uncertain: { key: FinalKey; range: SampleRange }[];
  /** commit order → final key, for joining later metadata */
  commits: Map<number, FinalKey>;
  openText: string;
  /** the open phrase had words, even if its text is empty by now */
  wordsOpen: boolean;
  partialChangedMs: number;
  /** speech since then waits for this session's words: earlier than its opening when it hears again what another one left unfinished */
  owedSinceMs: number;
  /** when its last phrase came, or when it opened */
  committedAtMs: number;
  /** when this session was last asked to finish a phrase whose text stood still */
  finishAskedMs: number;
  lastFinal: FinalKey | null; finishing: boolean;
  /** it writes the same words over and over: another session takes over once what it said before them is durable */
  looped: boolean;
  /** the languages it was told to expect */
  hints: readonly string[];
  /** the owner closed it: its socket events no longer steer the lane, while commits already on their way are still journaled */
  abandoned: boolean;
  /** the provider state to persist at the next checkpoint */
  state: { key: 'scribe' | 'soniox'; payload: Record<string, unknown> } | null;
  /** backlog pacing: milliseconds of audio this session may still be sent now */
  sendBudgetMs: number; lastPumpMs: number;
  /** what had been sent at each recent health tick, oldest first, for settling silence; empty while a backlog is being sent */
  sentAt: { ms: number; sample: number }[];
  /** commits received and not yet journaled */
  commitsInWork: number;
  /** open words that came after a phrase whose final is still on its way, the newest of them */
  openWaits: ProviderPartial | null;
  /** how much of the next phrases waits behind finals */
  behindFinals: number;
  /** the keyterms the provider was last given */
  keyterms: string;
  /** the provider's code of the language it was opened to interpret into */
  into: string | null;
  /** the languages Scribe was told to expect, as one text to compare by */
  expected: string;
};
/** An interval a replaced session may have committed words in; `dead` null is a previous worker's unconfirmed interval. */
type Overlap = { range: SampleRange; dead: Session | null };
type Recent = { final: SourceFinal; revisions: number; held: { cursor: number } | null; deadlineMs: number | null; session: Session };
type Prepared = { records: JournalRecord[]; after: (cursors: number[]) => Promise<void> };

export class SourceLane {
  readonly kind: SourceKind;
  readonly lane: VoiceLane;
  private readonly o: SourcePathOptions;
  private readonly t: VoiceTunables;
  private readonly feed: SourceFeed;
  private readonly local: LocalRecovery | null;
  private views: SourceRef[] = [];
  private ref: SourceRef | null = null;
  private coverage: Coverage | null = null;
  private replay: WireReplay | null = null;
  private current: Session | null = null;
  private readonly draining = new Set<Session>();
  private readonly overlaps: Overlap[] = [];
  private readonly recent = new Map<FinalKey, Recent>();
  private readonly correctionFinals = new Set<FinalKey>();
  private readonly ordinals = new Map<string, { next: number; revision: number }>();
  private readonly unavailable = new Map<CloudProvider, number>();
  private failures = 0;
  /** Why the last service refused, until words come again: with no other service it stays the reason shown, not a general one. */
  private refusal: string | null = null;
  private nextAttemptMs = 0;
  /** where the lane's audio was last sent again because a session heard it and gave no phrase: never sent a third time */
  private resentFrom: number | null = null;
  /** the last word before the latest loop */
  private loopedAt: number | null = null;
  private work: Promise<void> = Promise.resolve();
  private queued = 0;
  private paused: string | null = null;
  private isolatedUntilMs = 0;
  private checkpointDirty = false;
  private readonly snapshotRevisions = new Map<string, number>();
  private localCovered = -1;
  /** the languages this side was heard to speak, the latest first */
  private heardLanguages: string[] = [];
  /** another language than those, and how many phrases in a row were in it */
  private newLanguage: { tag: string; phrases: number } | null = null;
  /** a session told the known languages stopped in the middle of speech: the next phrase may show another one by itself */
  private languageInDoubt = false;
  /** where the next session starts when a replacement could not open at once, and the handoff it completes */
  private nextFrom: number | null = null;
  private pendingHandoff: { from: string; boundary: number; why: string; epoch: number; oldEnd: number } | null = null;
  /** the last time local speech heard speech on this source (health only, never a gate) */
  private speechSeenMs = 0;
  /** when the speech local speech hears now began, 0 while it hears none */
  private speakingFromMs = 0;
  /** the latest finished speech local speech heard, kept for `speechWindowMs` */
  private spoken: { endMs: number; ms: number }[] = [];
  /** sessions in a row that heard speech and gave no words */
  private deafInARow = 0;
  /** how often the interpreting service was given up since it last gave a phrase */
  private interpreterFailures = 0;
  /** why recognition was reported as not working, until it works again */
  private readonly outages = new Set<string>();
  private stopping = false;
  private callEnded = false;
  private health: SourceHealth = 'ok';
  /** the languages heard from the other side of the call */
  private readonly otherSide: () => readonly string[];
  constructor(kind: SourceKind, o: SourcePathOptions, local: LocalRecovery | null, otherSide: () => readonly string[]) {
    this.otherSide = otherSide;
    this.kind = kind; this.lane = LANE_OF_SOURCE[kind]; this.o = o; this.t = o.tunables; this.local = local;
    this.feed = new SourceFeed({ kind, file: ringPaths.master(o.mc, kind), callId: o.callId, captureInstance: o.captureInstance, chunksPerPoll: CHUNKS_PER_POLL, pollMs: POLL_MS });
    this.feed.on('chunk', ({ chunk, pcm, ref }) => { this.onChunk(chunk, ref); if (!this.stopping) this.o.sink.audio?.(this.lane, pcm, ref.sample_rate); });
    this.feed.on('epoch', ({ ref, first }) => this.onEpoch(ref, first));
    this.feed.on('discontinuity', ({ at_sample, ref }) => this.onDiscontinuity(at_sample, ref));
    this.feed.on('gap', (g) => this.surfaceGap(g.capture_epoch, g.interval, g.reason));
    this.feed.on('fault', (f) => this.fault(f.reason));
    local?.on('final', (f) => { if (f.ref.source_kind === this.kind && f.ref.call_id === o.callId) this.onLocalFinal(f); });
    local?.on('up', () => this.onLocalUp());
    local?.on('vad', (v) => { if (v.ref.source_kind === this.kind && v.speech) this.onSpeech((v.range.end_exclusive - v.range.first) * 1000 / v.ref.sample_rate); });
    local?.on('down', () => { this.speakingFromMs = 0; });
  }
  private get journalLane(): JournalLane { return this.lane; }

  // ------------------------------------------------------------------------------------------------ start and resume

  /** Starts at the durable cursor when it belongs to the acknowledged epoch and view, else at the capture-acknowledged start. */
  async start(start: CaptureHello['sources']['mic'], views: SourceRef[]): Promise<void> {
    this.views = views;
    if (!start) { this.fault('source_not_acknowledged'); return; }
    const saved = await this.o.journal.readSnapshot(snapshotKeys.cursor(this.kind, LANE_OWNER));
    if (saved) this.snapshotRevisions.set(saved.key, saved.revision);
    const covered = await this.o.journal.readSnapshot(snapshotKeys.coverage(this.kind));
    if (covered) this.snapshotRevisions.set(covered.key, covered.revision);
    const sameView = (c: { capture_epoch: number; view_id: string } | undefined) => !!c && c.capture_epoch === start.capture_epoch && c.view_id === start.view.view_id;
    const cursor = saved?.payload as CursorSnapshot | undefined, snapshot = covered?.payload as CoverageSnapshot | undefined;
    if (sameView(snapshot)) {
      this.coverage = Coverage.restore(snapshot!, this.t.source.pending_finals);
      // audio a previous worker saw committed without timing may already be words of a journaled final: re-recognized, that
      // interval becomes a correction interval, never a second spoken copy; audio that was only submitted is recognized normally
      for (const r of this.coverage.within({ first: 0, end_exclusive: Number.MAX_SAFE_INTEGER }, 'alignment_pending')) this.addOverlap({ range: r, dead: null });
    }
    const first = sameView(cursor) ? Math.max(cursor!.sample, start.start_sample) : start.start_sample;
    this.feed.begin({ capture_epoch: start.capture_epoch, view_id: start.view.view_id, sample: first });
  }
  setRawMap(raw: RawMap | null): void { this.feed.setRawMap(raw); }
  setViews(views: SourceRef[]): void { this.views = views; }

  private onEpoch(ref: SourceRef, first: number): void {
    this.ref = ref;
    this.speakingFromMs = 0;
    if (!this.coverage || this.coverage.captureEpoch !== ref.capture_epoch || this.coverage.viewId !== ref.view_id) {
      const oldEpoch = this.coverage?.captureEpoch ?? ref.capture_epoch;
      const open = this.coverage?.reset(ref.capture_epoch, ref.view_id) ?? [];
      for (const i of open) this.surfaceGap(oldEpoch, i.range, 'source_epoch_changed');
      this.coverage ??= new Coverage(ref.capture_epoch, ref.view_id, this.t.source.pending_finals);
    }
    // a session of the old epoch never receives audio of the new ring: it is fenced where it stopped and finishes what it heard
    const old = this.current;
    if (old) {
      this.current = null; old.fenceAt = old.nextSample;
      if (old.rec && old.ready) { old.finishing = true; this.draining.add(old); old.rec.drain(); } else this.closeSession(old);
      this.pendingHandoff = { from: old.ownerId, boundary: first, why: 'source_epoch_changed', epoch: ref.capture_epoch, oldEnd: first };
    }
    this.replay = new WireReplay(this.t.source.wire_replay_ms, ref.sample_rate);
    this.resentFrom = null;
    this.nextFrom = first;
    this.ensureSession(first, !!old);
  }

  // ------------------------------------------------------------------------------------------------ audio path

  private onChunk(chunk: WireChunk, ref: SourceRef): void {
    if (this.stopping || this.paused) return;
    this.ref = ref;
    this.markCoverageSafe(chunk.range, 'captured');
    this.replay?.add(chunk);
    if (!this.current) this.ensureSession(this.nextFrom ?? chunk.range.first, this.nextFrom !== null);
    for (const s of [this.current, ...this.draining]) if (s) this.pump(s);
    this.checkpointDirty = true;
  }
  /** Sends a session every retained chunk from its next sample up to its fence. A backlog goes at most `backlog_speed` times real
   *  time. Audio no longer retained is surfaced as a gap: a session that has sent nothing yet starts after it, and one that has is
   *  replaced there (its provider timeline would otherwise shift). Replacing a session that never sent audio would repeat for ever,
   *  because the window moves on while each replacement opens. */
  private pump(s: Session): void {
    if (!s.rec || !s.ready || s.abandoned || !this.replay || s.ref.capture_epoch !== this.coverage?.captureEpoch) return;
    const oldest = this.replay.oldest, lostTo = Math.min(oldest ?? 0, s.fenceAt ?? Number.MAX_SAFE_INTEGER);
    if (oldest !== null && s.nextSample < lostTo) {
      const gap = { first: s.nextSample, end_exclusive: lostTo };
      this.surfaceGap(s.ref.capture_epoch, gap, 'retention_exhausted');
      void this.recoverWithLocal(gap, s.ref, false);
      if (s === this.current && s.rec.sentSamples === 0) {
        s.rec.startAt(oldest); s.startSample = s.nextSample = s.committedThrough = oldest;
      } else {
        s.fenceAt = s.nextSample;
        if (s === this.current) { this.handoff('retention_exhausted', s.nextSample, false, oldest); return; }
      }
    }
    const now = Date.now();
    s.sendBudgetMs = Math.min(s.sendBudgetMs + (now - s.lastPumpMs) * this.t.source.backlog_speed, this.t.source.wire_replay_ms);
    s.lastPumpMs = now;
    // live audio is what capture wrote last, not what was read last: a backlog is read from the ring many times faster than real time
    const written = this.feed.captureEpoch === s.ref.capture_epoch ? this.feed.header?.writeIndex ?? 0 : 0;
    const newest = Math.max(this.replay.newest ?? s.nextSample, written);
    for (const c of this.replay.from(s.nextSample)) {
      if (s.fenceAt !== null && c.range.first >= s.fenceAt) break;
      const piece = trim(c, s.nextSample, s.fenceAt);
      if (!piece) break;
      const pieceMs = (piece.range.end_exclusive - piece.range.first) * 1000 / s.ref.sample_rate;
      const live = newest - piece.range.end_exclusive < c.range.end_exclusive - c.range.first;
      if (!live && s.sendBudgetMs < pieceMs) break;
      if (!s.rec.sendAudio(piece)) break;
      if (!live) s.sendBudgetMs -= pieceMs;
      s.nextSample = piece.range.end_exclusive;
      this.markCoverageSafe(piece.range, 'submitted');
    }
    if (s.finishing && s.fenceAt !== null && s.nextSample >= s.fenceAt) s.rec.drain();
  }

  // ------------------------------------------------------------------------------------------------ sessions

  private choose(): SourceChoice {
    const keys = this.o.keys(), now = Date.now();
    for (const [p, until] of this.unavailable) if (now >= until) this.unavailable.delete(p);
    return resolveSource({ kind: this.kind, tunables: this.t, keys: { elevenlabs: !!keys.elevenlabs, soniox: !!keys.soniox, deepgram: !!keys.deepgram },
      languages: this.t.speech.languages, unavailable: new Set(this.unavailable.keys()), capabilities: this.o.capabilities,
      interpreter: this.interpretation() ? 'soniox' : null });
  }
  /** How a session follows this lane clause by clause: into the target, hearing the languages the call names and those this side
   *  spoke or, before it spoke, the one the other side is translated into for it. Null while the lane is not translated, while
   *  its language is not known (told none, the service takes a language for a neighbouring one) and for one it does not list. */
  private interpretation(): { into: string; hints: string[] } | null {
    const target = this.o.interpretingInto?.(this.lane), into = target ? recognitionCapability('soniox', target).vendor : null;
    if (!target || !into) return null;
    const other = this.o.interpretingInto?.(LANE_OF_SOURCE[this.kind === 'mic' ? 'remote' : 'mic']) ?? null;
    const named = this.t.speech.languages;
    const known = named.length ? [...new Set([...named, ...this.heardLanguages.filter((l) => sonioxHints([l]).length)])] : this.heardLanguages;
    const spoken = known.length ? known : [other].filter((l) => l !== null);
    const hints = sonioxHints(spoken);
    return hints.length && hints.length === spoken.length && hints.some((h) => h !== into) ? { into, hints } : null;
  }
  /** What Scribe is told to expect: the languages known of this lane and those the other side speaks, since a person answers in them.
   *  None before the other side was heard, or when Scribe does not list one of them. */
  private expected(): string[] {
    const known = this.o.expecting?.(this.lane) ?? [], spoken = known.length ? this.otherSide() : [];
    const named = [...new Set([...spoken, ...known].map(langBase))];
    return spoken.length && named.length > 1 && named.every((l) => recognitionCapability('elevenlabs', l).vendor) ? named : [];
  }
  private hintsFor(): string[] { return this.interpretation()?.hints ?? sonioxHints(this.t.speech.languages); }
  /** Moves the lane to a session that follows its translation, or back. Speech is heard again by the new session from the last
   *  word known to be committed, so the change needs no pause; in a quiet moment there is nothing to hear again. */
  private followTranslation(s: Session, now: number): void {
    const target = this.o.interpretingInto?.(this.lane) ?? null, wanted = target ? recognitionCapability('soniox', target).vendor : null;
    const quiet = !s.openText.trim() && now - s.partialChangedMs >= this.t.source.quiet_boundary_ms;
    // told the wrong language, the service hears worse and falls into loops: it is told anew in the next pause
    if (wanted && s.into === wanted && quiet && this.interpretation()?.hints.some((h) => !s.hints.includes(h))) { this.handoff('language_changed', s.nextSample, false); return; }
    if (s.into === wanted) {
      if (s.provider === 'elevenlabs' && quiet && s.expected !== this.expected().join()) this.handoff('language_changed', s.nextSample, false);
      return;
    }
    if (wanted ? this.choose().reason !== 'interprets_along' : !quiet) return;
    if (quiet) { this.handoff('translation_changed', s.nextSample, false); return; }
    // audio the new session would need is no longer kept: the phrase is finished where it began
    if ((this.replay?.oldest ?? 0) > s.committedThrough) return;
    if (s.commitsInWork > 0 || [...this.recent.values()].some((r) => r.session === s && r.deadlineMs !== null)) return;
    this.handoff('translation_changed', null, false);
  }
  private ensureSession(from: number, cold: boolean): void {
    if (this.stopping || this.paused || !this.ref || Date.now() < this.nextAttemptMs) return;
    const choice = this.choose();
    // no source yet: the next attempt starts where this one would have, so the call's first words are not skipped
    if (!choice.provider) { this.nextFrom = from; this.setHealth('down'); this.outage(this.refusal ?? 'recognizer_down'); this.nextAttemptMs = Date.now() + this.t.source.reconnect_backoff_max_ms; return; }
    try { this.open(choice.provider, from, cold, cold ? 'reconnect' : 'primary'); }
    catch (error) { this.fault(reasonOf(error)); this.nextAttemptMs = Date.now() + this.t.source.reconnect_backoff_max_ms; }
  }
  private open(provider: CloudProvider | 'local', from: number, cold: boolean, role: UsageRecord['role']): Session {
    const ref = this.ref!;
    const s: Session = { ownerId: `${provider}:${randomUUID()}`, provider, rec: null, ref, startSample: from, nextSample: from, fenceAt: null,
      ready: provider === 'local', readyMs: 0, openedMs: Date.now(), cold, role, committedThrough: from, uncertain: [], commits: new Map(), openText: '', wordsOpen: false,
      partialChangedMs: Date.now(), owedSinceMs: Date.now(), committedAtMs: Date.now(), finishAskedMs: 0, lastFinal: null, finishing: false, looped: false, hints: provider === 'soniox' ? this.hintsFor() : [], abandoned: false, state: null,
      sendBudgetMs: 0, lastPumpMs: Date.now(), sentAt: [], commitsInWork: 0, openWaits: null, behindFinals: 0, keyterms: JSON.stringify(this.o.keyterms()), into: provider === 'soniox' ? this.interpretation()?.into ?? null : null,
      expected: provider === 'elevenlabs' ? this.expected().join() : '' };
    if (s.into) this.o.sink.health(this.lane, { reason: 'session_opening', provider, chosen: true });
    if (provider !== 'local') s.rec = this.recognizer(provider, ref, from, s.into);
    this.current = s; this.nextFrom = null;
    const handoff = this.pendingHandoff;
    if (handoff) { this.pendingHandoff = null; this.enqueue(() => this.recordHandoff(handoff.from, s.ownerId, from, handoff.why, handoff.epoch, handoff.oldEnd)); }
    if (!s.rec) { this.localCovered = from; this.setHealth('degraded'); this.status(); this.o.sink.health(this.lane, { reason: 'session_ready', provider: 'local' }); return s; }
    this.wire(s, s.rec);
    s.rec.open().catch((error: unknown) => this.sessionFailed(s, reasonOf(error), String(error instanceof Error ? error.message : error)));
    return s;
  }
  private recognizer(provider: CloudProvider, ref: SourceRef, from: number, into: string | null): Recognizer {
    const key = this.o.keys()[provider] ?? '', t = this.t;
    if (!key) throw new InterfaceError('key_missing', provider);
    const common = { url: t.speech.urls[provider], key, startSample: from, sampleRate: ref.sample_rate, openTimeoutMs: t.source.open_timeout_ms };
    if (provider === 'elevenlabs') return new ScribeRecognizer({ ...common, profile: scribeProfile(t), pieceAfterMs: t.source.piece_after_ms, keyterms: this.o.keyterms(), languages: this.expected(),
      pingEveryMs: t.source.network_deadline_ms / 3, pendingMetadata: t.source.pending_metadata });
    if (provider === 'soniox') return new SonioxRecognizer({ ...common, profile: sonioxProfile(t), languageHints: this.hintsFor(),
      translateTo: into, twoVoices: this.kind === 'remote', context: this.o.context(), clientReferenceId: `${this.o.callId}:${this.kind}`, retentionMs: t.source.wire_replay_ms });
    return new FluxRecognizer({ ...common, profile: fluxProfile(t), pingEveryMs: t.source.network_deadline_ms / 3,
      model: t.speech.languages.length && t.speech.languages.every((l) => parseTarget(l)?.base === 'en') ? 'flux-general-en' : 'flux-general-multi' });
  }
  private wire(s: Session, rec: Recognizer): void {
    rec.on('ready', ({ cold_start_ms }) => {
      if (this.stopping || s.abandoned) { rec.close(); return; }
      // the back-off resets only once this session has carried words (its first commit): a service that closes each new session
      // right after it opens (a concurrency limit) would otherwise get a fresh connection several times a second
      s.ready = true; s.readyMs = s.lastPumpMs = Date.now(); s.sendBudgetMs = BACKLOG_START_MS; this.setHealth('ok');
      this.o.sink.health(this.lane, { reason: 'session_ready', provider: s.provider, cold_start_ms, cold: s.cold, ...(s.into ? { chosen: true } : {}) });
      this.syncKeyterms(s);
      this.pump(s); this.status();
    });
    rec.on('partial', (p) => {
      if (p.text !== s.openText) { s.openText = p.text; s.partialChangedMs = s.owedSinceMs = Date.now(); }
      if (p.text.trim()) s.wordsOpen = true;
      this.onOpenWords(s, p);
    });
    rec.on('clause', (c) => this.onClause(s, c));
    rec.on('paused', (p) => { if (s === this.current) this.o.sink.paused?.(this.lane, p.text, p.language_code); });
    const phraseClosed = () => { s.openText = ''; s.wordsOpen = false; s.partialChangedMs = s.owedSinceMs = Date.now(); };
    rec.on('committed', (c) => { phraseClosed(); s.committedAtMs = Date.now(); s.openWaits = null; this.onCommitted(s, c); });
    rec.on('closed_empty', () => {
      // the service may end a phrase by itself just as it is asked to: the second end closes nothing, and the phrase's final, still on its
      // way through the journal, must find what was already said of it
      const alreadyEnded = s.commitsInWork > 0 && !s.wordsOpen;
      phraseClosed();
      if (s === this.current && !alreadyEnded) this.o.sink.phraseEmpty?.(this.lane);
    });
    rec.on('metadata', (m) => this.onMetadata(s, m));
    rec.on('speakers_merged', (m) => { const last = s.lastFinal; if (last) this.onSpeakersMerged(last, m.from_speaker_id, m.to_speaker_id); });
    rec.on('health', (h) => {
      if (h.reason === 'commit_safeguard_unavailable') { this.fault('commit_safeguard_unavailable'); this.setHealth('degraded'); }
      else if (h.reason === 'keyterms_rejected') this.fault(recognizerRefused('keyterms_update_rejected'));
      else if (h.reason === 'ping_deadline_missed') this.setHealth('degraded');
      else if (h.reason === 'resumed') this.setHealth('ok');
      this.o.sink.health(this.lane, { reason: h.reason, provider: s.provider, ...(h.detail ? { detail: h.detail } : {}) });
    });
    rec.on('state', (st) => { s.state = { key: st.key, payload: st.payload as Record<string, unknown> }; this.checkpointDirty = true; });
    rec.on('looped', () => {
      s.looped = true;
      this.o.sink.health(this.lane, { reason: 'word_loop', provider: s.provider });
      if (s === this.current) this.leaveLoop(s); else if (this.draining.has(s)) this.drainFault(s, 'word_loop');
    });
    rec.on('vendor_error', (e) => { if (s.abandoned) return; if (e.fatal) this.sessionFailed(s, e.type, e.message); else this.setHealth('degraded'); });
    rec.on('drained', () => this.sessionDrained(s));
    rec.on('closed', (c) => {
      if (s.finishing || c.expected) { this.sessionDrained(s); return; }
      if (s.abandoned) return;
      if (s.rec instanceof SonioxRecognizer) { void s.rec.resume().then((ok) => { if (!ok) this.sessionFailed(s, 'reconnect_failed', `closed_${c.code}`); }); return; }
      this.sessionFailed(s, 'recognizer_down', `closed_${c.code}`);
    });
  }
  /** Words that come late leave a line in the log: how much sound was not sent yet, how much the service had not gone through, and
   *  how old the session is. The time since they were said is counted in samples, so no clock has to agree with another. */
  private noteLate(s: Session, end: number): void {
    const written = this.feed.captureEpoch === s.ref.capture_epoch ? this.feed.header?.writeIndex ?? 0 : 0, ms = (samples: number) => Math.round(samples * 1000 / s.ref.sample_rate);
    if (!written || ms(written - end) < LATE_WORDS_MS) return;
    this.o.sink.health(this.lane, { reason: 'words_late', provider: s.provider,
      detail: `late_ms=${ms(written - end)} unsent_ms=${ms(Math.max(0, written - s.nextSample))} unheard_ms=${s.rec?.unheardMs ?? 'unknown'} session_ms=${Date.now() - s.readyMs}` });
  }
  /** The words of the next phrase, told only after the final of the one before: the listener's voice counts what was said by phrases. */
  private onOpenWords(s: Session, p: ProviderPartial): void {
    const tell = (words: ProviderPartial): void => { if (s === this.current) this.o.sink.partial(this.lane, { source_kind: this.kind, text: words.text, language: words.language_code }, s.into !== null); };
    if (s.openWaits) { Object.assign(s.openWaits, p); return; }
    const words = { ...p };
    if (!this.afterFinals(s, () => { if (s.openWaits === words) s.openWaits = null; tell(words); })) s.openWaits = words;
  }
  /** Beyond the bound a clause is left to its phrase's final, which says what was not said. */
  private onClause(s: Session, c: ProviderClause): void { if (s.behindFinals < BEHIND_FINALS_KEPT) this.afterFinals(s, () => this.tellClause(s, c)); }
  /** Tells now when no final of the session is on its way, and else in its turn after them; whether it was told now. */
  private afterFinals(s: Session, tell: () => void): boolean {
    if (s.commitsInWork === 0 && s.behindFinals === 0) { tell(); return true; }
    s.behindFinals++;
    this.work = this.work.then(() => this.run(async () => { s.behindFinals--; tell(); }));
    return false;
  }
  /** Words a replaced session may already have given are left to the final, which knows how to leave them out. */
  private tellClause(s: Session, c: ProviderClause): void {
    if (s !== this.current || this.callEnded) return;
    const range = { first: s.rec!.sampleAt(c.start_s), end_exclusive: s.rec!.sampleAt(c.end_s) };
    this.noteLate(s, range.end_exclusive);
    if (this.overlapFor(s, range)) return;
    this.o.sink.clause?.(this.lane, { provider_session: c.provider_session, text: c.text, from: c.from, language: c.language_code, source_ref: s.ref, range });
  }
  /** The interpreting service refuses or fails time after time: the lane goes on with the one it had, and tries this one again
   *  later, each time twice as late until it gives a phrase. */
  private interpreterDown(s: Session): void {
    if (!s.into || s.provider === 'local') return;
    this.unavailable.set(s.provider, Date.now() + this.t.source.reconnect_backoff_max_ms * 2 ** Math.min(this.interpreterFailures++, INTERPRETER_BACKOFF_DOUBLINGS));
  }
  /** A session that cannot carry the lane: a replacement takes over at the old one's known committed end and is fed the retained
   *  wire bytes; after a refusal, another provider takes over at the live edge with the interval between surfaced. */
  private sessionFailed(s: Session, reason: string, detail: string): void {
    if (this.stopping) return;
    if (s.finishing) { this.drainFault(s, reason); return; }
    if (s !== this.current) return;
    // the service ended a phrase by itself just as it was asked to: it is well, so the next session opens at once and nobody is told.
    // Once only until words come again: a service that closes every session this way is backed off like any other
    if (reason === 'commit_throttled' && this.failures === 0) {
      this.failures++; this.nextAttemptMs = 0;
      this.o.sink.health(this.lane, { reason: 'commits_crossed', provider: s.provider });
      this.handoff('commits_crossed', null, false);
      return;
    }
    const refused = REFUSALS.test(reason) || REFUSALS.test(detail);
    if (refused && s.provider !== 'local') {
      if (s.into) this.interpreterDown(s);
      else this.unavailable.set(s.provider, Date.now() + this.t.source.reconnect_backoff_max_ms);
      this.refusal = recognizerRefused(reason); this.outage(this.refusal);
    } else this.outage(reason === 'reconnect_failed' ? 'reconnect_failed' : 'recognizer_down');
    this.failures++;
    if (!refused && this.failures > 1) this.interpreterDown(s);
    this.nextAttemptMs = Date.now() + Math.min(this.t.source.reconnect_backoff_ms * 2 ** (this.failures - 1), this.t.source.reconnect_backoff_max_ms);
    this.setHealth(this.failures > 1 ? 'down' : 'degraded');
    this.o.sink.health(this.lane, { reason: 'session_failed', provider: s.provider, detail: reason });
    // the service it had heard this side well: it hears the open phrase again, as after any lost session
    this.handoff(refused ? 'provider_refused' : 'recognizer_lost', null, refused && !s.into);
  }
  /** Replaces the current session. `at` fixes the boundary (discontinuity, rotation, retention gap) and the old session finishes
   *  what it heard before it; null starts the replacement where the old one's words are known to end, and the old one's
   *  timing-less finals mark the interval after it. `future` moves to a new route from the live edge; `startAt` starts the
   *  replacement later than the boundary (after audio no longer retained). */
  private handoff(why: string, at: number | null, future: boolean, startAt: number | null = null): void {
    const old = this.current;
    this.current = null;
    if (!old) { if (at !== null) { this.nextFrom = startAt ?? at; this.ensureSession(startAt ?? at, false); } return; }
    let boundary = startAt ?? at ?? old.committedThrough;
    if (at === null && old.nextSample > old.committedThrough) this.addOverlap({ range: { first: old.committedThrough, end_exclusive: old.nextSample }, dead: old });
    const live = this.feed.position;
    if (future && live > boundary) {
      const gap = { first: boundary, end_exclusive: live };
      this.surfaceGap(old.ref.capture_epoch, gap, 'source_gap');
      void this.recoverWithLocal(gap, old.ref, false);
      boundary = live;
    }
    old.fenceAt = Math.max(old.startSample, at ?? old.nextSample);
    // a session still opening finishes too, once it is open: closed here, the audio it was given would never be recognized
    if (at !== null && old.rec && (old.ready || old.fenceAt > old.startSample)) { old.finishing = true; this.draining.add(old); this.pump(old); }
    else this.closeSession(old);
    this.pendingHandoff = { from: old.ownerId, boundary, why, epoch: old.ref.capture_epoch, oldEnd: old.nextSample };
    this.nextFrom = boundary;
    this.ensureSession(boundary, true);
  }
  private async recordHandoff(from: string, to: string, boundary: number, why: string, epoch: number, oldEnd: number): Promise<void> {
    const overlap = { first: boundary, end_exclusive: Math.max(boundary, oldEnd) };
    await this.commit([{ key: journalKeys.handoff(this.kind, epoch, boundary, to), lane: this.journalLane, kind: 'gap',
      payload: { source_kind: this.kind, from_owner: from, to_owner: to, boundary_sample: boundary, overlap, reason: why } }]);
  }
  private sessionDrained(s: Session): void {
    if (!this.draining.has(s) && s !== this.current) return;
    this.draining.delete(s);
    if (s === this.current) this.current = null;
    if (s.rec?.drained) this.settleDrained(s);
    this.closeSession(s);
  }
  /** What a drained session was sent and gave no words for holds none: settled once its commits are durable. */
  private settleDrained(s: Session): void {
    this.enqueue(async () => {
      if (!this.coverage || s.ref.capture_epoch !== this.coverage.captureEpoch) return;
      const answered = { first: s.startSample, end_exclusive: s.nextSample };
      for (const range of this.coverage.within(answered, 'submitted')) this.markCoverageSafe(range, 'committed');
      this.checkpointDirty = true;
    });
  }
  private drainFault(s: Session, reason: string): void {
    const uncovered = { first: s.committedThrough, end_exclusive: Math.max(s.committedThrough, s.fenceAt ?? s.nextSample) };
    this.surfaceGap(s.ref.capture_epoch, uncovered, reason === 'call_end_drain_timeout' ? 'call_end_drain_timeout' : 'drain_timeout');
    this.draining.delete(s);
    this.closeSession(s);
  }
  private closeSession(s: Session): void {
    if (s.abandoned) return;
    s.abandoned = true;
    s.rec?.close();
    if (s.rec && s.rec.sentSamples > 0) this.enqueue(() => this.recordUsage(s));
  }
  private async recordUsage(s: Session): Promise<void> {
    const rec = s.rec!;
    const usage: UsageRecord = { usage_id: `${this.o.callId}:${this.kind}:${s.ownerId}:recognition`, idempotency_key: `${s.ownerId}:${rec.sentSamples}`,
      call_id: this.o.callId, lane: this.lane, provider: rec.provider, model: rec.provider === 'elevenlabs' ? 'scribe_v3_live' : rec.provider === 'soniox' ? 'stt-rt-v6' : 'flux',
      endpoint: this.t.speech.urls[rec.provider], voice_id: null, kind: 'recognition', role: s.role,
      quantity: rec.sentSamples / s.ref.sample_rate, unit: 'audio_seconds', cumulative_watermark: rec.sentSamples, exact: false, price_version: null,
      connected_ms: Date.now() - s.openedMs };
    const { connected_ms: _connected, ...of } = usage;
    const records = rec.writtenTokens === 0 ? [usage] : [usage, { ...of, usage_id: `${usage.usage_id}:text`, idempotency_key: `${s.ownerId}:text:${rec.writtenTokens}`,
      quantity: rec.writtenTokens, unit: 'text_tokens' as const, cumulative_watermark: rec.writtenTokens }];
    await this.commit(records.map((u) => ({ key: journalKeys.usage(u.usage_id), lane: 'shared' as const, kind: 'usage' as const, payload: u })));
  }
  private onDiscontinuity(at: number, ref: SourceRef): void {
    this.ref = ref;
    // a converter or route reset: no session joins samples across it; the old one finishes what it heard before the boundary
    if (this.current?.rec) this.handoff('processing_discontinuity', at, false);
  }
  private addOverlap(o: Overlap): void {
    if (o.range.end_exclusive <= o.range.first) return;
    this.overlaps.push(o);
    if (this.overlaps.length > SESSION_HISTORY) this.overlaps.shift();
  }
  /** The part of `range` where another, replaced session may have committed words without timing; null when there is none. */
  private overlapFor(s: Session, range: SampleRange): SampleRange | null {
    for (const o of this.overlaps) {
      if (o.dead === s) continue;
      const scope = intersect(o.range, range);
      if (!scope) continue;
      if (!o.dead) return scope;
      for (const u of o.dead.uncertain) { const hit = intersect(u.range, scope); if (hit) return hit; }
    }
    return null;
  }

  // ------------------------------------------------------------------------------------------------ finals

  /** A provider commit: identity, timing, the journal transaction and, once durable, admission. Retried work is identical. */
  private onCommitted(s: Session, c: ProviderCommitted): void {
    if (!c.text.trim()) return;
    if (s === this.current) { this.failures = 0; this.refusal = null; this.deafInARow = 0; if (s.into) this.interpreterFailures = 0; this.worksAgain(); }
    const submittedAt = s.nextSample;
    s.commitsInWork++;
    this.enqueueCommit(async () => {
      let timing: FinalTiming;
      let words: MetadataWord[] | null = null;
      if (c.words?.length) {
        words = metadataWords(c.words, (sec) => s.rec!.sampleAt(sec));
        const span = wordSpan(words);
        timing = span ? { state: 'known', range: span } : { state: 'unknown' };
      } else timing = s.provider === 'elevenlabs' ? { state: 'pending' } : { state: 'unknown' };
      const ordinal = c.provider_segment_index === undefined ? await this.nextOrdinal(c.provider_session) : undefined;
      const final = buildFinal({ ref: s.ref, provider: s.provider, ownerId: s.ownerId, providerSession: c.provider_session, segmentIndex: c.provider_segment_index,
        ordinal, text: c.text, languageCode: c.language_code, cause: c.cause, timing });
      this.learnLanguage(final.immutable_text, final.language);
      const key = finalKey(final.id);
      s.commits.set(c.commit_seq, key);
      if (s.commits.size > this.t.source.pending_metadata) s.commits.delete(s.commits.keys().next().value!);
      s.lastFinal = key;
      return this.prepareFinal(s, final, key, words, submittedAt);
    });
  }
  /** Decides admission, holding for timing, or a correction interval; returns the records and what follows their durability. */
  private prepareFinal(s: Session, final: SourceFinal, key: FinalKey, words: MetadataWord[] | null, submittedAt: number): Prepared {
    const timing = final.timing;
    const region = timing.state === 'known' ? timing.range : { first: s.committedThrough, end_exclusive: Math.max(s.committedThrough, submittedAt) };
    const overlap = this.overlapFor(s, region);
    const records: JournalRecord[] = [];
    let excluded: SampleRange | null = null, admit = true, held = false;
    if (overlap) {
      if (timing.state === 'known' && timing.range.end_exclusive > overlap.end_exclusive) excluded = overlap;
      else if (timing.state === 'pending') held = true;
      else admit = false;
      if (!held) records.push(this.correctionRecord(final, key, overlap, timing.state === 'known' ? 'handoff_overlap' : 'handoff_timing_unknown'));
    }
    records.push({ key: journalKeys.final(key), lane: this.journalLane, kind: 'source_final', payload: final });
    const finalIndex = records.length - 1;
    if (words) records.push({ key: journalKeys.metadata(key, 1), lane: this.journalLane, kind: 'metadata',
      payload: buildRevision(final, 1, 'timestamps', { words, languageCode: final.language.state === 'known' ? final.language.vendor_code : null }, this.hostNow()) });
    return { records, after: async (cursors) => {
      const cursor = cursors[finalIndex]!;
      s.commitsInWork = Math.max(0, s.commitsInWork - 1);
      if (timing.state === 'known') {
        this.markCoverageSafe({ first: s.committedThrough, end_exclusive: Math.max(s.committedThrough, timing.range.end_exclusive) }, overlap ? 'conflicting' : 'committed');
        s.committedThrough = Math.max(s.committedThrough, timing.range.end_exclusive);
      } else {
        s.uncertain.push({ key, range: region });
        if (s.uncertain.length > this.t.source.pending_metadata) s.uncertain.shift();
        this.markCoverageSafe(region, timing.state === 'pending' ? 'alignment_pending' : 'uncertain');
      }
      if (overlap && !held) this.markCoverageSafe(overlap, 'conflicting');
      this.remember(key, { final, revisions: words ? 1 : 0, held: held ? { cursor } : null,
        deadlineMs: timing.state === 'pending' ? Date.now() + this.t.source.metadata_wait_ms : null, session: s });
      if (!admit) this.correctionFinals.add(key);
      if (admit && !held && !this.callEnded) await this.o.sink.final(this.lane, final, cursor, excluded);
      if (!admit && timing.state === 'unknown' && !this.callEnded) await this.o.sink.withheld(this.lane, final, cursor);
      this.checkpointDirty = true;
    } };
  }
  languagesHeard(): readonly string[] { return this.heardLanguages; }
  private learnLanguage(text: string, language: SourceFinal['language']): void {
    if (language.state !== 'known' || !language.bcp47 || lettersIn(text) < LANGUAGE_TOLD_BY) return;
    const tag = language.bcp47, phrases = this.newLanguage?.tag === tag ? this.newLanguage.phrases + 1 : 1;
    const known = this.heardLanguages.includes(tag);
    this.newLanguage = known ? null : { tag, phrases };
    // one phrase is enough while nothing was decided by a language, or once a session told the known ones has stopped; otherwise a
    // session that was told one is told another only by two in a row
    if (known || (phrases < PHRASES_IN_ANOTHER_LANGUAGE && !this.languageInDoubt && (this.heardLanguages.length > 0 || this.current?.into))) return;
    this.heardLanguages = [tag, ...this.heardLanguages].slice(0, LANGUAGES_OF_A_SIDE);
    this.newLanguage = null; this.languageInDoubt = false;
  }
  private correctionRecord(final: SourceFinal, key: FinalKey, interval: SampleRange, reason: string): JournalRecord {
    return { key: journalKeys.correction(this.kind, final.source_ref.capture_epoch, interval, key), lane: this.journalLane, kind: 'gap',
      payload: { source_kind: this.kind, interval, reason, final_ids: [key] } };
  }
  private onMetadata(s: Session, m: ProviderMetadata): void {
    this.enqueueCommit(async () => {
      const key = s.commits.get(m.commit_seq);
      const recent = key ? this.recent.get(key) ?? await this.reload(key, s) : null;
      if (!key || !recent) { this.o.sink.health(this.lane, { reason: 'metadata_unjoined', provider: s.provider }); return { records: [], after: async () => {} }; }
      const words = m.words.length ? metadataWords(m.words, (sec) => s.rec!.sampleAt(sec)) : undefined;
      const revision = recent.revisions + 1;
      const conflict = textConflicts(recent.final.immutable_text, m.text);
      const rev = buildRevision(recent.final, revision, m.kind, { words, languageCode: m.language_code, enrichedText: conflict ? m.text : null }, this.hostNow());
      const records: JournalRecord[] = [{ key: journalKeys.metadata(key, revision), lane: this.journalLane, kind: 'metadata', payload: rev }];
      if (conflict) records.push({ key: journalKeys.conflict(key, revision), lane: this.journalLane, kind: 'conflict',
        payload: { final: key, revision, committed_text: recent.final.immutable_text, enriched_text: m.text!, audible: this.o.sink.isAudible(key) } });
      if (rev.language) this.learnLanguage(recent.final.immutable_text, { state: 'known', ...rev.language });
      const span = words ? wordSpan(words) : null;
      return { records, after: async (cursors) => {
        recent.revisions = revision;
        if (span && recent.deadlineMs !== null) {
          recent.deadlineMs = null;
          const at = s.uncertain.findIndex((u) => u.key === key);
          if (at >= 0) s.uncertain.splice(at, 1);
          this.markCoverageSafe({ first: Math.min(s.committedThrough, span.first), end_exclusive: span.end_exclusive }, 'committed');
          s.committedThrough = Math.max(s.committedThrough, span.end_exclusive);
        }
        if (recent.held && span) await this.release(recent, key, span);
        if (!this.correctionFinals.has(key) && !recent.held) await this.o.sink.metadata(this.lane, rev, recent.final, cursors[0]!);
        this.checkpointDirty = true;
      } };
    });
  }
  /** A held final whose timing arrived: admitted, with the words a replaced session may have committed excluded, or, when it lies
   *  wholly inside that interval, a correction interval. */
  private async release(recent: Recent, key: FinalKey, span: SampleRange): Promise<void> {
    const held = recent.held!; recent.held = null;
    const overlap = this.overlapFor(recent.session, span);
    if (overlap && span.end_exclusive <= overlap.end_exclusive) {
      this.correctionFinals.add(key);
      await this.commit([this.correctionRecord(recent.final, key, overlap, 'handoff_overlap')]);
      this.markCoverageSafe(overlap, 'conflicting');
      return;
    }
    if (overlap) await this.commit([this.correctionRecord(recent.final, key, overlap, 'handoff_overlap')]);
    if (!this.callEnded) await this.o.sink.final(this.lane, recent.final, held.cursor, overlap);
  }
  private onSpeakersMerged(key: FinalKey, from: string, to: string): void {
    this.enqueueCommit(async () => {
      const recent = this.recent.get(key);
      if (!recent) return { records: [], after: async () => {} };
      const revision = recent.revisions + 1;
      const rev: MetadataRevision = { ...buildRevision(recent.final, revision, 'speakers_merged', {}, this.hostNow()), speakers: { from, to } };
      return { records: [{ key: journalKeys.metadata(key, revision), lane: this.journalLane, kind: 'metadata', payload: rev }], after: async (cursors) => {
        recent.revisions = revision;
        if (!this.correctionFinals.has(key)) await this.o.sink.metadata(this.lane, rev, recent.final, cursors[0]!);
      } };
    });
  }
  /** A final evicted from memory, read back with its latest revision number. */
  private async reload(key: FinalKey, s: Session): Promise<Recent | null> {
    const e = await this.o.journal.record(journalKeys.final(key));
    if (!e) return null;
    let revisions = 0;
    while (revisions < this.t.source.pending_metadata && await this.o.journal.record(journalKeys.metadata(key, revisions + 1))) revisions++;
    const r: Recent = { final: e.payload as SourceFinal, revisions, held: null, deadlineMs: null, session: s };
    this.remember(key, r);
    return r;
  }
  private remember(key: FinalKey, r: Recent): void {
    this.recent.set(key, r);
    while (this.recent.size > this.t.source.pending_metadata) {
      const [oldest, value] = this.recent.entries().next().value!;
      if (value.held || value.deadlineMs !== null) { this.fault('pending_bound_reached'); this.timingExpired(oldest, value); }
      this.recent.delete(oldest);
    }
  }
  private async nextOrdinal(providerSession: string): Promise<number> {
    const key = snapshotKeys.ordinal(this.kind, providerSession);
    let state = this.ordinals.get(key);
    if (!state) {
      const saved = await this.o.journal.readSnapshot(key);
      state = { next: Number((saved?.payload as { next?: number } | undefined)?.next ?? 0), revision: saved?.revision ?? 0 };
    }
    const ordinal = state.next;
    state.revision = await this.o.journal.snapshot(key, this.journalLane, state.revision, { next: ordinal + 1 });
    state.next = ordinal + 1;
    this.ordinals.set(key, state);
    if (this.ordinals.size > SESSION_HISTORY) this.ordinals.delete(this.ordinals.keys().next().value!);
    return ordinal;
  }
  /** A pending final whose timing did not come within the wait: timing unknown, spoken whole; its region stops pinning the cursor. */
  private timingExpired(key: FinalKey, r: Recent): void {
    r.deadlineMs = null;
    const region = r.session.uncertain.find((u) => u.key === key)?.range;
    if (region) this.markCoverageSafe(region, 'uncertain');
    if (r.held) {
      const cursor = r.held.cursor; r.held = null;
      const overlap = region ? this.overlapFor(r.session, region) : null;
      if (overlap) {
        this.correctionFinals.add(key);
        this.enqueue(async () => { await this.commit([this.correctionRecord(r.final, key, overlap, 'handoff_timing_unknown')]); this.markCoverageSafe(overlap, 'conflicting');
          if (!this.callEnded) await this.o.sink.withheld(this.lane, r.final, cursor); });
      } else if (!this.callEnded) this.enqueue(() => this.o.sink.final(this.lane, r.final, cursor, null));
    } else if (!this.correctionFinals.has(key)) this.o.sink.timingUnknown(this.lane, key);
  }

  // ------------------------------------------------------------------------------------------------ local recovery

  private onLocalFinal(f: { ref: SourceRef; job_id: string; words: { text: string; first: number; end_exclusive: number }[]; range: SampleRange; language: string | null }): void {
    const s = this.current;
    if (!s || s.provider !== 'local' || !this.ref || f.ref.capture_epoch !== this.ref.capture_epoch) return;
    const text = f.words.map((w) => w.text).join(' ').trim();
    if (!text) return;
    const ref = this.ref;
    const words: MetadataWord[] = f.words.map((w) => ({ text: w.text, start_frame: this.toView(w.first, f.ref, ref, false),
      end_frame: this.toView(w.end_exclusive, f.ref, ref, true), type: 'word', speaker_id: null, logprob: null }));
    this.localCovered = Math.max(this.localCovered, this.toView(f.range.end_exclusive, f.ref, ref, true));
    const session = `local:${f.ref.capture_epoch}`;
    this.enqueueCommit(async () => {
      const ordinal = await this.nextOrdinal(session);
      const span = wordSpan(words);
      const final = buildFinal({ ref, provider: 'local', ownerId: s.ownerId, providerSession: session, ordinal, text, languageCode: f.language, cause: 'local',
        timing: span ? { state: 'known', range: span } : { state: 'unknown' } });
      return this.prepareFinal(s, final, finalKey(final.id), words, this.feed.position);
    });
  }
  private onLocalUp(): void {
    const s = this.current;
    if (!s || s.provider !== 'local' || !this.ref || this.localCovered < 0) return;
    // local speech restarted while carrying this lane: the retained processed range since its last final is asked for again
    const gap = { first: this.localCovered, end_exclusive: this.feed.position };
    if (gap.end_exclusive > gap.first) void this.recoverWithLocal(gap, this.ref, true);
  }
  /** Local transcription of an interval no cloud session committed: correction evidence, or source when local carries the lane. */
  private async recoverWithLocal(interval: SampleRange, ref: SourceRef, admit: boolean): Promise<void> {
    if (!this.local) return;
    const view = this.views.find((v) => v.source_kind === this.kind && v.capture_epoch === ref.capture_epoch && v.view_id !== ref.view_id) ?? null;
    if (!view) { this.surfaceGap(ref.capture_epoch, interval, 'source_view_mismatch'); return; }
    const range = { first: this.toView(interval.first, ref, view, false), end_exclusive: this.toView(interval.end_exclusive, ref, view, true) };
    const result = await this.local.transcribe(view, range, this.t.source.local_model, this.t.speech.languages);
    if (!result.ok) { this.surfaceGap(ref.capture_epoch, interval, result.reason === 'language_unsupported' ? 'local_language_unsupported' : 'source_gap'); return; }
    const text = result.words.map((w) => w.text).join(' ').trim();
    if (!text) return;
    const words: MetadataWord[] = result.words.map((w) => ({ text: w.text, start_frame: this.toView(w.first, view, ref, false),
      end_frame: this.toView(w.end_exclusive, view, ref, true), type: 'word', speaker_id: null, logprob: null }));
    const session = `local-recovery:${ref.capture_epoch}`;
    this.enqueueCommit(async () => {
      const ordinal = await this.nextOrdinal(session);
      const ownerId = admit ? this.current?.ownerId ?? session : session;
      const final = buildFinal({ ref, provider: 'local', ownerId, providerSession: session, ordinal, text, languageCode: null, cause: 'local',
        timing: { state: 'known', range: wordSpan(words) ?? interval } });
      const key = finalKey(final.id);
      const records: JournalRecord[] = [];
      if (!admit) records.push(this.correctionRecord(final, key, interval, 'recovered_by_local_speech'));
      records.push({ key: journalKeys.final(key), lane: this.journalLane, kind: 'source_final', payload: final },
        { key: journalKeys.metadata(key, 1), lane: this.journalLane, kind: 'metadata', payload: buildRevision(final, 1, 'timestamps', { words }, this.hostNow()) });
      return { records, after: async (cursors) => {
        if (admit && !this.callEnded) await this.o.sink.final(this.lane, final, cursors[0]!, null);
        else this.correctionFinals.add(key);
      } };
    });
  }
  private toView(sample: number, from: SourceRef, to: SourceRef, end: boolean): number {
    if (from.view_id === to.view_id && from.capture_epoch === to.capture_epoch) return sample;
    const v = mapViewSample(sample, anchorOf(from), anchorOf(to));
    return Math.max(0, end ? Math.ceil(v) : Math.floor(v));
  }

  // ------------------------------------------------------------------------------------------------ health, rotation, pressure

  tick(now: number): void {
    if (this.stopping) return;
    for (const [key, r] of this.recent) if (r.deadlineMs !== null && now >= r.deadlineMs) this.timingExpired(key, r);
    if (this.paused && this.queued === 0 && now >= this.isolatedUntilMs) this.resume();
    for (const d of this.draining) d.rec?.tick(now);
    const s = this.current;
    // a reader just told to resume opens the session itself when it finds its place: one opened here would be dropped at once
    const reading = this.feed.captureEpoch === this.ref?.capture_epoch;
    if (!s && !this.paused && this.ref && reading) this.ensureSession(this.nextFrom ?? this.feed.position, true);
    if (s?.rec && !s.ready && now - s.openedMs > 2 * this.t.source.open_timeout_ms) { this.sessionFailed(s, 'recognizer_down', 'not_ready'); return; }
    // local speech carries the lane only while no cloud provider can: a provider that became usable takes over at the live edge
    if (s && !s.rec && now >= this.nextAttemptMs) {
      this.nextAttemptMs = now + this.t.source.reconnect_backoff_max_ms;
      const choice = this.choose();
      if (choice.provider && choice.provider !== 'local') { this.handoff('cloud_available', this.feed.position, false); return; }
    }
    if (s?.rec && s.ready) {
      s.rec.tick(now);
      this.pump(s);
      const src = this.t.source;
      if (now - s.rec.lastNetworkMs > src.network_deadline_ms) { this.sessionFailed(s, 'recognizer_down', 'network_deadline'); return; }
      // the final tail: open partial text standing still with no commit. The session is asked to finish the phrase, and replaced only
      // when it does not answer
      if (s.looped) { this.leaveLoop(s); return; }
      const still = now - s.partialChangedMs;
      if (s.openText.trim() && still >= src.final_tail_ms) {
        if (still >= 2 * src.final_tail_ms) { this.stalled(s, 'final_tail_stalled'); return; }
        // while speech goes on and the text of a session told its languages stands still, the person speaks one it was not told:
        // asked to finish, it would settle that speech as silence, so it is left to the replacement
        if (s.finishAskedMs <= s.partialChangedMs && !(s.into && this.unansweredMs(s, now) >= UNTOLD_SPEECH_MS)) { s.finishAskedMs = now; s.rec.finishPhrase(now); }
      }
      // no text for the progress deadline and enough speech heard meanwhile: bounded recovery; keepalives never count as progress.
      // The speech is measured, because after a quiet stretch the deadline is long past when the next person begins. The deadline
      // doubles from the second replacement on, so music or a steady noise is not a new session every few seconds
      const patience = src.progress_deadline_ms * 2 ** Math.min(Math.max(this.deafInARow - 1, 0), 4);
      if (still >= patience && this.unansweredMs(s, now) >= src.unanswered_speech_ms) {
        this.stalled(s, 'no_progress');
        return;
      }
      if (now - s.readyMs >= src.network_deadline_ms && this.unansweredMs(s, now) === 0) this.worksAgain();
      this.settleSilence(s, now);
      this.maybeRotate(s, now);
      if (s === this.current) this.followTranslation(s, now);
    }
    if (this.checkpointDirty) { this.checkpointDirty = false; this.enqueue(() => this.checkpoint()); }
  }
  /** Local speech reports speech as it begins (`ms` 0) and again, with its whole length, once it is over. */
  private onSpeech(ms: number): void {
    const now = Date.now();
    this.speechSeenMs = now;
    if (ms === 0) { this.speakingFromMs = now; return; }
    this.speakingFromMs = 0;
    this.spoken = this.spoken.filter((heard) => now - heard.endMs < this.speechWindowMs);
    this.spoken.push({ endMs: now, ms });
  }
  /** Older speech says nothing of the session: rare short sounds in a long quiet stretch never add up. */
  private get speechWindowMs(): number { return 2 * this.t.source.progress_deadline_ms; }
  /** How much speech was lately heard that the session owes words for, speech still going on included. */
  private unansweredMs(s: Session, now: number): number {
    const since = s.owedSinceMs;
    let ms = this.speakingFromMs ? now - Math.max(this.speakingFromMs, since) : 0;
    for (const heard of this.spoken) if (heard.endMs > since && now - heard.endMs < this.speechWindowMs) ms += Math.min(heard.ms, heard.endMs - since);
    return ms;
  }
  /** A session that hears and gives no phrase: a new one is fed the retained audio after the last phrase, once, and nobody is told,
   *  since the words still come. A second one in a row is reported. The same audio stalling again is left to local speech as a gap,
   *  and the lane goes on from now: sent over and over, one stretch the service cannot finish would hold back everything after it.
   *  A session told which languages to expect may have stopped at another one, so a service that finds the language itself hears the
   *  stretch, when there is one. Words had begun, so the stretch holds speech: the next session's silence does not settle it. */
  private stalled(s: Session, why: string): void {
    const again = this.resentFrom === s.committedThrough;
    this.resentFrom = again ? null : s.committedThrough;
    this.setHealth('degraded');
    if (++this.deafInARow > 1) { this.outage('recognizer_down'); this.interpreterDown(s); }
    this.o.sink.health(this.lane, { reason: why, provider: s.provider });
    if (s.into) { this.languageInDoubt = true; this.leaveToAnother(s); }
    this.handoff(why, null, again);
    if (why === 'final_tail_stalled' && !again && this.current) this.current.owedSinceMs = s.committedAtMs;
  }
  /** The service rests for a while, unless no other cloud service can carry the lane. */
  private leaveToAnother(s: Session): void {
    if (s.provider === 'local') return;
    this.unavailable.set(s.provider, Date.now() + this.t.source.reconnect_backoff_max_ms);
    const next = this.choose().provider;
    if (!next || next === 'local') this.unavailable.delete(s.provider);
  }
  /** The same sound often brings the same loop back, so another service hears it again from the last word before the loop. With no
   *  other one the same service is asked once more, and after a second loop in the same stretch the lane goes on from now. */
  private leaveLoop(s: Session): void {
    if (s.commitsInWork > 0 || s.provider === 'local') return;
    const again = this.loopedAt !== null && s.committedThrough - this.loopedAt < this.t.source.wire_replay_ms * s.ref.sample_rate / 1000;
    this.loopedAt = again ? null : s.committedThrough;
    this.leaveToAnother(s);
    this.setHealth('degraded');
    this.handoff('word_loop', null, again);
  }
  /** Silence is finished audio: what a live session was sent long enough ago, and answered with no text, holds no words. Without
   *  this a quiet stretch stays open for ever, and a dropped connection or a restarted worker goes back to the last phrase however
   *  long ago it was, so the next phrase waits behind the replayed silence or finds its audio already gone. Nothing is settled
   *  while text is open, a commit or its timing is on its way, local speech heard words this session has not answered, or a backlog
   *  is still being sent; evidence counts only up to the last sign of life from the service. */
  private settleSilence(s: Session, now: number): void {
    const src = this.t.source;
    if (this.feed.position - s.nextSample > s.ref.sample_rate) { s.sentAt.length = 0; return; }
    if (s.sentAt.at(-1)?.sample !== s.nextSample) s.sentAt.push({ ms: now, sample: s.nextSample });
    const answeredMs = Math.min(now, s.rec!.lastNetworkMs) - src.silence_settled_ms;
    let settled = -1;
    while (s.sentAt.length && s.sentAt[0]!.ms <= answeredMs) settled = s.sentAt.shift()!.sample;
    if (settled <= s.committedThrough || s.openText.trim() || s.commitsInWork > 0 || now - s.partialChangedMs < src.silence_settled_ms) return;
    if (this.unansweredMs(s, now) > 0 && now - Math.max(this.speechSeenMs, s.partialChangedMs) < src.progress_deadline_ms) return;
    for (const r of this.recent.values()) if (r.session === s && r.deadlineMs !== null) return;
    this.markCoverageSafe({ first: s.committedThrough, end_exclusive: settled }, 'committed');
    s.committedThrough = settled; this.checkpointDirty = true;
  }
  /** Soniox streams end at a fixed duration: renewed at an observed quiet boundary inside the margin, disjoint, with no backlog. */
  private maybeRotate(s: Session, now: number): void {
    if (s.provider !== 'soniox') return;
    const age = now - s.openedMs, cap = this.t.source.soniox_stream_cap_ms, margin = this.t.source.rotation_margin_ms;
    if (age < cap - margin) return;
    const quiet = !s.openText.trim() && now - s.partialChangedMs >= this.t.source.quiet_boundary_ms;
    if (quiet || age >= cap - margin / 3) this.handoff('rotation_due', s.nextSample, false);
  }
  /** Commit work: built once, so a retry after pressure commits the very same records (the journal returns their cursors). */
  private enqueueCommit(build: () => Promise<Prepared>): void {
    let prepared: Prepared | null = null;
    this.enqueue(async () => {
      prepared ??= await build();
      if (!prepared.records.length) { await prepared.after([]); return; }
      const cursors = await this.commit(prepared.records);
      await prepared.after(cursors);
    });
  }
  private enqueue(job: () => Promise<void>): void {
    if (this.stopping) return;
    if (this.queued >= this.t.source.pending_finals) { this.fault('pending_bound_reached'); this.pause('pending_bound_reached'); return; }
    this.queued++;
    this.work = this.work.then(() => this.run(job)).finally(() => { this.queued--; });
  }
  /** One unit of journal work. Under this lane's journal pressure it is retried up to `pressure_retries` times while the lane is
   *  paused; past that the lane is isolated and the work dropped: its audio stays retained in the ring and the durable cursor has
   *  not passed it, so the lane re-recognizes it when it resumes. Any other error is a fault with its reason. */
  private async run(job: () => Promise<void>): Promise<void> {
    for (let attempt = 0; !this.stopping; attempt++) {
      try { await job(); return; }
      catch (error) {
        const reason = reasonOf(error);
        if (!PRESSURE.has(reason)) { this.fault(reason); return; }
        this.pause(reason);
        // the pause above already raised this reason as the lane's visible fault
        if (attempt >= this.t.source.pressure_retries) {
          this.isolatedUntilMs = Date.now() + this.t.source.reconnect_backoff_max_ms;
          return;
        }
        await delay(Math.min(this.t.source.reconnect_backoff_ms * 2 ** attempt, this.t.source.reconnect_backoff_max_ms));
      }
    }
  }
  /** Only this lane's input stops; its sessions close (their timing-less finals mark the interval they may cover) and it resumes
   *  later from its durable cursor in the retained ring. */
  private pause(reason: string): void {
    if (this.paused) return;
    this.giveUpStale();
    this.paused = reason; this.feed.pause(); this.setHealth('gap');
    this.o.sink.fault(this.lane, reason);
    for (const s of [this.current, ...this.draining]) if (s) {
      if (s.nextSample > s.committedThrough) this.addOverlap({ range: { first: s.committedThrough, end_exclusive: s.nextSample }, dead: s });
      this.closeSession(s);
    }
    this.current = null; this.draining.clear();
  }
  private resume(): void {
    if (!this.paused || !this.coverage || !this.ref) return;
    this.paused = null;
    const from = this.coverage.resumeSample(this.feed.position);
    this.nextFrom = from;
    this.feed.resumeAt({ capture_epoch: this.ref.capture_epoch, view_id: this.ref.view_id, sample: from });
    this.setHealth('degraded');
  }
  retry(): void { this.isolatedUntilMs = 0; if (this.paused) this.resume(); }
  /** What can carry the lane changed (local speech said which languages its model hears): a lane with no source tries again at its
   *  next tick, not after the whole backoff, so a call with no keys starts on the Mac's model as soon as local speech answers. */
  sourcesChanged(): void { if (!this.current) this.nextAttemptMs = 0; }
  /** The glossary changed: the running Scribe session gets the new keyterms; any new session reads them at open. */
  keytermsChanged(): void { if (this.current?.ready) this.syncKeyterms(this.current); }
  /** A glossary that changed while the session was opening is sent as soon as it is open. */
  private syncKeyterms(s: Session): void {
    const terms = this.o.keyterms(), version = JSON.stringify(terms);
    if (!(s.rec instanceof ScribeRecognizer) || version === s.keyterms) return;
    if (s.rec.updateKeyterms(terms)) s.keyterms = version;
  }
  /** The worker's admission reports later states (admitted, leased, rendered, uncertain) of source intervals. */
  markCoverage(range: SampleRange, state: CoverageState): void { this.markCoverageSafe(range, state); this.checkpointDirty = true; }
  /** A coverage record that would pass its bound first gives up audio no session can hear any more; when that is not enough, this
   *  lane pauses with a visible fault instead of growing or dropping intervals. */
  private markCoverageSafe(range: SampleRange, state: CoverageState): void {
    const full = (error: unknown) => { if (reasonOf(error) !== 'pending_bound_reached') throw error; };
    try { this.coverage?.mark(range, state); return; } catch (error) { full(error); }
    if (this.giveUpStale()) try { this.coverage?.mark(range, state); return; } catch (error) { full(error); }
    this.pause('pending_bound_reached');
  }
  /** Open audio older than what sessions are fed from is reported as a gap: left open, it would send the lane back over everything
   *  said since, however long ago it was. Returns whether there was any. */
  private giveUpStale(): boolean {
    if (!this.coverage || !this.ref) return false;
    const stale = this.coverage.openBefore(this.feed.position - this.t.source.wire_replay_ms * this.ref.sample_rate / 1000);
    for (const range of stale) this.surfaceGap(this.coverage.captureEpoch, range, 'source_gap');
    return stale.length > 0;
  }
  private async checkpoint(): Promise<void> {
    if (!this.coverage || !this.ref) return;
    const sample = this.coverage.resumeSample(this.feed.position);
    const hostNs = parseHostNs(this.ref.anchor.host_ns) + BigInt(Math.round((sample - this.ref.anchor.sample) * 1e9 / this.ref.sample_rate));
    const cursor: CursorSnapshot = { capture_epoch: this.coverage.captureEpoch, view_id: this.coverage.viewId, sample, host_ns: formatHostNs(hostNs < 0n ? 0n : hostNs) };
    await this.writeSnapshot(snapshotKeys.coverage(this.kind), this.coverage.snapshot());
    await this.writeSnapshot(snapshotKeys.cursor(this.kind, LANE_OWNER), cursor);
    for (const s of [this.current, ...this.draining]) if (s?.state && s.rec) await this.writeProviderState(s);
  }
  /** Provider state, coalesced to one write per checkpoint; Scribe's local clock reading is stored as capture's clock. */
  private async writeProviderState(s: Session): Promise<void> {
    const st = s.state!; s.state = null;
    const session = s.rec!.providerSession || s.ownerId;
    if (st.key === 'scribe') {
      const hr = st.payload.last_commit_hr, mapped = typeof hr === 'string' ? this.o.clock.now(BigInt(hr)) : null;
      const payload: ScribeSnapshot = { last_commit_host_ns: mapped === null ? null : formatHostNs(mapped), outstanding_safeguard: st.payload.outstanding_safeguard === true,
        commits_seen: Number(st.payload.commits_seen ?? 0) };
      await this.writeSnapshot(snapshotKeys.scribe(this.kind, session), payload);
    } else await this.writeSnapshot(snapshotKeys.soniox(this.kind, session), { ...st.payload, epoch: s.ref.capture_epoch });
  }
  private async writeSnapshot(key: string, payload: unknown): Promise<void> {
    const revision = await this.o.journal.snapshot(key, this.journalLane, this.snapshotRevisions.get(key) ?? 0, payload);
    this.snapshotRevisions.set(key, revision);
  }
  private async commit(records: JournalRecord[]): Promise<number[]> {
    const cursors = await this.o.journal.commit(this.journalLane, records);
    records.forEach((r, i) => {
      const event = sourceEventOf({ cursor: cursors[i]!, key: r.key, lane: r.lane, kind: r.kind, payload: r.payload } satisfies JournalEvent);
      if (event) this.o.outbox.published(cursors[i]!, event);
    });
    return cursors;
  }
  private surfaceGap(epoch: number, interval: SampleRange, reason: string): void {
    if (interval.end_exclusive <= interval.first) return;
    this.markCoverageSafe(interval, 'uncertain');
    this.enqueue(async () => { await this.commit([{ key: journalKeys.gap(this.kind, epoch, interval, reason), lane: this.journalLane, kind: 'gap', payload: { source_kind: this.kind, capture_epoch: epoch, interval, reason } }]); });
    this.o.sink.fault(this.lane, reason, interval);
  }
  private fault(reason: string): void { this.o.sink.fault(this.lane, reason); }
  /** Recognition does not work on this lane, for this reason, until `worksAgain`. */
  private outage(reason: string): void { this.outages.add(reason); this.fault(reason); }
  /** Words came, or a session outlived the time in which a refused or dropped one ends. */
  private worksAgain(): void {
    if (!this.outages.size) return;
    const reasons = [...this.outages];
    this.outages.clear();
    this.o.sink.recovered(this.lane, reasons);
  }
  private setHealth(h: SourceHealth): void { if (h !== this.health) { this.health = h; this.status(); } }
  private status(): void {
    const s = this.current;
    this.o.sink.status(this.lane, { provider: s?.provider ?? 'none', owner_id: s?.ownerId ?? '', capture_epoch: this.ref?.capture_epoch ?? 0, health: this.health });
  }
  /** Capture's clock now; it is seeded at start from capture's acknowledged start, so it always has an observation. */
  private hostNow(): bigint { return this.o.clock.now() ?? parseHostNs(this.ref?.anchor.host_ns ?? '0'); }

  // ------------------------------------------------------------------------------------------------ call end and stop

  /** Detected call end: recognition finishes the audio already captured up to `lastSample` through each provider's own completion,
   *  bounded; translation output has already stopped, so new finals reach the transcript and never the voice. */
  async endInput(lastSample: number | undefined): Promise<SourceDrainResult> {
    this.callEnded = true;
    const last = lastSample ?? this.feed.header?.writeIndex ?? this.feed.position;
    // a lane between sessions (a handoff in back-off) still recognizes what was captured: the replacement opens now
    if (!this.current && this.ref && !this.paused) { this.nextAttemptMs = 0; this.ensureSession(this.nextFrom ?? this.feed.position, true); }
    const lastFinal = () => this.current?.lastFinal ?? [...this.draining].at(-1)?.lastFinal ?? null;
    if (!this.current && !this.draining.size) {
      const from = this.coverage?.resumeSample(last) ?? last;
      if (this.ref && last > from) this.surfaceGap(this.ref.capture_epoch, { first: from, end_exclusive: last }, 'call_end_drain_timeout');
      await Promise.race([this.work, delay(this.t.worker.journal_shutdown_ms)]);
      this.stop();
      return { source_kind: this.kind, drained: this.ref && last > from ? 'failed' : 'complete' };
    }
    const stopped = new Promise<void>((resolve) => this.feed.once('stopped', () => resolve()));
    this.feed.endAtSample(last);
    const t = this.t.worker;
    let final: FinalKey | null = null;
    const outcome = await Promise.race([
      (async () => {
        await stopped;
        const sessions = [this.current, ...this.draining].filter((x): x is Session => !!x);
        final = lastFinal();
        this.current = null;
        for (const x of sessions) {
          x.fenceAt = Math.min(x.fenceAt ?? last, last); x.finishing = true;
          if (x.rec) { this.draining.add(x); x.sendBudgetMs = this.t.source.wire_replay_ms; this.pump(x); }
        }
        await Promise.all([...this.draining].map((x) => new Promise<void>((resolve) => { if (x.rec!.drained) resolve(); else x.rec!.once('drained', () => resolve()); })));
        return 'complete' as const;
      })(),
      delay(t.call_end_drain_ms).then(() => 'timeout' as const),
    ]);
    if (outcome === 'timeout') for (const x of [...this.draining]) this.drainFault(x, 'call_end_drain_timeout');
    // the finals of the drain are journaled before the lane reports; the journal's own shutdown bound applies
    await Promise.race([this.work, delay(t.journal_shutdown_ms)]);
    final ??= lastFinal();
    this.stop();
    return { source_kind: this.kind, drained: outcome, ...(final ? { last_final: final } : {}) };
  }
  /** Recording Off and shutdown: every socket closes now, nothing drains. Shutdown state is set before anything can re-enter. */
  stop(): void {
    if (this.stopping) return;
    this.stopping = true;
    this.feed.stop();
    for (const s of [this.current, ...this.draining]) if (s?.rec) s.rec.close();
    this.current = null; this.draining.clear();
  }
  async settled(): Promise<void> { await this.work; }
}

function trim(c: WireChunk, from: number, fence: number | null): WireChunk | null {
  const first = Math.max(c.range.first, from), end = fence === null ? c.range.end_exclusive : Math.min(c.range.end_exclusive, fence);
  if (end <= first) return null;
  if (first === c.range.first && end === c.range.end_exclusive) return c;
  const bytesPerSample = 2;
  return { ...c, range: { first, end_exclusive: end }, bytes: c.bytes.subarray((first - c.range.first) * bytesPerSample, (end - c.range.first) * bytesPerSample) };
}

/** The call's source path: both lanes, local recovery and the shared health clock. */
export class SourcePath {
  private readonly o: SourcePathOptions;
  readonly local: LocalRecovery;
  readonly lanes: Record<SourceKind, SourceLane>;
  private timer?: NodeJS.Timeout;
  constructor(o: SourcePathOptions) {
    this.o = o;
    this.local = new LocalRecovery({ socketPath: `${o.mc}/run/localspeech.sock`, callId: o.callId, buildSha: o.buildSha, heartbeatMs: o.tunables.source.local_heartbeat_ms,
      reconnectMs: o.tunables.source.reconnect_backoff_ms, queue: o.tunables.source.local_queue, replyTimeoutMs: o.tunables.worker.call_end_drain_ms * 2,
      maxLineBytes: o.tunables.ipc.max_line_bytes });
    const capabilities = o.capabilities;
    if (capabilities instanceof OpenCapabilities) this.local.on('languages', (languages) => capabilities.setLocalLanguages(languages));
    this.lanes = { mic: new SourceLane('mic', o, this.local, () => this.lanes.remote.languagesHeard()),
      remote: new SourceLane('remote', o, this.local, () => this.lanes.mic.languagesHeard()) };
    this.local.on('languages', () => { for (const lane of Object.values(this.lanes)) lane.sourcesChanged(); });
  }
  async start(hello: Pick<CaptureHello, 'sources' | 'views' | 'privacy_stopped' | 'call_ended'>): Promise<void> {
    if (hello.privacy_stopped) return;
    // capture stamped each acknowledged start with its own clock: the first observation of it, before any heartbeat
    for (const kind of ['mic', 'remote'] as const) { const s = hello.sources[kind]; if (s) this.o.clock.observe(s.start_host_ns); }
    this.local.setViews(hello.views);
    this.local.start();
    await Promise.all((['mic', 'remote'] as const).map((kind) => this.lanes[kind].start(hello.sources[kind], hello.views)));
    this.timer = setInterval(() => { const now = Date.now(); for (const lane of Object.values(this.lanes)) lane.tick(now); }, TICK_MS);
    if (hello.call_ended) await this.callEnd({});
  }
  viewsChanged(views: SourceRef[]): void {
    this.local.setViews(views);
    for (const lane of Object.values(this.lanes)) lane.setViews(views);
  }
  rawMaps(maps: { mic?: RawMap | null; remote?: RawMap | null }): void {
    for (const kind of ['mic', 'remote'] as const) if (maps[kind] !== undefined) this.lanes[kind].setRawMap(maps[kind] ?? null);
  }
  markCoverage(kind: SourceKind, range: SampleRange, state: CoverageState): void { this.lanes[kind].markCoverage(range, state); }
  retryLane(kind: SourceKind): void { this.lanes[kind].retry(); }
  keytermsChanged(): void { for (const lane of Object.values(this.lanes)) lane.keytermsChanged(); }
  /** Recording Off: all vendor traffic stops now, nothing drains, nothing more is read. */
  privacyStop(): void { this.shutdown(); }
  async callEnd(lastSamples: { mic?: number; remote?: number }): Promise<SourceDrainResult[]> {
    const results = await Promise.all((['mic', 'remote'] as const).map((kind) => this.lanes[kind].endInput(lastSamples[kind])));
    this.shutdown();
    return results;
  }
  shutdown(): void {
    clearInterval(this.timer); this.timer = undefined;
    for (const lane of Object.values(this.lanes)) lane.stop();
    this.local.stop();
  }
  async settled(): Promise<void> { await Promise.all(Object.values(this.lanes).map((l) => l.settled())); }
}
