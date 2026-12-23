// The voice worker's two actors, Speak and Listen. Each lane turns committed source finals into translated speech on its own:
// admission (journaled before anything is translated), translation, the guarded voice text (journaled before it is sent),
// streaming parents on the lane's own synthesis socket, the lane's PCM spool and capture's playback evidence. Nothing of one lane
// waits for the other. Output goes to capture only while capture authority holds, the lane translates and the call runs; heard
// audio is never synthesized again without a person's replay, and every unit ends in one journaled disposition.
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { call } from '../models/anthropic.ts';
import type WebSocket from 'ws';
import { LaneSpool } from './pcm-spool.ts';
import { DialogueSocket, type DialogueContext, type ContextDone, type DictionaryLocator } from './dialogue.ts';
import { HttpDialogue } from './dialogue-http.ts';
import { TranslationClient, type TranslationJob, type TranslationOutcome, type TranslatorEffort, type TranslatorModel } from './translator.ts';
import { TranslationAhead } from './translation-ahead.ts';
import { SpeakingPace } from './speaking-pace.ts';
import { controlsOf, needsLabels, speechRepresentation, splitAtBoundaries, wordSeparator } from './literals.ts';
import { parseOutputFormat, sameLanguage, writtenIn, type VoiceSettings } from './languages.ts';
import { ROUTE_MANIFEST, synthesisLanguageCode, type ResolveInput } from './route-resolver.ts';
import { HeardScripts, isDrawnOutSound } from './non-speech.ts';
import { PitchEvidence } from './pitch-evidence.ts';
import { UsageMeter } from './usage.ts';
import { alignWords } from './source-cuts.ts';
import { sampleHostNs } from './source-mapping.ts';
import { sourceEventOf, type SourceOutbox } from './source-outbox.ts';
import type { SourceSink } from './source-owner.ts';
import type { CaptureClock } from './source-clock.ts';
import type { WorkerKeys } from '../keys/provider.ts';
import {
  InterfaceError, LANE_OF_SOURCE, SOURCE_OF_LANE, finalKey, formatHostNs, journalKeys, parentKey, snapshotKeys,
  type Admission, type CancelResult, type CaptureHello, type CaptureHelloReply, type CommandInterval, type CoverageState, type DispositionState,
  type FinalKey, type GlossaryEntry, type HostNs, type JournalEvent, type JournalKind, type JournalLane, type JournalPort, type JournalRecord, type JournalSnapshot, type LaneDesired,
  type LaneFault, type LaneRestore, type LaneStatusPayload, type MetadataRevision, type MetadataWord, type Parent, type ParentInventory,
  type ParentKey, type PCMBlock, type PCMFormat, type PlaybackReceipt, type RawMap, type SampleRange, type SourceContext, type SourceCut,
  type SourceDrainResult, type SourceFinal, type SourceHealth, type SourceKind, type SourceRef, type SpeechRepresentation, type TargetOption,
  type TextRange, type UsageRecord, type VoiceEventPayload, type VoiceLane, type VoicePlan, type VoiceTunables, type WorkerToCapture,
} from './interfaces.ts';

export type PlanInput = ResolveInput;
export type PlanResult = { ok: true; plan: VoicePlan } | { ok: false; reason: string; detail?: string };
export type SourcePathLike = {
  start(hello: Pick<CaptureHello, 'sources' | 'views' | 'privacy_stopped' | 'call_ended'>): Promise<void>;
  viewsChanged(views: SourceRef[]): void;
  rawMaps(maps: { mic?: RawMap | null; remote?: RawMap | null }): void;
  markCoverage(kind: SourceKind, range: SampleRange, state: CoverageState): void;
  keytermsChanged(): void;
  privacyStop(): void;
  callEnd(lastSamples: { mic?: number; remote?: number }): Promise<SourceDrainResult[]>;
  shutdown(): void;
};
/** The journal port with lane-scoped reads (a lane reads through its own mailbox) and the thread's two notices. */
export type WorkerJournal = Pick<JournalPort, 'commit' | 'snapshot' | 'consumerAck' | 'consumerCursor'> & {
  readSnapshot(key: string, lane?: JournalLane): Promise<JournalSnapshot | null>;
  record(key: string, lane?: JournalLane): Promise<JournalEvent | null>;
  replay(after: number, limit: number, kinds?: JournalKind[], lane?: JournalLane): Promise<JournalEvent[]>;
  on(event: 'fatal', f: (reason: string) => void): unknown; on(event: 'lane_timeout', f: (lane: JournalLane) => void): unknown;
};
export type WorkerDeps = {
  callId: string; captureInstance: string; workerInstance: string; mc: string; liveDir: string;
  tunables: VoiceTunables; settings: VoiceSettings; config: Record<string, unknown>;
  journal: WorkerJournal; outbox: SourceOutbox;
  capture: { send(message: WorkerToCapture): boolean };
  main: { voiceEvent(lane: VoiceLane, event: VoiceEventPayload): void };
  keys: WorkerKeys; consent: () => boolean;
  resolvePlan: (input: PlanInput) => PlanResult; targetOptions: () => TargetOption[];
  translatorCall: typeof call;
  endpoints: { dialogue: string; dialogueHttp: string };
  /** the person's configured pronunciation dictionaries (each with its version); none by default */
  dictionaries?: DictionaryLocator[];
  connect?: (url: string, headers: Record<string, string>) => WebSocket; fetchFn?: typeof fetch;
  clock: CaptureClock;
  createSourcePath: (sink: SourceSink) => SourcePathLike;
  /** a diagnostic line for the worker log: never transcript text, never a key */
  log: (event: Record<string, unknown>) => void;
  /** the call's work is over (call end drained, or a fatal journal): the process may close the journal and exit */
  finished: (reason: string) => void;
};

/** Commit causes that do not end a turn: a parent stays open for the rest of the speaker's turn. */
const MID_TURN: ReadonlySet<string> = new Set(['safeguard', 'server_auto']);
/** how often call end looks for parents still waiting for capture's terminal receipt */
const CALL_END_POLL_MS = 50;
/** how soon work the journal could not take is tried again */
const JOURNAL_RETRY_MS = 1000;
/** voice events that change a line's mark, kept for a main that connects again */
const MARK_EVENTS_KEPT = 200;
/** Dispositions of a phrase the listener did not hear as a whole: the window marks it, and a person may ask for it again. */
const REPLAYABLE: ReadonlySet<DispositionState> = new Set(['unsaid', 'uncertain', 'partial', 'faulted']);
/** Source states in which nothing new is heard on a side. */
const SOURCE_SILENT: ReadonlySet<SourceHealth> = new Set(['gap', 'down']);
const JOURNAL_PRESSURE: ReadonlySet<string> = new Set(['journal_timeout', 'journal_lane_full', 'journal_mailbox_full']);
/** Evidence goes to the terminal reserve when the lane's share is full, or when an earlier attempt already stored it there. */
const TERMINAL_FALLBACK: ReadonlySet<string> = new Set(['journal_lane_full', 'journal_identity_conflict']);
const DISPOSITION_KINDS = ['admission', 'target_range', 'output_lease', 'disposition'] as const;
const REPLAY_PAGE = 64;
/** usage records waiting for the journal, at most, and how many one write takes */
const OWED_USAGE_MAX = 1024, USAGE_BATCH = 16;
/** The meeting goal given to Soniox as general context, at most (the context is bounded as a whole by the service). */
const SONIOX_GOAL_CHARS = 500;

type Window = { from: SourceCut | null; mode: 'own' | 'off' | 'translate'; target_generation: number; plan: VoicePlan | null };
type UnitTiming = { source_end_ns: HostNs | null; final_ns: HostNs | null; admitted_ns: HostNs | null; translated_ns: HostNs | null;
  first_pcm_ns: HostNs | null; first_block_ns: HostNs | null; first_render_ns: HostNs | null; last_render_ns: HostNs | null };
type Unit = {
  unit_id: string; admission: Admission; source_text: string; language: string | null; final_keys: FinalKey[]; endsTurn: boolean;
  window: Window; state: 'queued' | 'translating' | 'translated' | 'done';
  target_text: string | null;
  /** the translation on its way to the voice, in order: texts still to be guarded, the journaled voice texts, how many of those the
   *  unit's parent was given, and whether no more text will come */
  texts: string[]; parts: SpeechRepresentation[]; given: number; complete: boolean;
  /** the translation broke off after some of it went to the voice, for this reason */
  brokenOff: string | null;
  /** a later phrase failed for this reason: the original returns once this one is in capture's queue */
  thenOriginal: string | null;
  /** counts translations of this unit whose text may be in the journal: a unit given another text names its texts anew */
  take: number;
  /** a text of this take was sent to the journal, whether or not its reply came */
  named: boolean;
  /** the record of the voice text being journaled: after a write with no reply the same record is sent again, never a changed one */
  writing: { text: string; representation: SpeechRepresentation; record: JournalRecord } | null;
  parent: ParentRun | null;
  abort: AbortController; admitted_ms: number; timing: UnitTiming; replay: boolean;
  /** how long the person spoke these words, once their times are known */
  spoken_ms: number | null;
};
type ParentRun = {
  key: ParentKey; parent: Parent; units: Unit[]; plan: VoicePlan | null; context: DialogueContext | null; http: AbortController | null;
  inputClosed: boolean; state: 'generating' | 'complete' | 'failed'; published: number; queued: Buffer[]; writing: Promise<void> | null;
  counters: PlaybackReceipt['counters'] | null; settled: boolean;
  /** how fast capture plays it, fixed with its first block */
  speed: number;
  /** blocks in the spool that capture has not been given yet: a parent waits for its turn (`publish`) */
  blocks: PCMBlock[];
  /** the complete generation's frame count, until its `parent_end` has been sent */
  end: number | null;
  /** the last voice text sent, for the separator between appended ranges */
  lastText: string;
  /** the synthesis socket this parent streams on (null on the HTTP route) */
  socketKey: string | null;
};
/** The journaled voice text of a part; `last: false` marks one with more text after it. */
type JournaledRange = TextRange & SpeechRepresentation & { last?: false };
/** A final waiting for admission; `words` arrive with a later metadata revision. */
type HeldFinal = { final: SourceFinal; cursor: number; excluded: SampleRange | null; words: MetadataWord[] | null;
  /** it may repeat words another session already gave, and nothing can tell: it is marked for the person instead of being said */
  withheld?: true };
type MarkEvent = Exclude<VoiceEventPayload, { type: 'partial' }>;
/** Units that are over, and what is written about them. */
type Disposal = { units: Unit[]; prior: Unit['state'][]; records: JournalRecord[]; state: DispositionState; reason: string; interval: SampleRange | undefined };

/** Runs lane work in the background; a failure becomes a lane fault, never an unhandled rejection. */
const background = (l: { fault(reason: string): void }, work: Promise<unknown>): void => { work.catch((e) => l.fault(reasonOf(e))); };
const reasonOf = (e: unknown): string => e instanceof InterfaceError ? e.reason : String((e as Error)?.message ?? e).split(':')[0]!;
const isTranslatorModel = (model: string | null): model is TranslatorModel => model === 'claude-sonnet-5-5' || model === 'claude-opus-5-5';
/** The translator effort a plan was resolved with: its profile id is `<model>:<effort>`. */
const effortOf = (plan: VoicePlan): TranslatorEffort => {
  const effort = plan.translator_profile_id.slice(plan.translator_profile_id.lastIndexOf(':') + 1);
  if (effort !== 'low' && effort !== 'medium' && effort !== 'high') throw new InterfaceError('route_unavailable', 'translator_profile_id');
  return effort;
};
/** The id of a unit's voice text number `part`: the unit's own id for the first one of its first translation. */
const rangeId = (unitId: string, take: number, part: number): string => take || part ? `${unitId}#${take}.${part}` : unitId;
const unitOfRange = (id: string): string => id.split('#')[0]!;
/** Nothing of the unit is left to give to a parent. */
const handedOver = (u: Unit): boolean => u.complete && !u.texts.length && u.given === u.parts.length;
/** The unit's whole text is known: it goes to the voice as one part. */
const sayWhole = (u: Unit, text: string): void => { u.target_text = text; u.texts = [text]; u.complete = true; u.state = 'translated'; };
/** Divides the time a final was spoken in among its units by their length. */
const shareSpoken = (units: Unit[], ref: SourceFinal['source_ref'], range: SampleRange): void => {
  const ms = Number(sampleHostNs(ref, range.end_exclusive) - sampleHostNs(ref, range.first)) / 1e6;
  const length = units.reduce((n, u) => n + u.source_text.length, 0);
  if (ms > 0) for (const u of units) u.spoken_ms = ms * u.source_text.length / length;
};
/** The cancel status of a parent capture holds nothing of. */
const NOTHING_HEARD = (key: ParentKey): CancelResult => ({ parent_key: key, fenced_at_frame: 0, irrevocable_frames: 0, effect_state_revoked: true, status: 'zero_output' });
/** A unit's journaled voice texts, from its latest translation, and whether they are the whole of it. */
const partsOf = (unitId: string, read: (id: string) => JournaledRange | undefined): { parts: JournaledRange[]; take: number; complete: boolean } => {
  let take = 0;
  while (read(rangeId(unitId, take + 1, 0))) take++;
  const parts: JournaledRange[] = [];
  for (let r = read(rangeId(unitId, take, 0)); r; r = read(rangeId(unitId, take, parts.length))) parts.push(r);
  return { parts, take, complete: parts.length > 0 && parts.at(-1)!.last !== false };
};
/** A unit's state read again after an await: another path may have settled it meanwhile. */
const settled = (u: { state: string }): boolean => u.state === 'done';
const newerFirst = (a: LaneFault, b: LaneFault) => (BigInt(b.since_host_ns) > BigInt(a.since_host_ns) ? 1 : -1);
/** A cut compares by capture epoch first, then by sample. */
const afterCut = (epoch: number, sample: number, cut: SourceCut | null): boolean =>
  !cut || epoch > cut.capture_epoch || (epoch === cut.capture_epoch && sample >= cut.cut_sample);

class Lane {
  readonly lane: VoiceLane;
  readonly kind: SourceKind;
  private readonly w: VoiceWorker;
  windows: Window[] = [{ from: null, mode: 'own', target_generation: 0, plan: null }];
  readonly prepared = new Map<string, { target: string; target_generation: number; plan: VoicePlan; expiresMs: number; pending: boolean }>();
  readonly commits = new Map<string, { committed: true }>();
  readonly units: Unit[] = [];
  readonly parents = new Map<ParentKey, ParentRun>();
  /** finals in the order they were said; the first one is admitted before any later one */
  readonly held = new Map<FinalKey, HeldFinal>();
  /** a final of this epoch ended after this window's cut, so every later one lies after the cut too and needs no words for it */
  pastCut: { window: Window; epoch: number } | null = null;
  /** finals admitted before their words and language arrived */
  readonly untimed = new Map<FinalKey, SourceFinal>();
  /** the next try of what the journal could not take: dispositions, admissions, the next output step */
  journalRetry: NodeJS.Timeout | undefined;
  /** dispositions the journal could not take yet, oldest first: their units are over, only the record is missing */
  readonly owed: Disposal[] = [];
  settlingOwed = false;
  /** receipts not acknowledged because the journal could not take them; no more than capture has parents to report on */
  readonly owedReceipts = new Map<string, { request_id: string; receipt: PlaybackReceipt }>();
  /** the admission id of a replay whose write had no reply: asked for again, it is the same replay and never a second one */
  readonly replayIds = new Map<string, string>();
  readonly faults = new Map<string, LaneFault>();
  /** faults about one phrase or one stretch of sound: each leaves the status after `voice.passing_fault_ms` */
  private readonly passing = new Map<string, NodeJS.Timeout>();
  readonly counts = { said: 0, unsaid: 0, uncertain: 0, cancelled_by_person: 0 };
  readonly audibleFinals = new Set<FinalKey>();
  /** admissions a person may replay: admission id → its units that have a journaled voice text, oldest first, bounded */
  readonly exposed = new Map<string, string[]>();
  /** pitch of this lane's own source, the evidence for an Automatic stock voice */
  readonly pitch = new PitchEvidence();
  readonly history: { source: string; translation: string; target_generation: number }[] = [];
  /** translations prepared for the phrase still being said */
  readonly ahead: TranslationAhead;
  readonly pace = new SpeakingPace(() => this.t.voice.pace_max);
  /** the last phrase was in the target's own language: the next one probably needs no translation either */
  saidInTarget = false;
  spool: LaneSpool | null = null;
  /** synthesis sockets by model, voice, format and language; one whose parents all ended is closed when another key opens */
  readonly sockets = new Map<string, DialogueSocket>();
  /** parents between their lease and an open transport: no output step runs meanwhile, so no text goes to a parent that cannot
   *  send it and no second parent opens for units a retry is re-sending */
  opening = 0;
  /** the lane's latest revocation (Own, Off, Recording Off): an admission whose commit straddled one takes its disposition */
  revoked = { count: 0, state: 'cancelled_by_person' as DispositionState, reason: '' };
  outputEpoch = 0;
  routeState: 'ready' | 'lost' | 'migrating' = 'ready';
  journalFenced = false;
  stopped = false;
  /** one output step (voice text or parent) runs at a time; a step that cannot progress waits for the next event */
  stepping = false;
  admitted = 0;
  /** admissions already made (restored or recent): a final delivered again is never admitted twice */
  readonly admissionIds = new Set<string>();
  /** parents capture still holds whose generation stopped with the previous worker: settled after the hello reply */
  readonly recovered: ParentRun[] = [];
  source: { provider: string; owner_id: string; capture_epoch: number; health: SourceHealth } = { provider: '', owner_id: '', capture_epoch: 0, health: 'ok' };
  timing: LaneStatusPayload['timing'] = { first_pcm_ms: null, complete_pcm_ms: null, first_render_ms: null };
  private statusTimer: NodeJS.Timeout | undefined;
  private lastStatusMs = 0;
  private chain: Promise<void> = Promise.resolve();
  private chained = 0;
  constructor(w: VoiceWorker, lane: VoiceLane) {
    this.w = w; this.lane = lane; this.kind = SOURCE_OF_LANE[lane];
    this.ahead = new TranslationAhead({ stillMs: () => this.t.voice.translate_ahead_ms, jobFor: (text, language) => w.jobAhead(this, text, language),
      translate: (job, signal, give) => w.translateAhead(job, signal, give) });
  }
  get t(): VoiceTunables { return this.w.d.tunables; }
  get current(): Window { return this.windows.at(-1)!; }
  get translating(): boolean { return this.current.mode === 'translate' && !this.stopped; }

  /** Lane work that changes journaled state runs in order; the queue is bounded, and a full queue is a lane fault. */
  serial(task: () => Promise<void>): Promise<void> {
    if (this.chained >= this.t.source.pending_finals) { this.fault('pending_bound_reached'); return Promise.resolve(); }
    this.chained++;
    const run = this.chain.then(task).catch((e) => { this.fault(reasonOf(e)); this.w.d.log({ event: 'lane_task_failed', lane: this.lane, reason: reasonOf(e) }); })
      .finally(() => { this.chained--; });
    this.chain = run;
    return run;
  }

  fault(reason: string, interval?: SampleRange, unitIds?: string[]): void {
    const since = this.w.d.clock.nowHostNs() ?? formatHostNs(process.hrtime.bigint());
    this.faults.set(reason, { reason, since_host_ns: since });
    clearTimeout(this.passing.get(reason)); this.passing.delete(reason);
    if (interval || unitIds?.length) this.passing.set(reason, setTimeout(() => this.over([reason]), this.t.voice.passing_fault_ms).unref());
    this.w.send({ type: 'lane_fault', lane: this.lane, reason, ...(unitIds?.length ? { unit_ids: unitIds } : {}), ...(interval ? { interval } : {}) });
    this.statusSoon();
  }
  /** These faults no longer hold. */
  over(reasons: readonly string[]): void {
    for (const reason of reasons) { clearTimeout(this.passing.get(reason)); this.passing.delete(reason); this.faults.delete(reason); }
    this.statusSoon();
  }
  /** At most `voice.status_rate_hz` status messages per second per lane; a change inside the interval goes out at its end. */
  statusSoon(): void {
    if (this.statusTimer) return;
    const wait = Math.max(0, 1000 / this.t.voice.status_rate_hz - (Date.now() - this.lastStatusMs));
    this.statusTimer = setTimeout(() => { this.statusTimer = undefined; this.lastStatusMs = Date.now(); this.w.send({ type: 'lane_status', ...this.status() }); }, wait);
    this.statusTimer.unref();
  }
  status(): LaneStatusPayload {
    const waiting = this.units.filter((u) => u.state !== 'done' && !handedOver(u));
    const oldest = waiting.reduce((m, u) => Math.min(m, u.admitted_ms), Infinity);
    let unrendered = 0;
    for (const p of this.parents.values()) {
      const rendered = p.counters?.rendered_through ?? 0;
      unrendered += Math.max(0, p.published - rendered) * 1000 / p.parent.format.sample_rate / p.speed;
    }
    return {
      lane: this.lane,
      backlog: { unsynthesized_ms: Number.isFinite(oldest) ? Date.now() - oldest : 0,
        unsynthesized_chars: waiting.reduce((n, u) => n + [...(u.target_text ?? u.source_text)].length, 0),
        unrendered_ms: Math.round(unrendered), delayed: this.units.some((u) => !u.parent && u.parts.length > 0) && !this.canOpenParent() },
      source_health: this.source.health, counts: { ...this.counts }, timing: { ...this.timing },
      faults: [...this.faults.values()].sort(newerFirst),
    };
  }
  canOpenParent(): boolean {
    const plan = this.current.plan;
    if (!plan || !this.spool || this.journalFenced || this.routeState !== 'ready' || !this.w.outputAllowed(this)) return false;
    const active = [...this.parents.values()].filter((p) => p.state === 'generating').length;
    let format: PCMFormat;
    try { format = parseOutputFormat(plan.synthesis.endpoint, plan.synthesis.output_format); } catch { return false; }
    return active < this.t.voice.contexts_per_lane && this.parents.size < this.t.voice.unplayed_parents_per_lane && this.spool.canOpen(format);
  }
  stopTimers(): void { clearTimeout(this.statusTimer); clearTimeout(this.journalRetry); this.statusTimer = undefined; this.journalRetry = undefined; }
}

export class VoiceWorker implements SourceSink {
  readonly d: WorkerDeps;
  readonly lanes: Record<VoiceLane, Lane>;
  /** per side, the session that carries it and each recognizer's last failure (at most one per provider), for a reconnecting main */
  private readonly sourceHealth: Record<VoiceLane, { carrier?: VoiceEventPayload; failed: Map<string, VoiceEventPayload> }> = {
    speak: { failed: new Map() }, listen: { failed: new Map() } };
  /** doubts and replays, newest last: main sends them to the window, and one that was away or restarted has missed them */
  private readonly markEvents: { lane: VoiceLane; event: MarkEvent }[] = [];
  /** the writing systems both sides have used, to tell a stray sound from a line */
  private readonly scripts = new HeardScripts();
  private readonly meter: UsageMeter;
  private readonly translator: TranslationClient;
  private source: SourcePathLike | null = null;
  /** each source's processed master view, as capture last named it: a lane's plan records the view its recognizer reads */
  private sourceViews: Partial<Record<SourceKind, string>> = {};
  private authority = false;
  private privacyStopped = false;
  private callEnded = false;
  private journalFailed = false;
  private glossary: GlossaryEntry[] = [];
  private context: SourceContext = { participants: [], meeting_terms: [] };
  private contextRevision = 0;
  private readonly owedUsage: UsageRecord[] = [];
  private usageRetry: NodeJS.Timeout | undefined;
  private readonly pendingCancels = new Map<string, { resolve: (r: CancelResult | null) => void; timer: NodeJS.Timeout }>();
  private readonly pins = new Map<string, { kind: SourceKind; to: number; resolve: (ok: boolean) => void; timer: NodeJS.Timeout | undefined; held: boolean }>();
  private readonly receiptsSeen = new Set<string>();
  constructor(d: WorkerDeps) {
    this.d = d;
    this.lanes = { speak: new Lane(this, 'speak'), listen: new Lane(this, 'listen') };
    this.meter = new UsageMeter(d.callId);
    this.translator = new TranslationClient({ callFn: d.translatorCall, key: () => d.keys.get('anthropic'), tunables: d.tunables, meter: this.meter, instance: d.workerInstance,
      onUsage: (records) => this.commitUsage(records) });
    d.journal.on('fatal', (reason) => this.journalFatal(reason));
    d.journal.on('lane_timeout', (lane) => { if (lane === 'speak' || lane === 'listen') this.fence(this.lanes[lane], 'journal_timeout'); });
  }

  send(message: WorkerToCapture): boolean { return this.d.capture.send(message); }
  outputAllowed(l: Lane): boolean { return this.authority && !this.callEnded && !this.privacyStopped && !this.journalFailed && l.translating; }
  private fence(l: Lane, reason: string): void {
    this.retrySoon(l);
    if (l.journalFenced) return;
    l.journalFenced = true;
    if (!l.faults.has(reason)) l.fault(reason);
  }
  /** Work the journal could not take is tried again by itself: without this a lane would wait for the next phrase to move it. */
  private retrySoon(l: Lane): void {
    if (l.journalRetry || this.journalFailed) return;
    l.journalRetry = setTimeout(() => {
      l.journalRetry = undefined;
      if (this.journalFailed) return;
      l.journalFenced = false;
      background(l, this.settleOwed(l));
      for (const m of l.owedReceipts.values()) background(l, this.receipt(m));
      if (l.held.size) void l.serial(() => this.admitHeld(l));
      this.pump(l);
    }, JOURNAL_RETRY_MS);
    l.journalRetry.unref();
  }

  /** A commit on a lane's own mailbox; success lifts that lane's journal fence, pressure sets it. */
  private async commit(l: Lane | null, records: JournalRecord[], mailbox: JournalLane = l?.lane ?? 'shared'): Promise<number[]> {
    try {
      const cursors = await this.d.journal.commit(mailbox, records);
      if (l && !this.journalFailed && (l.journalFenced || [...JOURNAL_PRESSURE].some((reason) => l.faults.has(reason)))) {
        l.journalFenced = false;
        for (const reason of JOURNAL_PRESSURE) l.faults.delete(reason);
        this.pump(l);
      }
      records.forEach((r, i) => {
        const event = sourceEventOf({ cursor: cursors[i]!, key: r.key, lane: r.lane, kind: r.kind, payload: r.payload });
        if (event) this.d.outbox.published(cursors[i]!, event);
      });
      return cursors;
    } catch (e) {
      const reason = reasonOf(e);
      if (l && JOURNAL_PRESSURE.has(reason)) this.fence(l, reason);
      throw e;
    }
  }
  /** Counting what a phrase cost never costs the phrase: a record the journal cannot take yet is written later. */
  private async commitUsage(records: UsageRecord[]): Promise<void> {
    if (!records.length) return;
    try { await this.commit(null, records.map((u) => ({ key: journalKeys.usage(u.usage_id), lane: 'shared' as const, kind: 'usage' as const, payload: u })), 'shared'); }
    catch (e) {
      this.d.log({ event: 'usage_not_written', reason: reasonOf(e), count: records.length });
      if (!JOURNAL_PRESSURE.has(reasonOf(e))) return;
      this.owedUsage.push(...records);
      if (this.owedUsage.length > OWED_USAGE_MAX) this.owedUsage.splice(0, this.owedUsage.length - OWED_USAGE_MAX);
      this.usageRetry ??= setTimeout(() => { this.usageRetry = undefined; void this.settleUsage(); }, JOURNAL_RETRY_MS).unref();
    }
  }
  private async settleUsage(): Promise<void> {
    for (let batches = Math.ceil(this.owedUsage.length / USAGE_BATCH); batches > 0; batches--) await this.commitUsage(this.owedUsage.splice(0, USAGE_BATCH));
  }
  /** One journaled disposition per unit; `frames` is the audio the disposition covers, `exposedInterval` the part shown for correction.
   *  The units are over at once and the lane goes on; a record the journal cannot take yet is owed and written by itself later. */
  private async dispose(l: Lane, units: Unit[], state: DispositionState, reason: string, frames?: SampleRange, exposedInterval?: SampleRange): Promise<void> {
    const d = this.endUnits(l, units, state, reason, frames, exposedInterval);
    if (!d) return;
    try { await this.writeDispositions(l, d.records); }
    catch (e) {
      this.forget(l, d.units);
      if (JOURNAL_PRESSURE.has(reasonOf(e))) { l.owed.push(d); this.retrySoon(l); } else l.fault(reasonOf(e));
      this.pump(l);
      return;
    }
    this.disposed(l, d);
  }
  /** The same for a parent capture has reported on: not journaled, the units are not over, so the receipt is not acknowledged and
   *  settles them when it is tried again. */
  private async disposeOrThrow(l: Lane, units: Unit[], state: DispositionState, reason: string, frames?: SampleRange): Promise<void> {
    const d = this.endUnits(l, units, state, reason, frames);
    if (!d) return;
    try { await this.writeDispositions(l, d.records); }
    catch (e) {
      d.units.forEach((u, i) => {
        u.abort = new AbortController();
        if (d.prior[i] === 'translating' && !u.parent) this.requeue(u);
        else if (d.prior[i] === 'translating') { u.state = 'translated'; u.complete = true; u.brokenOff = reason; }
        else u.state = d.prior[i]!;
      });
      throw e;
    }
    this.disposed(l, d);
  }
  private endUnits(l: Lane, units: Unit[], state: DispositionState, reason: string, frames?: SampleRange, exposedInterval?: SampleRange): Disposal | null {
    const open = units.filter((u) => u.state !== 'done');
    if (!open.length) return null;
    const prior = open.map((u) => u.state);
    for (const u of open) { u.state = 'done'; u.abort.abort(); }
    // decided before the write that follows, during which the next phrase may already go to capture
    const failed = REPLAYABLE.has(state) ? reason : open.find((u) => u.thenOriginal)?.thenOriginal;
    if (failed) this.returnOriginalAfter(l, open[0]!, failed);
    const records: JournalRecord[] = open.map((u) => ({ key: journalKeys.disposition(l.lane, u.unit_id, state), lane: l.lane, kind: 'disposition',
      payload: { unit_id: u.unit_id, admission_id: u.admission.admission_id, state, reason, ...(frames ? { frames } : {}),
        lane: l.lane, final_ids: u.final_keys } }));
    return { units: open, prior, records, state, reason, interval: exposedInterval ?? frames };
  }
  private async writeDispositions(l: Lane, records: JournalRecord[]): Promise<void> {
    try { await this.commit(l, records); return; }
    catch (e) { if (!TERMINAL_FALLBACK.has(reasonOf(e))) throw e; }
    try { await this.commit(l, records.map((r) => ({ ...r, lane: 'terminal' as const })), 'terminal'); return; }
    catch (e) { if (reasonOf(e) !== 'journal_identity_conflict') throw e; }
    // an earlier write that had no reply stored some of them in other words: those stand, the rest are written
    for (const r of records) {
      const stored = await this.d.journal.record(r.key, l.lane);
      if (!stored) { await this.commit(l, [r]); continue; }
      const event = sourceEventOf(stored);
      if (event) this.d.outbox.published(stored.cursor, event);
    }
  }
  /** What follows a disposition once it is durable. */
  private disposed(l: Lane, d: Disposal): void {
    const { units, state, reason } = d;
    if (state === 'said') l.counts.said += units.length;
    else if (state === 'cancelled_by_person') l.counts.cancelled_by_person += units.length;
    else if (state === 'uncertain' || state === 'partial') l.counts.uncertain += units.length;
    else l.counts.unsaid += units.length;
    if (REPLAYABLE.has(state)) this.expose(l, units.map((u) => ({ admission_id: u.admission.admission_id, unit_id: u.unit_id })));
    if (state === 'faulted' || state === 'uncertain' || state === 'partial') l.fault(reason, d.interval, units.map((u) => u.unit_id));
    this.forget(l, units);
    l.statusSoon();
    this.pump(l);
  }
  private forget(l: Lane, units: Unit[]): void {
    for (const u of units) { const i = l.units.indexOf(u); if (i >= 0) l.units.splice(i, 1); }
  }
  private async settleOwed(l: Lane): Promise<void> {
    if (l.settlingOwed) return;
    l.settlingOwed = true;
    try {
      for (let d = l.owed[0]; d; d = l.owed[0]) {
        try { await this.writeDispositions(l, d.records); }
        catch (e) {
          if (JOURNAL_PRESSURE.has(reasonOf(e))) { this.retrySoon(l); return; }
          l.fault(reasonOf(e));
          if (l.owed[0] === d) l.owed.shift();
          continue;
        }
        // a new hello meanwhile rebuilt the lane from the journal
        if (l.owed[0] !== d) return;
        l.owed.shift();
        this.disposed(l, d);
      }
    } finally { l.settlingOwed = false; }
  }
  /** A phrase no step can carry further: what the voice already has of it is finished and the rest is given up, so it is marked and
   *  the phrases after it are said. */
  private async giveUp(l: Lane, u: Unit, reason: string): Promise<void> {
    if (settled(u) || !this.authority || !l.units.includes(u)) return;
    if (!u.parent) { await this.dispose(l, [u], 'faulted', reason); return; }
    u.abort.abort();
    u.state = 'translated'; u.texts = []; u.given = u.parts.length; u.complete = true; u.brokenOff = reason;
    if (u.endsTurn) this.closeInput(u.parent);
    this.pump(l);
  }

  /** Another text for this unit: the journal may hold one under the names used so far, so this one gets new names. */
  private nameAnew(u: Unit): void { if (u.named) u.take++; u.named = false; u.writing = null; }
  /** Translated again from its source: what an earlier translation left is forgotten, and new texts get new ids. */
  private requeue(u: Unit): void {
    this.nameAnew(u);
    u.state = 'queued'; u.target_text = null; u.texts = []; u.parts = []; u.given = 0; u.complete = false; u.brokenOff = null; u.parent = null;
  }
  /** Listen could not say a phrase, or hears nothing to translate: capture finishes what it still has queued, then plays the
   *  original until the next translated phrase begins. Sent before any later audio, so that audio brings the translation back. */
  private returnOriginal(l: Lane, reason: string): void {
    if (l.lane !== 'listen' || !this.outputAllowed(l)) return;
    this.send({ type: 'cancel_lane', lane: l.lane, target_generation: l.current.target_generation, reason, cancelled_parents: [] });
  }
  /** The same for a phrase that was not said, in its turn: after every phrase before it that is not in capture's queue yet. */
  private returnOriginalAfter(l: Lane, unit: Unit, reason: string): void {
    const before = l.units.slice(0, Math.max(0, l.units.indexOf(unit))).findLast((u) => u.state !== 'done' && !(u.parent && this.atCapture(u.parent)));
    if (before) before.thenOriginal = reason; else this.returnOriginal(l, reason);
  }
  /** Records admissions a person may replay, newest last; the oldest fall out past the bound. */
  private expose(l: Lane, units: readonly { admission_id: string; unit_id: string }[]): void {
    for (const u of units) {
      const list = l.exposed.get(u.admission_id) ?? [];
      if (!list.includes(u.unit_id)) list.push(u.unit_id);
      l.exposed.delete(u.admission_id); l.exposed.set(u.admission_id, list);
    }
    while (l.exposed.size > this.d.tunables.capture.receipts_max) l.exposed.delete(l.exposed.keys().next().value!);
  }

  // ------------------------------------------------------------------------------------------------------------ capture: start

  async captureHello(hello: CaptureHello): Promise<CaptureHelloReply> {
    if (this.source) { this.source.shutdown(); this.source = null; }
    for (const l of Object.values(this.lanes)) await this.dropLane(l);
    this.authority = true;
    this.privacyStopped = hello.privacy_stopped;
    this.callEnded = this.callEnded || hello.call_ended;
    this.sourceViews = {};
    for (const kind of ['mic', 'remote'] as const) { const start = hello.sources[kind]; if (start) this.sourceViews[kind] = start.view.view_id; }
    await this.restoreContext();
    const restored: Record<VoiceLane, LaneRestore> = { speak: await this.restoreLane(this.lanes.speak, hello), listen: await this.restoreLane(this.lanes.listen, hello) };
    for (const r of hello.receipts) await this.receipt({ request_id: '', receipt: r }).catch((e) => this.d.log({ event: 'receipt_failed', reason: reasonOf(e) }));
    const live = new Set(hello.inventory.parents.flatMap((p) => p.pages.map((pg) => pg.file)));
    for (const l of Object.values(this.lanes)) await l.spool!.cleanupOrphans(live);
    if (!hello.privacy_stopped) void this.startSource(hello).catch((e) => this.d.log({ event: 'source_start_failed', reason: reasonOf(e) }));
    setImmediate(() => { for (const l of Object.values(this.lanes)) for (const run of l.recovered.splice(0)) background(l, this.recoverParent(l, run)); });
    return { worker_instance: this.d.workerInstance, journal_ready: true, targets: this.d.targetOptions(), restored };
  }
  /** A repeated hello rebuilds the lanes from the journal: what is in memory now is stopped first, without journaling. */
  private async dropLane(l: Lane): Promise<void> {
    this.haltLane(l);
    l.units.length = 0; l.parents.clear(); l.held.clear(); l.untimed.clear(); l.admissionIds.clear(); l.exposed.clear();
    l.pastCut = null; l.owed.length = 0; l.owedReceipts.clear(); l.replayIds.clear(); clearTimeout(l.journalRetry); l.journalRetry = undefined;
    await l.spool?.close();
    l.spool = null;
  }
  private async restoreContext(): Promise<void> {
    let after = 0;
    for (;;) {
      const page = await this.d.journal.replay(after, REPLAY_PAGE, ['context']);
      if (!page.length) break;
      after = page.at(-1)!.cursor;
      const last = page.at(-1)!;
      this.contextRevision = Number(last.key.slice('context:'.length));
      const p = last.payload as { glossary: GlossaryEntry[]; context: SourceContext };
      this.glossary = p.glossary; this.context = p.context;
    }
  }
  private async startSource(hello: CaptureHello): Promise<void> {
    await this.d.keys.resolve(['elevenlabs', 'soniox', 'deepgram']);
    if (!this.authority || this.privacyStopped) return;
    await this.pinRecoverySpans(hello);
    if (!this.authority || this.privacyStopped) { this.releaseAllPins(); return; }
    const source = this.d.createSourcePath(this);
    this.source = source;
    await source.start({ sources: hello.sources, views: hello.views, privacy_stopped: false, call_ended: false });
    if (this.callEnded && this.source === source) await this.drainAndFinish({});
  }

  /** The lane as the journal and capture's persisted desired state describe it: the committed plan when the generations agree;
   *  capture re-prepares a translating lane after a restart, so nothing is activated here without consent. */
  private async restoreLane(l: Lane, hello: CaptureHello): Promise<LaneRestore> {
    const desired: LaneDesired = hello.lanes[l.lane];
    const snap = await this.d.journal.readSnapshot(snapshotKeys.lane(l.lane), l.lane);
    const saved = snap?.payload as { voice_plan: VoicePlan | null; mode: Window['mode']; target_generation: number; cut: SourceCut | null } | undefined;
    l.windows = [{ from: null, mode: 'own', target_generation: desired.target_generation, plan: null }];
    if (saved && desired.mode === 'translate' && saved.mode === 'translate' && saved.target_generation === desired.target_generation &&
        saved.voice_plan && saved.voice_plan.voice_plan_id === desired.voice_plan_id && this.d.consent()) {
      l.windows.push({ from: desired.cut ?? saved.cut, mode: 'translate', target_generation: desired.target_generation, plan: saved.voice_plan });
    } else if (desired.mode === 'off') l.windows[0]!.mode = 'off';
    l.spool = await LaneSpool.open({ root: path.join(this.d.liveDir, 'voice-pcm', l.lane), callId: this.d.callId, lane: l.lane, journal: this.d.journal,
      tunables: this.d.tunables, onFault: (reason) => l.fault(reason),
      onDurable: (acks) => { for (const a of acks) this.send({ type: 'pcm_checkpoint_ack', parent_key: a.parent_key, durable_through: a.durable_through }); },
      onJournalError: (reason) => { if (JOURNAL_PRESSURE.has(reason)) this.fence(l, reason); },
      onSpace: () => this.pump(l) });
    await l.spool.restore();
    const inventory = hello.inventory.parents.filter((p) => (JSON.parse(p.parent_key) as unknown[])[1] === l.lane);
    l.spool.reconcile(inventory);
    const { quarantined, retry, ordinal, admitted } = await this.reconcileUnits(l, inventory);
    if (l.translating) await this.restoreHeld(l, admitted);
    return { target_generation: desired.target_generation, next_unit_ordinal: ordinal, quarantined_parents: quarantined, retry_eligible: retry };
  }

  /** Rebuilds the lane's unfinished units from the journal. Units never leased go back to the queue (nothing of them was heard);
   *  leased parents follow capture's inventory: absent ones are quarantined as uncertain, never synthesized again; ones capture still
   *  holds whose generation was cut short are asked for their cancel status, and only a proven zero-output parent is retried. */
  private async reconcileUnits(l: Lane, inventory: ParentInventory[]): Promise<{ quarantined: ParentKey[]; retry: ParentKey[]; ordinal: number; admitted: FinalKey[] }> {
    const admissions = new Map<string, Admission>(), ranges = new Map<string, JournaledRange>(), leases = new Map<ParentKey, Parent>();
    const done = new Set<string>();
    /** ranges appended to a leased parent after its lease, in journal order */
    const appended: { parent_key: ParentKey; range_id: string }[] = [];
    /** dispositions a person may still replay, in journal order */
    const replayable: { admission_id: string; unit_id: string }[] = [];
    let after = 0, ordinal = 0;
    for (;;) {
      const page = await this.d.journal.replay(after, REPLAY_PAGE, [...DISPOSITION_KINDS], l.lane);
      if (!page.length) break;
      after = page.at(-1)!.cursor;
      for (const e of page) {
        if (e.lane !== l.lane && !(e.lane === 'terminal' && e.kind === 'disposition' && (e.payload as { lane?: VoiceLane }).lane === l.lane)) continue;
        if (e.kind === 'admission') { admissions.set((e.payload as Admission).admission_id, e.payload as Admission); l.admissionIds.add((e.payload as Admission).admission_id); ordinal++; }
        else if (e.kind === 'target_range') { const r = e.payload as JournaledRange; ranges.set(r.range_id, r); }
        else if (e.kind === 'output_lease' && e.key.startsWith('append:')) appended.push(e.payload as { parent_key: ParentKey; range_id: string });
        else if (e.kind === 'output_lease') leases.set(e.key.slice('lease:'.length), e.payload as Parent);
        else if (e.kind === 'disposition') {
          const d = e.payload as { unit_id: string; admission_id: string; state: DispositionState };
          done.add(d.unit_id);
          if (REPLAYABLE.has(d.state)) replayable.push(d);
        }
      }
    }
    for (const a of appended) {
      const parent = leases.get(a.parent_key);
      if (parent && !parent.ordered_range_ids.includes(a.range_id)) parent.ordered_range_ids.push(a.range_id);
    }
    this.expose(l, replayable.filter((d) => admissions.has(d.admission_id)));
    const held = new Map(inventory.map((p) => [p.parent_key, p]));
    const quarantined: ParentKey[] = [], retry: ParentKey[] = [];
    /** the latest lease of each unit: an earlier lease whose units were all leased again (a retry) is superseded */
    const latest = new Map<string, ParentKey>();
    const unitsOf = (parent: Parent): string[] => [...new Set(parent.ordered_range_ids.map(unitOfRange))];
    for (const [key, parent] of leases) for (const id of unitsOf(parent)) latest.set(id, key);
    l.admitted = ordinal;
    for (const [key, parent] of leases) {
      const units = unitsOf(parent).filter((id) => !done.has(id) && latest.get(id) === key);
      if (!units.length) { l.spool!.abandon(key); continue; }
      const entry = l.spool!.get(key);
      const stubs = units.map((id) => this.stubUnit(l, id, admissions, ranges));
      if (!held.has(key)) {
        quarantined.push(key);
        const from = entry?.released_through ?? 0, to = entry?.written_through ?? 0;
        await this.dispose(l, stubs, 'uncertain', 'capture_has_no_parent', { first: from, end_exclusive: Math.max(from, to) });
        l.spool!.abandon(key);
        continue;
      }
      const item = held.get(key)!, final = entry?.final_frame_count ?? null, open = item.state === 'queued' || item.state === 'rendering';
      // generated to its end, but the last of it never reached capture: capture would wait for it for ever, so it was cut short too
      const whole = final !== null && (!open || item.counters.written_through >= final);
      const run: ParentRun = { key, parent, units: stubs, plan: null, context: null, http: null, inputClosed: true,
        state: whole ? 'complete' : 'failed', published: entry?.written_through ?? 0,
        queued: [], writing: null, counters: item.counters, settled: false, speed: this.d.settings.speed, blocks: [], end: null, lastText: '', socketKey: null };
      for (const u of stubs) { u.parent = run; u.given = u.parts.length; if (u.state === 'queued') u.state = 'translated'; }
      l.parents.set(key, run);
      if (open || !whole) l.recovered.push(run);
      if (run.state === 'failed') {
        if (item.counters.device_accepted_through === 0 && item.state === 'queued') retry.push(key);
        // a retry of it is heard before everything said later
        l.units.push(...stubs);
      }
    }
    for (const a of admissions.values()) for (const id of a.unit_ids) {
      if (done.has(id) || latest.has(id)) continue;
      const u = this.stubUnit(l, id, admissions, ranges);
      if (u.admission.target_generation !== l.current.target_generation || !l.translating) { await this.dispose(l, [u], 'unsaid', 'stale_generation'); continue; }
      if (u.state === 'queued') this.requeue(u);
      if (!u.source_text) { await this.dispose(l, [u], 'uncertain', 'decode_error'); continue; }
      l.units.push(u);
    }
    this.pump(l);
    return { quarantined, retry, ordinal, admitted: [...admissions.values()].flatMap((a) => a.source_final_ids) };
  }
  /** Finals the journal holds that were never admitted: the old worker went away while they waited for their words or their turn.
   *  Their audio is not admitted a second time by the recovery, so without this they would be missing with nothing said about it.
   *  Finals are admitted in order, so only those after the last admitted one, and after the current target was chosen, can be here. */
  private async restoreHeld(l: Lane, admitted: readonly FinalKey[]): Promise<void> {
    const cut = await this.d.journal.record(journalKeys.cut(l.lane, l.current.target_generation), l.lane);
    const last = admitted.length ? await this.d.journal.record(journalKeys.final(admitted.at(-1)!), l.lane) : null;
    const known = new Set(admitted), corrected = new Map<FinalKey, { interval: SampleRange; reason: string }>();
    const found = new Map<FinalKey, HeldFinal>();
    let after = Math.max(cut?.cursor ?? 0, last?.cursor ?? 0);
    for (;;) {
      const page = await this.d.journal.replay(after, REPLAY_PAGE, ['source_final', 'metadata', 'gap'], l.lane);
      if (!page.length) break;
      after = page.at(-1)!.cursor;
      for (const e of page) {
        if (e.lane !== l.lane) continue;
        if (e.kind === 'gap') { const g = e.payload as { interval: SampleRange; reason: string; final_ids?: FinalKey[] }; for (const id of g.final_ids ?? []) corrected.set(id, g); }
        else if (e.kind === 'source_final') { const final = e.payload as SourceFinal; found.set(finalKey(final.id), { final, cursor: e.cursor, excluded: null, words: null }); }
        else {
          const m = e.payload as MetadataRevision, h = found.get(m.final);
          if (h && m.language) h.final = { ...h.final, language: { state: 'known', ...m.language } };
          if (h && m.words?.length) h.words = m.words;
        }
      }
    }
    for (const [key, h] of found) {
      if (known.has(key) || !h.final.immutable_text.trim()) continue;
      const correction = corrected.get(key), end = h.words?.at(-1)?.end_frame ?? (h.final.timing.state === 'known' ? h.final.timing.range.end_exclusive : null);
      if (correction?.reason === 'handoff_timing_unknown') h.withheld = true;
      else if (correction) {
        // a second transcript of an interval another session already committed: only its words past that interval are new
        if (correction.reason !== 'handoff_overlap' || end === null || end <= correction.interval.end_exclusive) continue;
        h.excluded = correction.interval;
      }
      // the recognizer session that owed these words ended with the old worker
      if (h.withheld || !h.words && h.final.timing.state === 'pending') this.withoutTiming(h);
      l.held.set(key, h);
    }
    while (l.held.size > this.d.tunables.source.pending_finals) { l.held.delete(l.held.keys().next().value!); l.fault('pending_bound_reached'); }
    if (l.held.size) { this.d.log({ event: 'finals_restored', lane: l.lane, count: l.held.size }); background(l, l.serial(() => this.admitHeld(l))); }
  }
  private stubUnit(l: Lane, unitId: string, admissions: Map<string, Admission>, ranges: Map<string, JournaledRange>): Unit {
    const admission = [...admissions.values()].find((a) => a.unit_ids.includes(unitId)) ?? { admission_id: unitId, lane: l.lane, target_generation: l.current.target_generation,
      source_final_ids: [], selected_revision: 0, route: { kind: 'translate', translator_model: null }, state: 'admitted', unit_ids: [unitId],
      unit_texts: [''], source_language: null } satisfies Admission;
    const { parts, take, complete } = partsOf(unitId, (id) => ranges.get(id));
    const source = admission.unit_texts[admission.unit_ids.indexOf(unitId)] ?? '';
    const u = this.newUnit({ unit_id: unitId, admission, source_text: source, language: admission.source_language, final_keys: admission.source_final_ids,
      endsTurn: true, window: l.current, take, parts, complete });
    if (complete) { u.state = 'translated'; u.target_text = parts.map((p) => p.target_text).join(''); u.source_text ||= u.target_text; }
    else if (admission.route.kind === 'revoice_same_language' && source) { u.parts = []; sayWhole(u, source); }
    return u;
  }
  private newUnit(o: Pick<Unit, 'unit_id' | 'admission' | 'source_text' | 'language' | 'final_keys' | 'endsTurn' | 'window'> & Partial<Unit>): Unit {
    return { state: 'queued', target_text: null, texts: [], parts: [], given: 0, complete: false, brokenOff: null, thenOriginal: null, take: 0, named: !!o.parts?.length, writing: null,
      parent: null, abort: new AbortController(), admitted_ms: Date.now(), timing: this.emptyTiming(), replay: false, spoken_ms: null, ...o };
  }
  private emptyTiming(): UnitTiming {
    return { source_end_ns: null, final_ns: null, admitted_ns: null, translated_ns: null, first_pcm_ns: null, first_block_ns: null, first_render_ns: null, last_render_ns: null };
  }
  /** A parent capture still holds from the old worker. A complete one is told its end again: the old worker may have gone before
   *  capture read it, and a parent without its end holds the lane for the rest of the call. One cut short is retried only on proven
   *  zero output. */
  private async recoverParent(l: Lane, run: ParentRun): Promise<void> {
    if (run.state === 'complete') {
      const final = l.spool?.get(run.key)?.final_frame_count;
      if (typeof final === 'number') this.send({ type: 'parent_end', parent_key: run.key, final_frame_count: final, generation: 'complete' });
      return;
    }
    const result = await this.cancelStatus(run.key, 'worker_restarted');
    if (result && this.retryAllowed(result) && run.parent.attempt < this.d.tunables.voice.retry_attempts && this.outputAllowed(l)) {
      await this.retryParent(l, run);
      return;
    }
    const frames = await l.spool!.endParent(run.key).catch(() => run.published);
    this.send({ type: 'parent_end', parent_key: run.key, final_frame_count: frames, generation: 'failed', reason: 'worker_restarted' });
    run.state = 'failed';
    await this.dispose(l, run.units, result?.status === 'partial' ? 'partial' : 'uncertain', 'worker_restarted', { first: 0, end_exclusive: frames });
    l.parents.delete(run.key);
    this.pump(l);
  }

  // --------------------------------------------------------------------------------------------------------- capture: controls

  async lanePrepare(m: { control_id: string; lane: VoiceLane; target: string; target_generation: number; voice_plan: VoicePlan | null }): Promise<{ prepared: true; route: VoicePlan; pending?: true }> {
    const l = this.lanes[m.lane];
    const source_view_id = this.sourceViews[SOURCE_OF_LANE[m.lane]];
    if (!source_view_id) throw new InterfaceError('source_not_acknowledged', SOURCE_OF_LANE[m.lane]);
    const resolved = this.d.resolvePlan({ lane: m.lane, target: m.target, target_generation: m.target_generation, config: this.d.config,
      tunables: this.d.tunables, persisted: m.voice_plan, source_view_id });
    if (!resolved.ok) throw new InterfaceError(resolved.reason, resolved.detail);
    if (resolved.plan.translation_mode === 'translate' && !this.d.consent()) throw new InterfaceError('api_route_not_selected');
    for (const [id, p] of l.prepared) {
      l.prepared.delete(id);
      if (p.pending) this.send({ type: 'lane_prepare_failed', control_id: id, lane: m.lane, reason: 'prepare_superseded' });
    }
    const entry = { target: m.target, target_generation: m.target_generation, plan: resolved.plan, expiresMs: Date.now() + this.d.tunables.capture.control_timeout_ms, pending: false };
    l.prepared.set(m.control_id, entry);
    const vendors = ['anthropic', 'elevenlabs'] as const;
    if (vendors.every((v) => this.d.keys.get(v))) return { prepared: true, route: resolved.plan };
    entry.pending = true;
    background(l, this.d.keys.resolve(vendors).then(() => {
      if (l.prepared.get(m.control_id) !== entry) return;
      entry.pending = false;
      const missing = vendors.find((v) => !this.d.keys.get(v));
      if (missing) { l.prepared.delete(m.control_id); this.send({ type: 'lane_prepare_failed', control_id: m.control_id, lane: m.lane, reason: this.d.keys.reason(missing) ?? 'key_missing', detail: missing }); }
      else this.send({ type: 'lane_ready', control_id: m.control_id, lane: m.lane, target_generation: m.target_generation, first_unit_ready: false });
    }));
    return { prepared: true, route: resolved.plan, pending: true };
  }

  async laneCommit(m: { control_id: string; cut: SourceCut }): Promise<{ committed: true }> {
    const l = this.lanes[m.cut.lane];
    const done = l.commits.get(m.control_id);
    if (done) return done;
    const p = l.prepared.get(m.control_id);
    if (!p) throw new InterfaceError('control_expired');
    if (p.expiresMs < Date.now()) { l.prepared.delete(m.control_id); throw new InterfaceError('control_expired'); }
    if (m.cut.target_generation !== p.target_generation) throw new InterfaceError('stale_generation');
    if (p.plan.translation_mode === 'translate' && !this.d.consent()) throw new InterfaceError('api_route_not_selected');
    await this.commit(l, [{ key: journalKeys.cut(l.lane, m.cut.target_generation), lane: l.lane, kind: 'cut', payload: m.cut }]);
    await this.saveLane(l, { voice_plan: p.plan, mode: 'translate', target_generation: p.target_generation, cut: m.cut });
    l.prepared.delete(m.control_id);
    const same = l.current.mode === 'translate' && l.current.target_generation === p.target_generation;
    if (!same) l.windows.push({ from: m.cut, mode: 'translate', target_generation: p.target_generation, plan: p.plan });
    l.stopped = false;
    this.trimWindows(l);
    const result = { committed: true as const };
    l.commits.set(m.control_id, result);
    if (l.commits.size > this.d.tunables.capture.control_reply_cache) l.commits.delete(l.commits.keys().next().value!);
    void l.serial(() => this.admitHeld(l));
    l.statusSoon();
    return result;
  }
  private async saveLane(l: Lane, state: { voice_plan: VoicePlan | null; mode: Window['mode']; target_generation: number; cut: SourceCut | null }): Promise<void> {
    const key = snapshotKeys.lane(l.lane);
    const old = await this.d.journal.readSnapshot(key, l.lane);
    await this.d.journal.snapshot(key, l.lane, old?.revision ?? 0, { ...state, next_unit_ordinal: l.admitted });
  }
  /** Windows older than the newest units still waiting and the held finals are no longer needed: a bound, never a silent drop of a
   *  window something may still use. */
  private trimWindows(l: Lane): void {
    while (l.windows.length > 2 && !l.held.size && !l.units.some((u) => u.window === l.windows[0])) l.windows.shift();
  }

  async laneAbort(m: { control_id: string; lane: VoiceLane }): Promise<Record<string, never>> {
    this.lanes[m.lane].prepared.delete(m.control_id);
    return {};
  }

  /** Own or Off: output permission is revoked before anything else, so no translated audio follows; units nothing of which was
   *  published are cancelled by the person now, parents with published audio settle by capture's terminal receipt. */
  async laneStop(m: { control_id: string; lane: VoiceLane; mode: 'own' | 'off' }): Promise<{ cancelled_parents: ParentKey[] }> {
    const l = this.lanes[m.lane];
    l.windows.push({ from: null, mode: m.mode, target_generation: l.current.target_generation, plan: null });
    l.stopped = true;
    const cancelled = await this.revokeLane(l, 'cancelled_by_person', 'lane_stopped');
    void l.serial(() => this.admitHeld(l));
    await this.saveLane(l, { voice_plan: null, mode: m.mode, target_generation: l.current.target_generation, cut: null }).catch((e) => l.fault(reasonOf(e)));
    this.trimWindows(l);
    l.statusSoon();
    return { cancelled_parents: cancelled };
  }
  /** Cancels every translation and context of the lane and returns the parents it fenced. A parent with published audio ends its
   *  generation and waits for capture's terminal receipt to settle; units nothing of which reached capture take `state` now. */
  private async revokeLane(l: Lane, state: DispositionState, reason: string): Promise<ParentKey[]> {
    l.revoked = { count: l.revoked.count + 1, state, reason };
    l.ahead.stop();
    const keys: ParentKey[] = [];
    for (const p of [...l.parents.values()]) {
      p.blocks.length = 0;
      // a complete parent capture was never given has nothing to settle it: it ends here like one still generating
      if (p.state !== 'generating' && !(p.state === 'complete' && p.published === 0)) continue;
      p.context?.cancel(); p.http?.abort(); p.inputClosed = true; keys.push(p.key);
      if (p.published > 0) for (const u of p.units) if (!handedOver(u)) { u.abort.abort(); u.state = 'translated'; u.texts = []; u.given = u.parts.length; u.complete = true; u.brokenOff = reason; }
      if (p.published > 0) { p.state = 'complete'; await l.spool?.endParent(p.key).catch(() => undefined); continue; }
      p.state = 'failed'; l.parents.delete(p.key); l.spool?.abandon(p.key);
    }
    this.closeSockets(l);
    await this.dispose(l, l.units.filter((u) => !u.parent || u.parent.published === 0), state, reason).catch((e) => l.fault(reasonOf(e)));
    return keys;
  }
  /** Stops everything in flight without journaling (capture authority is gone; the restore after its hello settles the units). */
  private haltLane(l: Lane): void {
    l.ahead.stop();
    for (const u of l.units) u.abort.abort();
    for (const p of l.parents.values()) {
      p.blocks.length = 0;
      if (p.state !== 'generating') continue;
      // failed here and now: a write that ends later must not take the closed spool for a synthesis failure and say it again
      p.state = 'failed'; p.inputClosed = true;
      p.context?.cancel(); p.http?.abort();
    }
    this.closeSockets(l);
  }

  async commandInterval(_m: { interval: CommandInterval }): Promise<Record<string, never>> { return {}; }

  deviceRoute(m: { lane: VoiceLane; output_epoch: number; state: 'ready' | 'lost' | 'migrating' }): Record<string, never> {
    const l = this.lanes[m.lane];
    if (m.output_epoch < l.outputEpoch) throw new InterfaceError('stale_generation');
    const wasMigrating = l.routeState === 'migrating';
    l.outputEpoch = m.output_epoch; l.routeState = m.state;
    if (m.state === 'migrating' && !wasMigrating) for (const key of l.parents.keys()) l.spool?.pin(key);
    if (m.state !== 'migrating' && wasMigrating) for (const key of l.parents.keys()) l.spool?.unpin(key);
    if (m.state === 'lost') l.fault('device_lost');
    this.pump(l);
    return {};
  }

  /** A fault that names a parent means capture refused one of its blocks: the parent cannot be heard as a whole, so it ends as a
   *  failed synthesis does; with no frame accepted, nothing of it was heard and it may be synthesized again. */
  captureFault(m: { scope: 'speak' | 'listen' | 'source_mic' | 'source_remote' | 'capture'; reason: string; parent_key?: ParentKey; accepted_frames?: number }): void {
    const lanes = m.scope === 'speak' || m.scope === 'source_mic' ? [this.lanes.speak] : m.scope === 'listen' || m.scope === 'source_remote' ? [this.lanes.listen] : Object.values(this.lanes);
    for (const l of lanes) {
      l.fault(m.reason);
      const run = m.parent_key === undefined ? undefined : l.parents.get(m.parent_key);
      if (run && !run.settled) background(l, this.parentFailed(l, run, m.reason, m.accepted_frames === 0));
    }
  }

  /** Configuration values read as invalid (here or by local speech): both lanes show it; the defaults apply. */
  configInvalid(keys: readonly string[]): void {
    this.d.log({ event: 'config_issues', keys: [...keys] });
    for (const l of Object.values(this.lanes)) l.fault('config_value_invalid');
  }

  viewsChanged(views: SourceRef[]): Record<string, never> {
    for (const v of views) if (v.parent_view_id === null) this.sourceViews[v.source_kind] = v.view_id;
    this.source?.viewsChanged(views);
    return {};
  }
  heartbeat(maps: { mic?: RawMap | null; remote?: RawMap | null }): void { this.source?.rawMaps(maps); }

  // ------------------------------------------------------------------------------------------------- capture: playback evidence

  progress(m: { receipt: PlaybackReceipt }): void {
    const r = m.receipt;
    if (r.call_id !== this.d.callId) return;
    const l = this.lanes[r.lane], run = l.parents.get(r.parent_key);
    if (!run) return;
    const before = run.counters?.rendered_through ?? 0;
    run.counters = run.counters ? {
      written_through: Math.max(run.counters.written_through, r.counters.written_through), durable_through: Math.max(run.counters.durable_through, r.counters.durable_through),
      queued_through: Math.max(run.counters.queued_through, r.counters.queued_through),
      device_accepted_through: Math.max(run.counters.device_accepted_through, r.counters.device_accepted_through),
      rendered_through: Math.max(run.counters.rendered_through, r.counters.rendered_through),
    } : { ...r.counters };
    l.spool?.release(r.parent_key, run.counters.rendered_through);
    if (before === 0 && run.counters.rendered_through > 0) this.firstRender(l, run, r.host_ns);
    l.statusSoon();
  }
  private firstRender(l: Lane, run: ParentRun, hostNs: HostNs): void {
    for (const u of run.units) {
      for (const k of u.final_keys) { l.audibleFinals.add(k); if (l.audibleFinals.size > this.d.tunables.source.pending_finals) l.audibleFinals.delete(l.audibleFinals.values().next().value!); }
      u.timing.first_render_ns ??= hostNs;
    }
    const first = run.units[0];
    if (first) l.timing.first_render_ms = Date.now() - first.admitted_ms;
  }

  /** A terminal receipt. Capture sends one again only on a new connection, so one the journal could not take is tried again here:
   *  otherwise its parent would count as unplayed for the rest of the call. */
  async receipt(m: { request_id: string; receipt: PlaybackReceipt }): Promise<void> {
    const l = this.lanes[m.receipt.lane], id = m.receipt.receipt_id;
    try { await this.settleReceipt(m); l.owedReceipts.delete(id); }
    catch (e) {
      if (!JOURNAL_PRESSURE.has(reasonOf(e))) throw e;
      l.owedReceipts.set(id, m);
      this.retrySoon(l);
    }
  }
  /** Journaled with the parent's disposition before it is acknowledged; a repeat is only acknowledged once its parent is settled. */
  private async settleReceipt(m: { request_id: string; receipt: PlaybackReceipt }): Promise<void> {
    const r = m.receipt;
    if (r.call_id !== this.d.callId) { this.send({ type: 'receipt_ack', receipt_id: r.receipt_id }); return; }
    const l = this.lanes[r.lane];
    const pending = l.parents.get(r.parent_key);
    const unsettled = pending !== undefined && pending.state === 'complete' && !pending.settled;
    if (!unsettled && (this.receiptsSeen.has(r.receipt_id) || await this.d.journal.record(journalKeys.progress(r.receipt_id), l.lane))) {
      this.send({ type: 'receipt_ack', receipt_id: r.receipt_id }); return;
    }
    this.progress({ receipt: r });
    const run = l.parents.get(r.parent_key);
    await this.commit(l, [{ key: journalKeys.progress(r.receipt_id), lane: l.lane, kind: 'progress', payload: r }]).catch(async (e) => {
      if (!TERMINAL_FALLBACK.has(reasonOf(e))) throw e;
      await this.commit(l, [{ key: journalKeys.progress(r.receipt_id), lane: 'terminal', kind: 'progress', payload: r }], 'terminal');
    });
    this.receiptsSeen.add(r.receipt_id);
    if (this.receiptsSeen.size > this.d.tunables.capture.receipts_max) this.receiptsSeen.delete(this.receiptsSeen.values().next().value!);
    if (run && run.state === 'generating' && r.fence.complete) {
      run.context?.cancel(); run.http?.abort(); run.inputClosed = true; run.state = 'complete';
      await l.spool?.endParent(run.key).catch(() => undefined);
    }
    if (run && run.state === 'complete' && !run.settled) await this.settleParent(l, run, r);
    if (r.discarded) l.spool?.discard(r.parent_key, r.discarded);
    if (r.fence.complete) l.spool?.abandon(r.parent_key);
    else l.spool?.release(r.parent_key, r.counters.rendered_through);
    this.send({ type: 'receipt_ack', receipt_id: r.receipt_id });
  }
  /** The disposition a complete parent earns from capture's terminal evidence. */
  private async settleParent(l: Lane, run: ParentRun, r: PlaybackReceipt): Promise<void> {
    const final = l.spool?.get(run.key)?.final_frame_count ?? run.published;
    const rendered = r.counters.rendered_through;
    run.settled = true;
    for (const u of run.units) u.timing.last_render_ns ??= r.host_ns;
    try {
      if (rendered >= final && r.fence.kind === 'none' && !r.uncertain) {
        for (const u of run.units.filter((v) => v.brokenOff)) await this.disposeOrThrow(l, [u], 'partial', u.brokenOff!, { first: 0, end_exclusive: rendered });
        await this.disposeOrThrow(l, run.units, 'said', 'rendered');
      }
      else if (r.uncertain) await this.disposeOrThrow(l, run.units, 'uncertain', r.failure ?? r.fence.kind, r.uncertain);
      else if (r.fence.kind === 'cancel' && !r.failure) await this.disposeOrThrow(l, run.units, rendered > 0 ? 'partial' : 'cancelled_by_person', 'lane_stopped', { first: 0, end_exclusive: rendered });
      else if (rendered > 0) await this.disposeOrThrow(l, run.units, 'partial', r.failure ?? r.fence.kind, { first: 0, end_exclusive: rendered });
      else await this.disposeOrThrow(l, run.units, 'unsaid', r.failure ?? r.fence.kind);
    } catch (e) { run.settled = false; throw e; }
    this.unitTimings(l, run);
    l.parents.delete(run.key);
    if (SOURCE_SILENT.has(l.source.health) && !l.units.length) this.returnOriginal(l, 'recognizer_down');
    this.pump(l);
  }
  private unitTimings(l: Lane, run: ParentRun): void {
    for (const u of run.units) this.d.main.voiceEvent(l.lane, { type: 'unit_timing', unit_id: u.unit_id, admission_id: u.admission.admission_id, ...u.timing });
  }

  cancelStatusReply(m: { request_id: string; result: CancelResult }): void {
    const p = this.pendingCancels.get(m.request_id);
    if (!p) return;
    clearTimeout(p.timer); this.pendingCancels.delete(m.request_id);
    p.resolve(m.result);
  }
  /** capture's atomic fence-and-status of one parent; null when no reply comes within the authority bound (status unknown). */
  private cancelStatus(key: ParentKey, reason: string): Promise<CancelResult | null> {
    const request_id = randomUUID();
    return new Promise((resolve) => {
      if (!this.send({ type: 'cancel_status', request_id, parent_key: key, reason })) { resolve(null); return; }
      const timer = setTimeout(() => { this.pendingCancels.delete(request_id); resolve(null); }, this.d.tunables.worker.capture_authority_timeout_ms);
      this.pendingCancels.set(request_id, { resolve, timer });
    });
  }
  private retryAllowed(r: CancelResult): boolean { return r.status === 'zero_output' && r.irrevocable_frames === 0 && r.effect_state_revoked; }

  // --------------------------------------------------------------------------------------------------------- source sink

  async final(lane: VoiceLane, final: SourceFinal, cursor: number, excluded: SampleRange | null): Promise<void> {
    if (this.callEnded || this.privacyStopped) return;
    const l = this.lanes[lane];
    if (final.timing.state === 'known') this.releasePinsThrough(l.kind, final.timing.range.end_exclusive);
    if (!final.immutable_text.trim()) return;
    const key = finalKey(final.id);
    if (l.held.size >= this.d.tunables.source.pending_finals) {
      // past the bound the oldest final is not dropped: it is translated whole, as when its timing never comes, and the bound is shown
      l.fault('pending_bound_reached');
      this.withoutTiming(l.held.values().next().value!);
    }
    l.ahead.final(final.immutable_text);
    l.held.set(key, { final, cursor, excluded, words: null });
    await l.serial(() => this.admitHeld(l));
  }
  /** A final whose place never became known, over audio another session may already have transcribed: said, it could repeat words the
   *  listener heard, so its line is marked and a person may have it played. */
  async withheld(lane: VoiceLane, final: SourceFinal, cursor: number): Promise<void> {
    if (this.callEnded || this.privacyStopped || !final.immutable_text.trim()) return;
    const l = this.lanes[lane], h: HeldFinal = { final, cursor, excluded: null, words: null, withheld: true };
    this.withoutTiming(h);
    l.held.set(finalKey(final.id), h);
    await l.serial(() => this.admitHeld(l));
  }
  /** Words and language of a final: a held one may now be admitted, an admitted one takes its times, and its language when it is
   *  the target's own. */
  async metadata(lane: VoiceLane, revision: MetadataRevision, final: SourceFinal, _cursor: number): Promise<void> {
    const l = this.lanes[lane], h = l.held.get(revision.final);
    const end = revision.words?.length ? Math.max(...revision.words.map((w) => w.end_frame)) : null;
    if (end !== null) this.releasePinsThrough(l.kind, end);
    if (!h) { this.enrich(l, revision, final, end); return; }
    if (revision.language) h.final = { ...h.final, language: { state: 'known', ...revision.language } };
    if (!revision.words?.length) return;
    h.words = revision.words;
    await l.serial(() => this.admitHeld(l));
  }
  timingUnknown(lane: VoiceLane, key: FinalKey): void {
    const l = this.lanes[lane], h = l.held.get(key);
    l.untimed.delete(key);
    if (!h) return;
    this.withoutTiming(h);
    void l.serial(() => this.admitHeld(l));
  }
  private withoutTiming(h: HeldFinal): void { h.final = { ...h.final, timing: { state: 'unknown' } }; }
  private enrich(l: Lane, revision: MetadataRevision, final: SourceFinal, end: number | null): void {
    const known = l.untimed.get(revision.final);
    if (!known) return;
    const units = l.units.filter((u) => !u.replay && u.final_keys.includes(revision.final));
    if (end !== null) {
      l.untimed.delete(revision.final);
      const first = Math.min(...revision.words!.map((w) => w.start_frame));
      if (end > first) this.source?.markCoverage(l.kind, { first, end_exclusive: end }, 'admitted');
      shareSpoken(units, final.source_ref, { first, end_exclusive: end });
      const last = units.at(-1);
      if (last) last.timing.source_end_ns = formatHostNs(sampleHostNs(final.source_ref, end));
    }
    if (!revision.language) return;
    const language = { state: 'known' as const, ...revision.language };
    l.saidInTarget = !!l.current.plan && sameLanguage(language, l.current.plan.target.bcp47);
    for (const u of units) {
      if ((u.state !== 'queued' && u.state !== 'translating') || u.parts.length) continue;
      u.language = language.bcp47;
      const target = u.window.plan!.target.bcp47;
      if (!sameLanguage(language, target) || !writtenIn(u.source_text, target)) continue;
      u.abort.abort(); u.abort = new AbortController();
      // the beginning of a translation may be on its way to the journal at this moment
      this.nameAnew(u);
      sayWhole(u, u.source_text);
    }
    this.pump(l);
  }
  isAudible(key: FinalKey): boolean { return this.lanes.speak.audibleFinals.has(key) || this.lanes.listen.audibleFinals.has(key); }
  audio(lane: VoiceLane, pcm: Int16Array, sampleRate: number): void { this.lanes[lane].pitch.add(pcm, sampleRate); }
  partial(lane: VoiceLane, payload: { source_kind: SourceKind; text: string; language: string | null }): void {
    this.d.main.voiceEvent(lane, { type: 'partial', ...payload });
    if (this.outputAllowed(this.lanes[lane])) this.lanes[lane].ahead.note(payload.text, payload.language);
  }
  paused(lane: VoiceLane, text: string, language: string | null): void {
    if (this.outputAllowed(this.lanes[lane])) this.lanes[lane].ahead.paused(text, language);
  }
  status(lane: VoiceLane, source: { provider: string; owner_id: string; capture_epoch: number; health: SourceHealth }): void {
    const l = this.lanes[lane], wasSilent = SOURCE_SILENT.has(l.source.health);
    l.source = { ...source }; l.statusSoon();
    if (!wasSilent && SOURCE_SILENT.has(source.health)) this.returnOriginal(l, 'recognizer_down');
  }
  fault(lane: VoiceLane, reason: string, interval?: SampleRange): void { this.lanes[lane].fault(reason, interval); }
  recovered(lane: VoiceLane, reasons: readonly string[]): void { this.lanes[lane].over(reasons); }
  health(lane: VoiceLane, observation: { reason: string; provider: string; detail?: string; cold_start_ms?: number; cold?: boolean }): void {
    this.d.log({ event: 'source_health', lane, reason: observation.reason, provider: observation.provider, cold_start_ms: observation.cold_start_ms ?? null, cold: observation.cold ?? null });
    // which recognizer carries the side, and why one could not: the window says so per side (main's speech route)
    if (observation.reason !== 'session_ready' && observation.reason !== 'session_failed') return;
    const event: VoiceEventPayload = { type: 'source_health', source_kind: SOURCE_OF_LANE[lane], reason: observation.reason, provider: observation.provider,
      ...(observation.detail ? { detail: observation.detail.slice(0, 200) } : {}) };
    const kept = this.sourceHealth[lane];
    if (observation.reason === 'session_ready') { kept.carrier = event; kept.failed.delete(observation.provider); } else kept.failed.set(observation.provider, event);
    this.d.main.voiceEvent(lane, event);
  }
  /** main connected (again): what carries each side now and each recognizer's last failure, which it missed while away */
  replaySourceHealth(): void {
    for (const lane of ['speak', 'listen'] as const) {
      const kept = this.sourceHealth[lane];
      for (const event of kept.failed.values()) this.d.main.voiceEvent(lane, event);
      if (kept.carrier) this.d.main.voiceEvent(lane, kept.carrier);
    }
  }

  /** A doubt or a replay changes the mark on a line: told to main, and kept for a main that is away or starts again. */
  private tellMark(lane: VoiceLane, event: MarkEvent): void {
    this.markEvents.push({ lane, event });
    if (this.markEvents.length > MARK_EVENTS_KEPT) this.markEvents.shift();
    this.d.main.voiceEvent(lane, event);
  }
  /** main connected (again): every doubt and replay it may have missed; one it knows changes nothing there */
  replayMarks(): void { for (const { lane, event } of this.markEvents) this.d.main.voiceEvent(lane, { ...event, again: true }); }

  /** The words of a final, when timing is known: from a metadata revision this lane saw, else from its first journaled revision. */
  private async wordsOf(l: Lane, final: SourceFinal): Promise<MetadataWord[] | null> {
    if (final.timing.state !== 'known') return null;
    const key = finalKey(final.id);
    const rev = await this.d.journal.record(journalKeys.metadata(key, 1), l.lane);
    const words = (rev?.payload as MetadataRevision | undefined)?.words;
    return words?.length ? words : null;
  }

  /** Admits the held finals in the order they were said. One that needs its words and does not have them yet keeps the later ones
   *  waiting, so a phrase is never overtaken by the next; an admission the journal could not take stays first and is tried again. */
  private async admitHeld(l: Lane): Promise<void> {
    for (;;) {
      const next = l.held.entries().next().value;
      if (!next || this.callEnded || this.privacyStopped) return;
      const [key, h] = next;
      if (!h.words && h.final.timing.state === 'pending' && this.needsWords(l, h)) {
        // the service sends timings in the order of the finals: once a later final has its own, this one's will not come
        if (![...l.held.values()].some((other) => other.words)) return;
        this.withoutTiming(h);
      }
      try { await this.admitFinal(l, h); }
      catch (e) {
        if (!JOURNAL_PRESSURE.has(reasonOf(e))) { l.held.delete(key); throw e; }
        this.retrySoon(l);
        return;
      }
      l.held.delete(key);
    }
  }
  /** Words place a final only when part of it may lie before the current window's cut, or inside an excluded interval. */
  private needsWords(l: Lane, h: HeldFinal): boolean {
    if (h.excluded) return true;
    const epoch = h.final.source_ref.capture_epoch;
    if (!l.current.from || (l.pastCut?.window === l.current && l.pastCut.epoch === epoch)) return false;
    return l.windows.some((w) => w.from?.capture_epoch === epoch);
  }

  /** Splits a final across the lane's windows (a word belongs to the window its end falls in) and admits each translate part. A
   *  sound that is no words is not translated (non-speech.ts). Words a replaced session may already have committed (`excluded`) are
   *  not voiced again; a final without timing is translated whole in the current window. */
  private async admitFinal(l: Lane, h: HeldFinal): Promise<void> {
    const { final, excluded, words: knownWords } = h;
    if (isDrawnOutSound(final.immutable_text) || this.scripts.stray(final.immutable_text)) return;
    const key = finalKey(final.id), text = final.immutable_text, epoch = final.source_ref.capture_epoch;
    const words = (knownWords ?? await this.wordsOf(l, final))?.filter((w) => w.type === 'word') ?? null;
    const windowAt = (sample: number): Window => [...l.windows].reverse().find((w) => afterCut(epoch, sample, w.from)) ?? l.windows[0]!;
    const pieces: { window: Window; text: string; first: number | null; end: number | null }[] = [];
    let spans: { word: MetadataWord; first: number; end: number }[] | null = null;
    if (words?.length) { try { spans = alignWords(text, words); } catch { spans = null; } }
    if (!spans) {
      const range = final.timing.state === 'known' ? final.timing.range : null;
      if (excluded && !words?.length) this.d.log({ event: 'excluded_interval_without_words', lane: l.lane });
      pieces.push({ window: range ? windowAt(range.first) : l.current, text, first: range?.first ?? null, end: range?.end_exclusive ?? null });
    } else {
      let open: { window: Window; from: number; first: number; end: number } | null = null;
      const close = (at: number) => { if (open) pieces.push({ window: open.window, text: text.slice(open.from, at).trim(), first: open.first, end: open.end }); open = null; };
      spans.forEach((s, i) => {
        if (excluded && s.word.end_frame > excluded.first && s.word.end_frame <= excluded.end_exclusive) { close(s.first); return; }
        const window = windowAt(s.word.end_frame);
        if (!open || open.window !== window) { close(s.first); open = { window, from: i === 0 ? 0 : s.first, first: s.word.start_frame, end: s.word.end_frame }; }
        else open.end = s.word.end_frame;
      });
      close(text.length);
    }
    const end = words?.at(-1)?.end_frame ?? (final.timing.state === 'known' ? final.timing.range.end_exclusive : null);
    if (end !== null && l.current.from && afterCut(epoch, end, l.current.from)) l.pastCut = { window: l.current, epoch };
    if (end === null && final.timing.state === 'pending') {
      l.untimed.set(key, final);
      if (l.untimed.size > this.d.tunables.source.pending_metadata) l.untimed.delete(l.untimed.keys().next().value!);
    }
    for (const piece of pieces) {
      if (piece.window.mode !== 'translate' || !piece.window.plan || !piece.text) continue;
      await this.admit(l, final, key, piece.text, piece.window, piece.first, piece.end, h.withheld === true);
    }
  }

  /** One admission: journaled with its unit ids before anything is translated; a long source is split into jobs at valid boundaries. */
  private async admit(l: Lane, final: SourceFinal, key: FinalKey, text: string, window: Window, firstSample: number | null, endSample: number | null, withheld: boolean): Promise<void> {
    const plan = window.plan!;
    const language = final.language.state === 'known' ? final.language.bcp47 : null;
    const route: Admission['route'] = plan.translation_mode === 'revoice'
      || (sameLanguage(final.language, plan.target.bcp47) && writtenIn(text, plan.target.bcp47))
      ? { kind: 'revoice_same_language', translator_model: null }
      : { kind: final.language.state === 'known' ? 'translate' : 'unknown_language_broad', translator_model: plan.translator_model };
    const jobs = splitAtBoundaries(text, this.d.tunables.voice.translator_job_scalars, language ?? undefined);
    const admission_id = createHash('sha256').update(JSON.stringify([l.lane, key, window.target_generation, firstSample, text])).digest('hex').slice(0, 32);
    if (l.admissionIds.has(admission_id)) return;
    const unit_ids = jobs.map((_, i) => `${admission_id}:${i}`);
    const admission: Admission = { admission_id, lane: l.lane, target_generation: window.target_generation, source_final_ids: [key], selected_revision: 0,
      route, state: 'admitted', unit_ids, unit_texts: jobs, source_language: language };
    const revocations = l.revoked.count;
    await this.commit(l, [{ key: journalKeys.admission(l.lane, admission_id), lane: l.lane, kind: 'admission', payload: admission }]);
    l.admissionIds.add(admission_id);
    if (l.admissionIds.size > this.d.tunables.source.pending_finals) l.admissionIds.delete(l.admissionIds.values().next().value!);
    l.admitted++;
    if (firstSample !== null && endSample !== null && endSample > firstSample) this.source?.markCoverage(l.kind, { first: firstSample, end_exclusive: endSample }, 'admitted');
    const now = this.d.clock.nowHostNs();
    const sourceEnd = endSample !== null ? formatHostNs(sampleHostNs(final.source_ref, endSample)) : null;
    const units = jobs.map((job, i) => {
      const u = this.newUnit({ unit_id: unit_ids[i]!, admission, source_text: job, language, final_keys: [key], window,
        endsTurn: i === jobs.length - 1 && !MID_TURN.has(final.commit_cause),
        timing: { ...this.emptyTiming(), source_end_ns: sourceEnd, final_ns: now, admitted_ns: now } });
      if (route.kind === 'revoice_same_language') sayWhole(u, job);
      return u;
    });
    if (l.revoked.count !== revocations) { await this.dispose(l, units, l.revoked.state, l.revoked.reason); return; }
    if (firstSample !== null && endSample !== null) shareSpoken(units, final.source_ref, { first: firstSample, end_exclusive: endSample });
    l.units.push(...units);
    if (withheld) { await this.dispose(l, units, 'uncertain', 'handoff_timing_unknown'); return; }
    l.statusSoon();
    this.pump(l);
  }

  // ------------------------------------------------------------------------------------------------------------- the lane pump

  /** Starts whatever the lane can do now: translations ahead (bounded), the next voice text in order, the next parent. */
  pump(l: Lane): void {
    if (!l.spool || !this.authority) return;
    this.publish(l);
    const translating = l.units.filter((u) => u.state === 'translating').length;
    let slots = this.d.tunables.voice.translator_jobs_per_lane - translating;
    for (const u of l.units) {
      if (slots <= 0) break;
      if (u.state !== 'queued') continue;
      if (!this.outputAllowed(l)) break;
      slots--; u.state = 'translating';
      background(l, this.translate(l, u).catch((e) => { l.fault(reasonOf(e)); return this.giveUp(l, u, reasonOf(e)); }));
    }
    const head = l.units.find((u) => u.state !== 'done' && !handedOver(u));
    if (l.stepping || !head || (!head.texts.length && head.given === head.parts.length)) return;
    l.stepping = true;
    const step = head.texts.length ? this.guard(l, head) : this.speak(l, head);
    void step.catch((e) => this.stepFailed(l, head, reasonOf(e))).then((progressed) => { l.stepping = false; if (progressed) this.pump(l); });
  }
  /** An output step that threw: a full or slow journal is tried again, anything else would fail the same way each time, so the phrase
   *  is given up rather than kept in front of every later one. */
  private async stepFailed(l: Lane, u: Unit, reason: string): Promise<boolean> {
    if (JOURNAL_PRESSURE.has(reason)) { this.retrySoon(l); return false; }
    l.fault(reason);
    if (this.journalFailed) return false;
    await this.giveUp(l, u, reason);
    return settled(u) || handedOver(u);
  }
  private recentContext(l: Lane, targetGeneration: number): TranslationJob['context'] {
    const out: TranslationJob['context'] = [];
    let budget = this.d.tunables.voice.translator_job_scalars;
    for (let i = l.history.length - 1; i >= 0; i--) {
      const h = l.history[i]!;
      if (h.target_generation !== targetGeneration) continue;
      budget -= [...h.source].length + [...h.translation].length;
      if (budget < 0) break;
      out.unshift({ source: h.source, translation: h.translation });
    }
    return out;
  }
  private translationJob(l: Lane, unitId: string, window: Window, model: TranslatorModel, text: string, language: string | null): TranslationJob {
    const plan = window.plan!;
    return { lane: l.lane, unitId, model, effort: effortOf(plan), target: plan.target, source_text: text, source_language: language,
      context: this.recentContext(l, window.target_generation), glossary: this.glossary, glossary_version: this.contextRevision };
  }
  /** The job that prepares the open phrase's translation, when its final would be translated through the streaming voice. */
  jobAhead(l: Lane, text: string, language: string | null): TranslationJob | null {
    const window = l.current, plan = window.plan;
    if (!plan || !this.outputAllowed(l) || !this.d.consent() || !this.d.keys.get('anthropic')) return null;
    if (plan.synthesis.endpoint !== 'dialogue_ws' || plan.translation_mode === 'revoice' || !isTranslatorModel(plan.translator_model)) return null;
    if (language ? sameLanguage({ state: 'known', bcp47: language, vendor_code: language }, plan.target.bcp47) : l.saidInTarget) return null;
    if ([...text].length > this.d.tunables.voice.translator_job_scalars) return null;
    return this.translationJob(l, `ahead:${randomUUID()}`, window, plan.translator_model, text, language);
  }
  translateAhead(job: TranslationJob, signal: AbortSignal, give: (part: string) => void): Promise<TranslationOutcome> {
    return this.translator.translate(job, signal, give);
  }
  private async translate(l: Lane, u: Unit): Promise<void> {
    const plan = u.window.plan!;
    const model = plan.translator_model;
    if (!isTranslatorModel(model)) { await this.dispose(l, [u], 'faulted', 'route_unavailable'); return; }
    if (!this.d.consent()) { await this.dispose(l, [u], 'faulted', 'api_route_not_selected'); return; }
    await this.d.keys.resolve(['anthropic']);
    if (!this.d.keys.get('anthropic')) { await this.dispose(l, [u], 'faulted', this.d.keys.reason('anthropic') ?? 'key_missing'); return; }
    const signal = u.abort.signal;
    // the streaming voice route takes a text in parts; the sealed one needs all of it at once
    const early = plan.synthesis.endpoint !== 'dialogue_ws' ? undefined : (part: string) => {
      if (signal.aborted || u.state !== 'translating') return;
      heard += part.length; u.texts.push(part); u.timing.translated_ns ??= this.d.clock.nowHostNs();
      this.pump(l);
    };
    let heard = 0;
    const job = this.translationJob(l, u.unit_id, u.window, model, u.source_text, u.language);
    const translate = () => this.translator.translate(job, signal, early).catch((e) => ({ ok: false as const, reason: reasonOf(e) }));
    const prepared = early ? l.ahead.take(job, signal, early) : null;
    let outcome = prepared ? await prepared : await translate();
    // a prepared translation that failed before anything was said is asked for again, now for the final itself
    if (prepared && !outcome.ok && !heard && !signal.aborted && u.state === 'translating') outcome = await translate();
    if (signal.aborted || u.state !== 'translating') return;
    if (!outcome.ok) {
      if (outcome.reason === 'cancelled') return;
      if (!heard) { await this.dispose(l, [u], 'faulted', outcome.reason); return; }
      // what was given to the voice is finished, and the phrase is marked as not said whole
      u.state = 'translated'; u.complete = true; u.brokenOff = outcome.reason;
      if (u.endsTurn && u.parent && handedOver(u)) this.closeInput(u.parent);
      this.pump(l);
      return;
    }
    u.target_text = outcome.target_text; u.texts.push(outcome.target_text.slice(heard)); u.complete = true;
    u.state = 'translated'; u.timing.translated_ns ??= this.d.clock.nowHostNs();
    l.history.push({ source: u.source_text, translation: outcome.target_text, target_generation: u.window.target_generation });
    if (l.history.length > this.d.tunables.source.pending_finals) l.history.shift();
    if (outcome.doubt) this.d.log({ event: 'translation_doubt', lane: l.lane, unit_id: u.unit_id, doubt: outcome.doubt });
    if (outcome.added_sentence) this.d.log({ event: 'translation_added_sentence', lane: l.lane, unit_id: u.unit_id });
    const done: MarkEvent = { type: 'translation_done', unit_id: u.unit_id, admission_id: u.admission.admission_id, final_ids: u.final_keys,
      ...(outcome.doubt ? { doubt: outcome.doubt } : {}),
      ...(outcome.added_sentence ? { added_sentence: true } : {}) };
    if (outcome.doubt) this.tellMark(l.lane, done); else this.d.main.voiceEvent(l.lane, done);
    this.pump(l);
  }

  /** The next voice text and its map, journaled with the target range before the text may reach synthesis. */
  private async guard(l: Lane, u: Unit): Promise<boolean> {
    const text = u.texts[0], signal = u.abort.signal;
    if (!text || settled(u)) return false;
    if (u.writing?.text !== text) {
      const plan = u.window.plan!;
      let labels: Record<string, string> = {};
      if (needsLabels(text)) {
        const r = await this.translator.labels({ lane: l.lane, unitId: u.unit_id, target: plan.target.bcp47, controls: controlsOf(text), effort: effortOf(plan) }, signal);
        if (settled(u) || signal.aborted) return true;
        if (!r.ok) { if (r.reason !== 'cancelled') await this.giveUp(l, u, r.reason); return true; }
        labels = r.labels;
      }
      const representation = speechRepresentation(text, u.final_keys, 1, labels);
      const id = rangeId(u.unit_id, u.take, u.parts.length), last = u.complete && !u.brokenOff && u.texts.length === 1;
      const range: TextRange = { range_id: id, lane: l.lane, target_generation: u.window.target_generation, admission_id: u.admission.admission_id,
        final_event_ids: u.final_keys.map((k) => `final:${k}`), target_text: text, guarded_speech_text: representation.speech_text,
        representation_version: representation.representation_version };
      u.writing = { text, representation, record: { key: journalKeys.range(l.lane, id), lane: l.lane, kind: 'target_range',
        payload: { ...range, ...representation, ...(last ? {} : { last: false }) } satisfies JournaledRange } };
    }
    const { representation, record } = u.writing;
    u.named = true;
    await this.commit(l, [record]);
    if (signal.aborted || u.texts[0] !== text) return true;
    u.writing = null; u.texts.shift(); u.parts.push(representation);
    return true;
  }

  /** Sends the next voice text in order: appended to the lane's open parent, or the first text of a new one. */
  private async speak(l: Lane, u: Unit): Promise<boolean> {
    if (settled(u) || !this.outputAllowed(l) || l.opening > 0) return false;
    const own = u.parent, takesText = (p: ParentRun): boolean => p.state === 'generating' && !p.inputClosed;
    // its voice failed or ended: what becomes of the phrase is being decided there, and saying it here as well would say it twice
    if (own && !takesText(own)) return false;
    // a phrase joins the voice of the one right before it, and never one that already holds a later phrase
    const at = l.units.indexOf(u), before = l.units[at - 1];
    const joins = before ? before.parent : [...l.parents.values()].findLast(takesText);
    const open = own ?? (joins && takesText(joins) && !joins.units.some((other) => l.units.indexOf(other) > at) ? joins : undefined);
    if (open && open.plan?.voice_plan_id === u.window.plan!.voice_plan_id && open.parent.target_generation === u.window.target_generation) {
      await this.append(l, open, u);
      return true;
    }
    if (open) this.closeInput(open);
    if (!l.canOpenParent()) { l.statusSoon(); return false; }
    await this.openParent(l, [u], 0, randomUUID());
    return settled(u) || u.parent !== null;
  }
  /** The range joins the parent and is journaled as part of it before its text is sent, so a restart settles it with the parent
   *  instead of synthesizing it again. */
  private async append(l: Lane, run: ParentRun, u: Unit): Promise<void> {
    const joins = !run.units.includes(u), part = u.given, id = rangeId(u.unit_id, u.take, part);
    if (joins) { run.units.push(u); u.parent = run; }
    u.given++; run.parent.ordered_range_ids.push(id);
    try {
      await this.commit(l, [{ key: journalKeys.append(run.key, id), lane: l.lane, kind: 'output_lease', payload: { parent_key: run.key, range_id: id } }]);
    } catch (e) {
      if (run.state !== 'generating') throw e;
      if (joins) { run.units.splice(run.units.indexOf(u), 1); u.parent = null; }
      u.given = part; run.parent.ordered_range_ids.splice(run.parent.ordered_range_ids.indexOf(id), 1);
      throw e;
    }
    if (run.state !== 'generating') return;
    const text = this.joined(run, u.parts[part]!);
    void this.commitUsage([this.synthesisUsage(l, run, id, text)]);
    try { run.context?.append(text); } catch (e) { background(l, this.parentFailed(l, run, reasonOf(e))); return; }
    if (u.endsTurn && handedOver(u)) this.closeInput(run);
  }
  /** A range appended to a parent continues the text: separated by the target script's word separator unless either side already
   *  brings whitespace (scripts written without spaces get none). */
  private joined(run: ParentRun, part: SpeechRepresentation): string {
    const text = part.speech_text, prev = run.lastText;
    const sep = prev && !/\s$/u.test(prev) && !/^\s/u.test(text) ? wordSeparator(run.plan?.target.bcp47 ?? '') : '';
    run.lastText = text;
    return sep + text;
  }
  private closeInput(run: ParentRun): void { if (!run.inputClosed) { run.inputClosed = true; run.context?.end(); } }
  private synthesisUsage(l: Lane, run: ParentRun, range: string, text: string): UsageRecord {
    return this.meter.synthesis({ lane: l.lane, parentKey: run.key, rangeId: range, model: run.parent.synthesis.model, voiceId: run.parent.synthesis.voice_id,
      endpoint: run.parent.synthesis.endpoint, text, role: run.parent.attempt > 0 ? 'retry' : 'primary' });
  }

  /** A new parent: the lease is journaled before the first input; the WebSocket route streams, the HTTP route seals its input.
   *  While it opens, the lane runs no other output step; after each wait it checks the parent was not revoked meanwhile. */
  private async openParent(l: Lane, units: Unit[], attempt: number, parentId: string): Promise<void> {
    l.opening += 1;
    try { await this.startParent(l, units, attempt, parentId); }
    finally { l.opening -= 1; this.pump(l); }
  }
  private async startParent(l: Lane, units: Unit[], attempt: number, parentId: string): Promise<void> {
    // a phrase restored at hello reaches synthesis before the source path has resolved the synthesis key
    await this.d.keys.resolve(['elevenlabs']);
    if (!this.d.keys.get('elevenlabs')) { await this.dispose(l, units, 'faulted', this.d.keys.reason('elevenlabs') ?? 'key_missing'); return; }
    const plan = units[0]!.window.plan!;
    const parts = units.flatMap((u) => u.parts.map((p, i) => ({ u, id: rangeId(u.unit_id, u.take, i), representation: p })));
    const format = parseOutputFormat(plan.synthesis.endpoint, plan.synthesis.output_format);
    const key = parentKey(this.d.callId, l.lane, parentId, attempt, l.outputEpoch);
    // the service never opens a closed context again, and a retry may find the first attempt's socket still in use
    const contextId = attempt ? `${parentId}:${attempt}` : parentId;
    const parent: Parent = { parent_id: parentId, lane: l.lane, attempt, output_epoch: l.outputEpoch, target_generation: units[0]!.window.target_generation,
      output_lease: randomUUID(), synthesis: { endpoint: plan.synthesis.endpoint, model: plan.synthesis.model, voice_id: this.voiceOf(l, plan), context_id: plan.synthesis.endpoint === 'dialogue_ws' ? contextId : null },
      ordered_range_ids: parts.map((p) => p.id), input: 'open', generation: 'active', format };
    await this.commit(l, [{ key: journalKeys.lease(key), lane: l.lane, kind: 'output_lease', payload: parent }]);
    if (!this.outputAllowed(l)) return;
    l.spool!.openParent(parent);
    const run: ParentRun = { key, parent, units: [...units], plan, context: null, http: null, inputClosed: false, state: 'generating', published: 0, queued: [],
      writing: null, counters: null, settled: false, speed: this.d.settings.speed, blocks: [], end: null, lastText: '', socketKey: null };
    for (const u of units) { u.parent = run; u.given = parts.filter((p) => p.u === u).length; }
    l.parents.set(key, run);
    this.d.main.voiceEvent(l.lane, { type: 'synthesis_started', parent_key: key, unit_ids: units.map((u) => u.unit_id) });
    const texts = parts.map((p) => this.joined(run, p.representation));
    await this.commitUsage(parts.map((p, i) => this.synthesisUsage(l, run, p.id, texts[i]!)));
    if (run.state !== 'generating' || !this.outputAllowed(l)) return;
    if (plan.synthesis.endpoint === 'dialogue_http_stream') { background(l, this.runHttp(l, run, texts.join(''))); return; }
    try {
      const socket = this.socketFor(l, plan, format, parent.synthesis.voice_id);
      run.socketKey = socket.key;
      run.context = socket.socket.open(contextId, texts[0]!);
      for (const text of texts.slice(1)) run.context.append(text);
    } catch (e) { await this.parentFailed(l, run, reasonOf(e)); return; }
    run.context.on('pcm', (chunk: { first_frame: number; pcm: Buffer }) => this.onPcm(l, run, chunk.pcm));
    run.context.once('done', (r: ContextDone) => { background(l, this.onGenerated(l, run, r)); });
    const last = units.at(-1)!;
    if (run.inputClosed) run.context.end();
    else if (last.endsTurn && handedOver(last)) this.closeInput(run);
  }
  /** The voice of a new parent: the plan's, except that an Automatic preset follows the lane's pitch evidence when there is any.
   *  Read once per parent, so a voice never changes inside one; the lane never waits for the evidence. */
  private voiceOf(l: Lane, plan: VoicePlan): string {
    if (plan.synthesis.preset !== 'auto') return plan.synthesis.voice_id;
    const evidence = l.pitch.preset;
    return evidence ? ROUTE_MANIFEST.stock_voices[evidence] : plan.synthesis.voice_id;
  }
  /** The socket for this model, voice, format and language. Opening one for a new key closes only sockets no generating parent
   *  streams on, so a voice change between parents never cuts the previous parent's audio. */
  private socketFor(l: Lane, plan: VoicePlan, format: PCMFormat, voiceId: string): { key: string; socket: DialogueSocket } {
    const key = JSON.stringify([plan.synthesis.model, voiceId, plan.synthesis.output_format, plan.target.bcp47]);
    const found = l.sockets.get(key);
    if (found) return { key, socket: found };
    for (const [other, open] of l.sockets) {
      if ([...l.parents.values()].some((p) => p.state === 'generating' && p.socketKey === other)) continue;
      open.close(); l.sockets.delete(other);
    }
    const socket = new DialogueSocket({ key: this.d.keys.get('elevenlabs'), model: plan.synthesis.model, voiceId,
      outputFormat: plan.synthesis.output_format, format, languageCode: synthesisLanguageCode(plan),
      url: this.d.endpoints.dialogue, tunables: this.d.tunables, locators: this.d.dictionaries ?? [], ...(this.d.connect ? { connect: this.d.connect } : {}) });
    socket.on('fault', (reason: string) => { this.d.log({ event: 'synthesis_socket_fault', lane: l.lane, reason }); if (l.sockets.get(key) === socket) l.sockets.delete(key); });
    l.sockets.set(key, socket);
    return { key, socket };
  }
  private closeSockets(l: Lane): void {
    for (const socket of l.sockets.values()) socket.close();
    l.sockets.clear();
  }
  private async runHttp(l: Lane, run: ParentRun, sealed: string): Promise<void> {
    const plan = run.plan!, abort = new AbortController();
    run.http = abort; run.inputClosed = true;
    let result: { frames: number; failed: string | null; cancelled: boolean };
    try {
      const http = new HttpDialogue({ key: this.d.keys.get('elevenlabs'), model: plan.synthesis.model, voiceId: run.parent.synthesis.voice_id, outputFormat: plan.synthesis.output_format,
        format: run.parent.format, locale: plan.target.bcp47, url: this.d.endpoints.dialogueHttp, tunables: this.d.tunables, locators: this.d.dictionaries ?? [],
        ...(this.d.fetchFn ? { fetchFn: this.d.fetchFn } : {}) });
      http.on('pcm', (chunk: { first_frame: number; pcm: Buffer }) => this.onPcm(l, run, chunk.pcm));
      result = await http.synthesize(sealed, abort.signal);
    } catch (e) { await this.parentFailed(l, run, reasonOf(e)); return; }
    await this.onGenerated(l, run, result);
  }

  /** Whole frames from the provider: written to the spool (coalesced while a write runs), then published if output is still allowed. */
  private onPcm(l: Lane, run: ParentRun, pcm: Buffer): void {
    if (run.state !== 'generating') return;
    const first = run.units[0];
    if (first && first.timing.first_pcm_ns === null) {
      l.timing.first_pcm_ms = Date.now() - first.admitted_ms;
      this.d.main.voiceEvent(l.lane, { type: 'first_pcm', parent_key: run.key });
    }
    for (const u of run.units) u.timing.first_pcm_ns ??= this.d.clock.nowHostNs();
    run.queued.push(pcm);
    const bytes = run.queued.reduce((n, b) => n + b.length, 0);
    if (bytes > this.d.tunables.spool.memory_bytes_per_lane) { background(l, this.parentFailed(l, run, 'spool_full')); return; }
    if (!run.writing) { run.writing = this.drainWrites(l, run); background(l, run.writing); }
  }
  private async drainWrites(l: Lane, run: ParentRun): Promise<void> {
    while (run.queued.length) {
      const pcm = Buffer.concat(run.queued.splice(0));
      let blocks: PCMBlock[];
      try { blocks = await l.spool!.append(run.key, pcm); }
      catch (e) { run.writing = null; await this.parentFailed(l, run, reasonOf(e)); return; }
      if (run.state === 'failed') continue;
      run.blocks.push(...blocks);
      this.publish(l);
    }
    run.writing = null;
  }
  /** Gives capture the audio whose turn has come. Capture plays a lane's parents in the order their first blocks arrive, so a
   *  parent's first block waits until everything said before it has been given or is settled, and until the output route is ready. A
   *  block capture could not take stays first in line for the next call. */
  private publish(l: Lane): void {
    if (!this.outputAllowed(l)) return;
    for (const u of l.units) {
      if (u.state === 'done') continue;
      const run = u.parent;
      // without a voice yet, or its voice failed and it may be said again: nothing said later goes first
      if (!run || run.state === 'failed') return;
      if (run.published === 0 && l.routeState !== 'ready') return;
      while (run.blocks.length) {
        const block = run.blocks[0]!;
        if (block.first_frame === 0) run.speed = this.speedOf(l);
        if (!this.send({ type: 'pcm_block', block, ...(run.speed === this.d.settings.speed ? {} : { speed: run.speed }) })) return;
        run.blocks.shift();
        run.published = block.first_frame + block.frame_count;
        for (const said of run.units) said.timing.first_block_ns ??= this.d.clock.nowHostNs();
      }
      if (!this.atCapture(run)) return;
      if (run.end !== null && this.send({ type: 'parent_end', parent_key: run.key, final_frame_count: run.end, generation: 'complete' })) run.end = null;
      for (const said of run.units.filter((v) => v.thenOriginal)) { this.returnOriginal(l, said.thenOriginal!); said.thenOriginal = null; }
    }
  }
  /** A speed the person set stays as it is; otherwise the voice keeps the pace of the one it speaks for. */
  private speedOf(l: Lane): number {
    return this.d.settings.speed === 1 ? l.pace.speed() : this.d.settings.speed;
  }
  private atCapture(run: ParentRun): boolean { return run.published > 0 || run.counters !== null; }
  private async onGenerated(l: Lane, run: ParentRun, r: { frames: number; failed: string | null; cancelled: boolean }): Promise<void> {
    while (run.writing) await run.writing;
    if (run.state !== 'generating') return;
    if (r.cancelled) return;
    if (r.failed) { await this.parentFailed(l, run, r.failed); return; }
    run.state = 'complete';
    const frames = await l.spool!.endParent(run.key);
    run.end = frames;
    if (run.units.every((u) => u.spoken_ms !== null && !u.brokenOff)) {
      l.pace.note(run.units.reduce((ms, u) => ms + u.spoken_ms!, 0), frames * 1000 / run.parent.format.sample_rate);
    }
    this.publish(l);
    if (run.units[0]) l.timing.complete_pcm_ms = Date.now() - run.units[0].admitted_ms;
    this.d.main.voiceEvent(l.lane, { type: 'parent_complete', parent_key: run.key, frames });
    background(l, l.spool!.checkpoint());
    l.statusSoon();
    this.pump(l);
  }

  /** A synthesis failure: the parent is frozen and capture is asked for its atomic cancel status; only proven zero output allows the
   *  one whole-parent retry, otherwise the known PCM is kept and the remainder exposed. A parent capture was never given, or none of
   *  whose blocks it accepted, needs no asking: nothing of it can have been heard. The lane goes on with its next units. */
  private async parentFailed(l: Lane, run: ParentRun, reason: string, noneAccepted = false): Promise<void> {
    if (run.state === 'failed') return;
    const silent = noneAccepted || run.published === 0;
    run.state = 'failed'; run.inputClosed = true; run.blocks.length = 0; run.end = null;
    run.context?.cancel(); run.http?.abort();
    while (run.writing) await run.writing.catch(() => undefined);
    const result = silent ? NOTHING_HEARD(run.key) : this.authority ? await this.cancelStatus(run.key, reason) : null;
    if (result && this.retryAllowed(result) && run.parent.attempt < this.d.tunables.voice.retry_attempts && this.outputAllowed(l)) {
      await this.retryParent(l, run);
      return;
    }
    const frames = await l.spool!.endParent(run.key).catch(() => run.published);
    if (!silent) this.send({ type: 'parent_end', parent_key: run.key, final_frame_count: frames, generation: 'failed', reason });
    l.parents.delete(run.key);
    if (result && result.status === 'zero_output') await this.dispose(l, run.units, 'faulted', reason);
    else if (result?.status === 'partial') {
      const heard = Math.min(result.irrevocable_frames, frames);
      await this.dispose(l, run.units, 'partial', reason, { first: 0, end_exclusive: heard }, { first: heard, end_exclusive: frames });
    } else await this.dispose(l, run.units, 'uncertain', reason, { first: 0, end_exclusive: frames });
    l.spool!.abandon(run.key);
    this.pump(l);
  }
  private async retryParent(l: Lane, run: ParentRun): Promise<void> {
    l.parents.delete(run.key);
    l.spool!.abandon(run.key);
    for (const u of run.units) {
      u.parent = null; u.given = 0;
      // restored with only the beginning of its translation: said again whole or not at all
      if (!u.complete && u.state !== 'translating') this.requeue(u);
    }
    const whole = run.units.findIndex((u) => !u.parts.length), units = whole < 0 ? run.units : run.units.slice(0, whole);
    if (units.length) await this.openParent(l, units, run.parent.attempt + 1, run.parent.parent_id);
    else this.pump(l);
  }

  // ---------------------------------------------------------------------------------------------------------------- replay

  /** A person's replay of an exposed admission: a new admission with new unit ids and its own output permission. A unit whose voice
   *  text was journaled is said with that text; one whose translation never came is translated again from its source. Heard audio is
   *  never repeated without this request. */
  async replayRequest(m: { lane: VoiceLane; interval_id: string; command_generation: number }): Promise<void> {
    const l = this.lanes[m.lane];
    try { await this.replay(l, m.interval_id); }
    catch (e) { l.fault(reasonOf(e)); this.d.log({ event: 'replay_failed', lane: l.lane, reason: reasonOf(e) }); }
  }
  private async replay(l: Lane, interval: string): Promise<void> {
    const ids = l.exposed.get(interval) ?? [];
    const original = ids.length ? await this.d.journal.record(journalKeys.admission(l.lane, interval), l.lane) : null;
    if (!original || !this.outputAllowed(l)) { l.fault('replay_unavailable'); return; }
    const old = original.payload as Admission;
    const said: { parts: JournaledRange[]; text: string }[] = [];
    for (const id of ids) {
      const known = await this.journaledParts(l, id);
      const text = known.complete ? known.parts.map((p) => p.target_text).join('') : old.unit_texts[old.unit_ids.indexOf(id)] ?? '';
      if (text) said.push({ parts: known.complete ? known.parts : [], text });
    }
    // a second press while the first was being read finds the phrase already taken
    if (!said.length || !l.exposed.delete(interval)) { l.fault('replay_unavailable'); return; }
    let taken = false;
    try { await l.serial(async () => { taken = await this.admitReplay(l, interval, old, said); }); }
    finally {
      // not said after all: the phrase keeps its mark and may be asked for again
      if (!taken) this.expose(l, ids.map((unit_id) => ({ admission_id: interval, unit_id })));
    }
  }
  /** Journals the replay as an admission of its own; only then is it told, so a mark never goes before its phrase is on its way. */
  private async admitReplay(l: Lane, interval: string, old: Admission, said: { parts: JournaledRange[]; text: string }[]): Promise<boolean> {
    const window = l.current, plan = window.plan, attempt = JSON.stringify([interval, window.target_generation]);
    if (!plan || !this.outputAllowed(l)) { l.fault('replay_unavailable'); return false; }
    const admission_id = l.replayIds.get(attempt) ?? randomUUID(), unit_ids = said.map((_, i) => `${admission_id}:${i}`);
    const route: Admission['route'] = said.every((p) => p.parts.length) || old.route.kind === 'revoice_same_language' ? { kind: 'revoice_same_language', translator_model: null }
      : { kind: old.route.kind, translator_model: plan.translator_model };
    const admission: Admission = { admission_id, lane: l.lane, target_generation: window.target_generation, source_final_ids: old.source_final_ids,
      selected_revision: 0, route, state: 'admitted', unit_ids, unit_texts: said.map((p) => p.text), source_language: old.source_language };
    const revocations = l.revoked.count;
    try {
      await this.commit(l, [
        { key: journalKeys.admission(l.lane, admission_id), lane: l.lane, kind: 'admission', payload: admission },
        ...said.flatMap(({ parts }, i) => parts.map((p, n) => { const range_id = rangeId(unit_ids[i]!, 0, n);
          return { key: journalKeys.range(l.lane, range_id), lane: l.lane, kind: 'target_range' as const,
            payload: { ...p, range_id, admission_id, target_generation: admission.target_generation } }; })),
      ]);
    } catch (e) {
      if (JOURNAL_PRESSURE.has(reasonOf(e))) l.replayIds.set(attempt, admission_id); else l.replayIds.delete(attempt);
      if (l.replayIds.size > this.d.tunables.capture.receipts_max) l.replayIds.delete(l.replayIds.keys().next().value!);
      throw e;
    }
    l.replayIds.delete(attempt);
    this.tellMark(l.lane, { type: 'replayed', admission_id: interval });
    const now = this.d.clock.nowHostNs();
    const units = said.map(({ parts, text }, i) => {
      const u = this.newUnit({ unit_id: unit_ids[i]!, admission, source_text: text, language: old.source_language, final_keys: old.source_final_ids,
        endsTurn: i === said.length - 1, window, timing: { ...this.emptyTiming(), admitted_ns: now }, replay: true });
      if (parts.length) { u.state = 'translated'; u.target_text = text; u.parts = parts; u.complete = true; }
      else if (route.kind === 'revoice_same_language') sayWhole(u, text);
      return u;
    });
    if (l.revoked.count !== revocations) { await this.dispose(l, units, l.revoked.state, l.revoked.reason); return true; }
    l.units.push(...units);
    this.pump(l);
    return true;
  }

  private async journaledParts(l: Lane, unitId: string): Promise<ReturnType<typeof partsOf>> {
    const found = new Map<string, JournaledRange>();
    const read = async (id: string): Promise<boolean> => {
      const range = (await this.d.journal.record(journalKeys.range(l.lane, id), l.lane))?.payload as JournaledRange | undefined;
      if (range) found.set(id, range);
      return range !== undefined;
    };
    for (let take = 0; await read(rangeId(unitId, take, 0)); take++) for (let n = 1; await read(rangeId(unitId, take, n)); n++);
    return partsOf(unitId, (id) => found.get(id));
  }

  // ------------------------------------------------------------------------------------------------------------------- pins

  /** Before the source path reads retained audio behind capture's start, that span is pinned so capture cannot overwrite it. */
  private async pinRecoverySpans(hello: CaptureHello): Promise<void> {
    for (const kind of ['mic', 'remote'] as const) {
      const start = hello.sources[kind];
      if (!start) continue;
      const cursor = await this.d.journal.readSnapshot(snapshotKeys.cursor(kind, 'lane'));
      const c = cursor?.payload as { capture_epoch: number; sample: number } | undefined;
      if (!c || c.capture_epoch !== start.capture_epoch || c.sample >= start.start_sample) continue;
      const pin_id = randomUUID();
      const ok = await new Promise<boolean>((resolve) => {
        const entry = { kind, to: start.start_sample, resolve, timer: undefined as NodeJS.Timeout | undefined, held: false };
        this.pins.set(pin_id, entry);
        if (!this.send({ type: 'source_pin', pin_id, kind, from_sample: c.sample, to_sample: start.start_sample })) { this.pins.delete(pin_id); resolve(false); return; }
        entry.timer = setTimeout(() => { this.pins.delete(pin_id); resolve(false); }, this.d.tunables.worker.capture_authority_timeout_ms);
      });
      if (!ok) this.lanes[LANE_OF_SOURCE[kind]].fault('retention_exhausted', { first: c.sample, end_exclusive: start.start_sample });
    }
  }
  pinResult(m: { pin_id: string; ok: boolean; reason?: string }): void {
    const p = this.pins.get(m.pin_id);
    if (!p || p.held) return;
    clearTimeout(p.timer);
    if (m.ok) p.held = true; else this.pins.delete(m.pin_id);
    p.resolve(m.ok);
  }
  /** A final that ends past a pinned span means the source path has read through it: the pin is released. */
  private releasePinsThrough(kind: SourceKind, end: number): void {
    for (const [pin_id, p] of this.pins) {
      if (p.held && p.kind === kind && end >= p.to) { this.pins.delete(pin_id); this.send({ type: 'source_unpin', pin_id }); }
    }
  }
  private releaseAllPins(): void {
    for (const [pin_id, p] of this.pins) { clearTimeout(p.timer); if (p.held) this.send({ type: 'source_unpin', pin_id }); }
    this.pins.clear();
  }

  // ------------------------------------------------------------------------------------------------------------- main

  /** Glossary and call context from main: bounded, journaled, and given to the recognizers and the translator. */
  async sourceContext(m: { glossary: GlossaryEntry[]; context: SourceContext }): Promise<void> {
    const terms: GlossaryEntry[] = [];
    let chars = 0;
    for (const g of m.glossary) {
      if (!g || typeof g.term !== 'string' || !g.term.trim()) continue;
      if (terms.length >= this.d.tunables.source.glossary_terms || chars + g.term.length > this.d.tunables.source.glossary_chars) break;
      terms.push({ term: g.term, ...(g.script ? { script: g.script } : {}), ...(g.note ? { note: g.note } : {}) }); chars += g.term.length;
    }
    const revision = this.contextRevision + 1;
    await this.commit(null, [{ key: journalKeys.context(revision), lane: 'shared', kind: 'context', payload: { glossary: terms, context: m.context } }], 'shared');
    this.contextRevision = revision; this.glossary = terms; this.context = m.context;
    this.source?.keytermsChanged();
  }
  keyterms(): string[] { return this.glossary.map((g) => g.term); }
  sonioxContext(): { general: { key: string; value: string }[]; text: string; terms: string[] } | null {
    const goal = (this.context.goal ?? '').trim().slice(0, SONIOX_GOAL_CHARS);
    if (!this.glossary.length && !this.context.participants.length && !this.context.meeting_terms.length && !goal) return null;
    return { general: goal ? [{ key: 'goal', value: goal }] : [], text: this.context.participants.join(', '), terms: [...this.keyterms(), ...this.context.meeting_terms] };
  }
  /** Recognition usage the source path journals gains its keyterm add-on in the same transaction while a glossary is active. */
  meteredJournal(): JournalPort {
    const j = this.d.journal;
    return {
      commit: async (lane, records) => {
        const extra = this.glossary.length ? records.flatMap((r) => {
          if (r.kind !== 'usage') return [];
          const k = this.meter.keyterms(r.payload as UsageRecord);
          return k ? [{ key: journalKeys.usage(k.usage_id), lane: 'shared' as const, kind: 'usage' as const, payload: k }] : [];
        }) : [];
        const cursors = await j.commit(lane, [...records, ...extra]);
        extra.forEach((r, i) => { const c = cursors[records.length + i]!; const e = sourceEventOf({ cursor: c, ...r }); if (e) this.d.outbox.published(c, e); });
        return cursors.slice(0, records.length);
      },
      snapshot: (key, lane, expected, payload) => j.snapshot(key, lane, expected, payload),
      readSnapshot: (key) => j.readSnapshot(key),
      record: (key) => j.record(key),
      replay: (after, limit, kinds) => j.replay(after, limit, kinds),
      consumerAck: (consumer, cursor) => j.consumerAck(consumer, cursor),
      consumerCursor: (consumer) => j.consumerCursor(consumer),
    };
  }

  // ---------------------------------------------------------------------------------------------- authority, privacy, call end

  /** Capture is silent past the authority bound: audio forwarding, model requests and PCM publication stop at once. */
  authorityLost(): void {
    if (!this.authority) return;
    this.authority = false;
    this.source?.shutdown(); this.source = null;
    for (const l of Object.values(this.lanes)) this.haltLane(l);
    this.releaseAllPins();
  }

  /** Recording Off: vendor traffic and output permission stop now, nothing drains; unpublished units are journaled unsaid. */
  async privacyStop(): Promise<Record<string, never>> {
    this.privacyStopped = true;
    this.source?.privacyStop(); this.source = null;
    await this.stopOutput('privacy_stop');
    this.releaseAllPins();
    return {};
  }
  private async stopOutput(reason: string): Promise<void> {
    for (const l of Object.values(this.lanes)) { l.held.clear(); await this.revokeLane(l, 'unsaid', reason); }
  }

  /** Call end: output ends now and the reply goes at once; recognition then drains what capture already captured, bounded per source. */
  callEnd(m: { last_samples: { mic?: number; remote?: number } }): Record<string, never> {
    if (this.callEnded && !this.source) return {};
    this.callEnded = true;
    void this.stopOutput('call_end').then(() => this.drainAndFinish(m.last_samples)).catch((e) => this.d.log({ event: 'call_end_failed', reason: reasonOf(e) }));
    return {};
  }
  private drained = false;
  private async drainAndFinish(lastSamples: { mic?: number; remote?: number }): Promise<void> {
    if (this.drained) return;
    this.drained = true;
    const drain = this.source ? this.source.callEnd(lastSamples) : Promise.resolve((['mic', 'remote'] as const).map((k) => ({ source_kind: k, drained: 'complete' as const })));
    const [results] = await Promise.all([drain, this.settleAtCallEnd()]);
    this.source = null;
    this.releaseAllPins();
    this.send({ type: 'call_end_complete', sources: results });
    for (const l of Object.values(this.lanes)) await l.spool?.close();
    this.d.finished('call_end');
  }

  /** Parents with published audio wait for capture's terminal receipt within the call-end drain bound; one still unsettled then
   *  is journaled uncertain over the frames it published, so no heard phrase is left without a disposition. */
  private async settleAtCallEnd(): Promise<void> {
    const unsettled = () => Object.values(this.lanes).flatMap((l) => [...l.parents.values()].filter((p) => p.state === 'complete' && !p.settled).map((p) => ({ l, p })));
    const deadline = Date.now() + this.d.tunables.worker.call_end_drain_ms;
    while (unsettled().length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, CALL_END_POLL_MS));
    for (const { l, p } of unsettled()) {
      p.settled = true;
      await this.dispose(l, p.units, 'uncertain', 'call_end', { first: 0, end_exclusive: p.published }).catch((e) => l.fault(reasonOf(e)));
      l.parents.delete(p.key);
    }
    while ((this.owedUsage.length || Object.values(this.lanes).some((l) => l.owed.length || l.owedReceipts.size)) && !this.journalFailed && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, CALL_END_POLL_MS));
  }

  private journalFatal(reason: string): void {
    this.journalFailed = true;
    for (const l of Object.values(this.lanes)) { l.journalFenced = true; for (const u of l.units) u.abort.abort(); l.fault('journal_unavailable'); }
    this.d.log({ event: 'journal_fatal', reason });
    this.d.finished('journal_unavailable');
  }

  /** Teardown: stops everything this worker started; the journal is closed by the process after. */
  async close(): Promise<void> {
    this.authority = false;
    this.source?.shutdown(); this.source = null;
    this.releaseAllPins();
    clearTimeout(this.usageRetry);
    for (const l of Object.values(this.lanes)) { this.haltLane(l); l.stopTimers(); await l.spool?.close(); }
    for (const p of this.pendingCancels.values()) { clearTimeout(p.timer); p.resolve(null); }
    this.pendingCancels.clear();
  }
}

