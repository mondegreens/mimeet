// Main's read-only view of one source of the call. It owns no recognizer session: it turns the worker's durable source events into
// transcript lines in main's consumer view (positions mapped through host anchors), updates a line in place when a metadata
// revision arrives, and marks a final that the worker made a correction interval as evidence, never as a used line.
import { EventEmitter } from 'node:events';
import type { AudioFeed } from '../speech/feed.ts';
import type { ChannelName, Segment } from '../speech/types.ts';
import type { SegmentStore } from '../stores/segments.ts';
import type { MetadataRevision, SourceEventPayload, SourceFinal } from './interfaces.ts';
import { sourceEventIdOfFinal } from './interfaces.ts';
import { HeardScripts } from './non-speech.ts';
import { anchorOf, mapRange, mapWords, rawRange, type AnchorView } from './source-mapping.ts';

/** `keyterms` is read by main's speech metering for every channel; a view sends no keyterms anywhere, so it stays empty.
 *  `preferred`: the cloud recognizer this side is meant to run on; any other one is its backup. */
export type SourceViewOptions = { channel: ChannelName; callId: string; keyterms?: readonly string[]; preferred?: string;
  /** the writing systems heard in the call, shared by its sides: a short answer in the other side's language is a line */
  scripts?: HeardScripts };
/** at most this many reasons are kept per side: the window shows them in one line */
const MAX_PROBLEMS = 4;
/** What main shows of a lane's recognizer: which route carries the side, for the hearing warning and the window. */
export type ViewRoute = 'primary' | 'standby' | 'local';
const MAX_REMEMBERED_IDS = 1024;

/** Main writes the local speech service's finals itself only for channels it recognizes itself; once every channel is a view of
 *  the voice worker, the worker's own local recovery carries the transcript, and a second copy from main would double each line. */
export function mainWritesLocalFinals(channels: readonly object[]): boolean {
  return !channels.every((channel) => channel instanceof SpeechView);
}

export class SpeechView extends EventEmitter {
  readonly opt: SourceViewOptions;
  readonly feed: AudioFeed;
  readonly store: SegmentStore;
  router: { active: ViewRoute } = { active: 'primary' };
  /** the recognizer the lane was given for its translation: it carries the side by choice, not as a backup */
  private chosen: string | null = null;
  counters: Record<string, number> = { finals: 0, metadata: 0, conflicts: 0, gaps: 0, corrections: 0, handoffs: 0, unsaid: 0, stray: 0 };
  sourceRef?: SourceFinal['source_ref'];
  private faults: { role: string; kind: string; why: string; retry_in_s: number }[] = [];
  private readonly correctionIds = new Set<string>();
  private readonly scripts: HeardScripts;
  /** lines left out of the transcript as stray sounds: their later revisions are left out too */
  private readonly strayIds = new Set<string>();
  /** The fourth parameter keeps this constructor interchangeable with a speech channel's, which main builds with the same expression;
   *  a view uses no local speech connection. */
  constructor(opt: SourceViewOptions, feed: AudioFeed, store: SegmentStore, _localSpeech?: unknown) { super(); this.opt = opt; this.scripts = opt.scripts ?? new HeardScripts(); this.feed = feed; this.store = store; }
  start(): void { /* the worker owns recognition; a view has nothing to start */ }
  stop(): void { this.removeAllListeners(); }
  drainConnected(): { vendor: string; seconds: number }[] { return []; }
  problems() { return this.faults; }
  setProblems(p: typeof this.faults): void { this.faults = p.slice(-MAX_PROBLEMS); }
  /** Which recognizer carries the side now (a session that became ready, a final, a handoff): the preferred one, another cloud one
   *  (the backup) or this Mac. A change is the window's speech route. */
  carriedBy(provider: string): void {
    const route: ViewRoute = provider === 'local' ? 'local' : !this.opt.preferred || provider === this.opt.preferred || provider === this.chosen ? 'primary' : 'standby';
    if (route === this.router.active) return;
    this.router.active = route; this.emit('route', route);
  }
  /** The recognizer a new session is opened with, and whether the lane's translation asked for it. */
  chose(provider: string, forTranslation: boolean): void { this.chosen = forTranslation ? provider : null; }
  /** A recognizer that could not carry the side, in its own words ("http_401: …"): the reason under the window's speech route. */
  problem(provider: string, why: string): void {
    const role = provider === this.opt.preferred ? 'primary' : 'standby';
    this.setProblems([...this.faults.filter((f) => f.kind !== provider), { role, kind: provider, why, retry_in_s: 0 }]);
    this.emit('vendor_problem', role, provider, why, 0);
  }
  /** A recognizer carries the side again: its own failure is past; a missing key stays a reason until the key exists. */
  recovered(provider: string): void {
    this.carriedBy(provider);
    if (!this.faults.some((f) => f.kind === provider && f.why !== 'no_key')) return;
    this.setProblems(this.faults.filter((f) => f.kind !== provider || f.why === 'no_key'));
    this.emit('vendor_problem', provider === this.opt.preferred ? 'primary' : 'standby', provider, '', 0);
  }
  /** The consumer view's anchors (main's feed of the local view), or null before its ring exists. */
  private consumerView(): AnchorView | null {
    const m = this.feed.sourceMap;
    return m ? { sample_rate: m.sample_rate, anchor_sample: m.anchor_sample, anchor_ns: m.anchor_ns } : null;
  }
  /** One durable source event of this channel; throws when its durable effect (the transcript append) failed. */
  receive(event: SourceEventPayload, cursor: number): void {
    switch (event.kind) {
      case 'final': this.onFinal(event.final, cursor); return;
      case 'metadata': this.onMetadata(event.revision, cursor); return;
      case 'correction_interval':
        this.counters.corrections!++;
        for (const id of event.final_ids ?? []) this.markCorrection(sourceEventIdOfFinal(id));
        this.emit('correction', event, cursor); return;
      case 'conflict': this.counters.conflicts!++; this.emit('conflict', event, cursor); return;
      case 'gap': this.counters.gaps!++; this.emit('gap', event, cursor); return;
      case 'handoff': this.counters.handoffs!++; this.carriedBy(event.to_owner.split(':')[0] ?? ''); return;
      case 'unsaid': this.counters.unsaid!++; this.emit('unsaid', event, cursor); return;
      case 'usage': this.emit('usage', event, cursor); return;
    }
  }
  private markCorrection(id: string): void { this.remember(this.correctionIds, id); }
  private remember(ids: Set<string>, id: string): void {
    ids.add(id);
    if (ids.size > MAX_REMEMBERED_IDS) ids.delete(ids.values().next().value!);
  }
  private onFinal(f: SourceFinal, cursor: number): void {
    if (this.store.get(f.source_event_id)) return;
    if (this.scripts.stray(f.immutable_text)) { this.counters.stray!++; this.remember(this.strayIds, f.source_event_id); return; }
    const view = this.consumerView();
    const master = anchorOf(f.source_ref);
    const known = f.timing.state === 'known' ? f.timing.range : null;
    const local = known && view ? mapRange(known, master, view) : null;
    const s: Segment = {
      source_event_id: f.source_event_id, projection_cursor: cursor, source_ref: f.source_ref, master_source_ref: f.source_ref,
      ...(known ? { master_range: known } : {}), ...(known ? { raw_range: rawRange(f.source_ref, known) ?? undefined } : {}),
      source_timing: f.timing.state, admitted: !this.correctionIds.has(f.source_event_id),
      vendor: f.provider, channel: this.opt.channel, epoch: f.source_ref.capture_epoch,
      session: f.id.provider_session,
      // a line still waiting for timing is placed at the consumer view's current position for ordering only; its source_timing says
      // so, and no seek, cut or speaker split reads these samples
      first_sample: local?.first ?? this.feed.position, last_sample: local ? Math.max(local.first, local.end_exclusive - 1) : this.feed.position,
      text: f.immutable_text, words: [], final: true,
      ...(f.language.state === 'known' ? { lang: f.language.bcp47 } : {}),
      source: f.provider === 'local' ? 'local' : 'cloud',
    };
    this.sourceRef = f.source_ref;
    this.carriedBy(f.provider);
    this.counters.finals!++;
    this.emit('persist_final', s);
    this.store.put(s);
    this.emit('final', s);
  }
  /** A line already in this call's transcript file (main restarted mid-call), so later revisions update it in place. */
  restoreLine(saved: Segment): void { if (saved.source_event_id && saved.source_ref) this.store.put({ ...saved, final: true }); }
  private onMetadata(r: MetadataRevision, cursor: number): void {
    const id = sourceEventIdOfFinal(r.final);
    if (this.strayIds.has(id)) return;
    const line = this.store.get(id);
    if (!line?.source_ref) {
      // a revision of a line this process never saw: kept durably under its identity, with the revision's own facts
      const orphan: Segment = { source_event_id: id, projection_cursor: cursor, vendor: '', channel: this.opt.channel, epoch: 0, session: '',
        first_sample: 0, last_sample: 0, text: '', words: [], final: true, ...(r.language ? { lang: r.language.bcp47 } : {}) };
      this.emit('persist_metadata', orphan, r);
      return;
    }
    const view = this.consumerView(), master = anchorOf(line.source_ref);
    const patch: Partial<Segment> = { projection_cursor: cursor };
    if (r.words?.length && view) {
      const words = mapWords(r.words.filter((w) => w.type === 'word'), master, view);
      if (words.length) {
        patch.words = words.map((w) => ({ w: w.text, s0: w.start_frame, s1: w.end_frame, conf: w.logprob === null ? 1 : Math.exp(w.logprob),
          ...(w.speaker_id ? { speaker: w.speaker_id } : {}) }));
        patch.first_sample = Math.min(...words.map((w) => w.start_frame));
        patch.last_sample = Math.max(patch.first_sample, Math.max(...words.map((w) => w.end_frame)) - 1);
        const masterRange = { first: Math.min(...r.words.map((w) => w.start_frame)), end_exclusive: Math.max(...r.words.map((w) => w.end_frame)) };
        patch.master_range = masterRange; patch.raw_range = rawRange(line.source_ref, masterRange) ?? undefined;
        patch.source_timing = 'known';
        patch.speaker = words.find((w) => w.speaker_id)?.speaker_id ?? undefined;
      }
    }
    if (r.language) patch.lang = r.language.bcp47;
    this.counters.metadata!++;
    const updated: Segment = { ...line, ...patch };
    this.emit('persist_metadata', updated, r);
    this.store.updateMetadata(id, patch);
    this.emit('metadata', updated, r);
  }
}
