// The worker's reader of one processed source view: it starts at the capture-acknowledged start cursor or the durable resume
// cursor (same capture epoch and view only), reads 100 ms chunks at the view's actual rate, reopens a recreated ring, turns every
// converter or route reset into an explicit discontinuity, reports overruns as gaps, and at a detected call end reads through the
// last sample capture published, the short remainder included.
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { RingReader, toMonoS16, type RingHeader } from '../ipc/ring.ts';
import { checkSourceRef, formatHostNs, hostAnchorId, viewId, type SampleRange, type SourceKind, type SourceRef } from './interfaces.ts';
import type { WireChunk } from './source-events.ts';

export type FeedStart = { capture_epoch: number; view_id: string; sample: number };
export type FeedEvents = {
  chunk: [{ chunk: WireChunk; pcm: Int16Array; ref: SourceRef }];
  discontinuity: [{ processing_generation: number; at_sample: number; ref: SourceRef }];
  /** an interval this reader could not read: older than retention, or skipped by a new epoch */
  gap: [{ capture_epoch: number; interval: SampleRange; reason: 'retention_exhausted' | 'source_epoch_changed' | 'source_not_acknowledged' }];
  epoch: [{ ref: SourceRef; first: number }];
  /** capture stopped writing: idle (ordinary end, the tail already sent) or off (privacy stop, nothing more read) */
  stopped: [{ reason: 'idle' | 'off'; end: number }];
  fault: [{ reason: string; detail: string }];
};

export type FeedOptions = { kind: SourceKind; file: string; callId: string; captureInstance: string;
  /** chunks read per poll at most, so one poll never holds the event loop long */
  chunksPerPoll: number; pollMs: number };

/** looks at the ring in a row that must fail before the source is reported as unreadable */
const FAILED_POLLS = 10;

export class SourceFeed extends EventEmitter<FeedEvents> {
  private readonly o: FeedOptions;
  private reader?: RingReader;
  private timer?: NodeJS.Timeout;
  private cursor = -1;
  private epoch = -1;
  /** the processing generation of the samples at the cursor */
  private generation = -1;
  /** the generation the ring header showed last, to notice a reset */
  private headerGeneration = -1;
  /** resets the cursor has not reached yet: samples from `at` on belong to `generation`, so no chunk crosses `at` */
  private boundaries: { at: number; generation: number }[] = [];
  private capturing = false;
  private paused = false;
  private failedPolls = 0;
  private start: FeedStart | null = null;
  /** read through this sample and stop (detected call end) */
  private endAt: number | null = null;
  private latest?: RingHeader;
  private rawMap: SourceRef['raw_map'] = null;
  constructor(o: FeedOptions) { super(); this.o = o; }
  /** Where to begin: the acknowledged start or a durable cursor. A point of another epoch or view is never read as this one's. */
  begin(start: FeedStart): void { this.start = start; this.cursor = -1; this.epoch = -1; this.run(); }
  setRawMap(raw: SourceRef['raw_map']): void { this.rawMap = raw; }
  private run(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), this.o.pollMs);
  }
  /** One look at the ring. Capture may be writing its header at that moment; the cursor has not moved, so the next look reads the same
   *  audio, and only a ring that stays unreadable is a fault. */
  private tick(): void {
    try { this.poll(); this.failedPolls = 0; }
    catch (error) {
      if (++this.failedPolls >= FAILED_POLLS) this.emit('fault', { reason: 'source_view_mismatch', detail: String(error instanceof Error ? error.message : error) });
    }
  }
  pause(): void { this.paused = true; }
  /** Continue reading from a durable cursor of the same epoch and view (after lane pressure or a session change). */
  resumeAt(start: FeedStart): void { this.start = start; this.epoch = -1; this.cursor = -1; this.paused = false; this.capturing = false; this.run(); }
  get position(): number { return this.cursor; }
  get captureEpoch(): number { return this.epoch; }
  /** A detected call end: read through `lastSample` (capture flushed its tails before announcing it), then report stopped. */
  endAtSample(lastSample: number): void { this.endAt = lastSample; this.paused = false; }
  stop(): void { clearInterval(this.timer); this.timer = undefined; this.reader?.close(); this.reader = undefined; }

  /** The SourceRef of this view for the header just read, labelled with the processing generation of the samples at the cursor. */
  ref(h: RingHeader = this.requireHeader(), generation = this.generation >= 0 ? this.generation : h.processingGeneration): SourceRef {
    return checkSourceRef({ call_id: this.o.callId, capture_instance: this.o.captureInstance, source_kind: this.o.kind,
      source_generation: h.sourceGeneration, capture_epoch: h.captureEpoch, processing_generation: generation,
      view_id: viewId(this.o.kind, 'processed', h.format.encoding, h.format.sample_rate), sample_rate: h.format.sample_rate, format: h.format,
      capture_rate: h.captureRate, host_anchor_id: hostAnchorId(this.o.captureInstance, h.captureEpoch, this.o.kind),
      anchor: { sample: h.anchorSample, host_ns: formatHostNs(h.anchorHostNs) },
      processing_delay_frames: Math.round(h.processingDelayNs * h.format.sample_rate / 1e9),
      // a master converted from another client rate carries its converter's leading frames as resampler delay
      resampler_delay_frames: h.captureRate && h.captureRate !== h.format.sample_rate ? h.converterLeadingFrames : 0,
      parent_view_id: null, raw_map: this.rawMap });
  }
  private requireHeader(): RingHeader { if (!this.latest) throw new Error('source_view_not_open'); return this.latest; }
  get header(): RingHeader | undefined { return this.latest; }

  private poll(): void {
    if (this.reader?.replaced()) { this.reader.close(); this.reader = undefined; }
    if (!this.reader) { if (!fs.existsSync(this.o.file)) return; this.reader = new RingReader(this.o.file); }
    const previous = this.latest;
    const h = this.reader.header(); this.latest = h;
    if (this.paused) return;
    if (h.captureEpoch !== this.epoch && !this.enterEpoch(h, previous)) return;
    if (h.processingGeneration !== this.headerGeneration) {
      // the header records the write index at the change; the reader is never past it, so the reset lies ahead of the cursor
      this.boundaries.push({ at: Math.max(this.cursor, h.discontinuityIndex), generation: h.processingGeneration });
      this.headerGeneration = h.processingGeneration;
    }
    if (h.state !== 'capturing' && this.endAt === null) {
      if (h.state === 'rebuilding') { this.readAvailable(h, false); return; }
      if (this.capturing) {
        this.capturing = false;
        if (h.state === 'idle') this.readAvailable(h, true);
        this.emit('stopped', { reason: h.state === 'off' ? 'off' : 'idle', end: this.cursor });
      }
      return;
    }
    this.capturing = h.state === 'capturing';
    if (this.endAt !== null) {
      this.readUntil(h, Math.min(this.endAt, h.writeIndex));
      if (this.cursor >= this.endAt) { const end = this.cursor; this.endAt = null; this.stop(); this.emit('stopped', { reason: 'idle', end }); }
      return;
    }
    this.readAvailable(h, false);
  }
  /** Enters the header's epoch at its first sample to read; false when this reader must not read it (yet). */
  private enterEpoch(h: RingHeader, previous: RingHeader | undefined): boolean {
    const s = this.start;
    const view = viewId(this.o.kind, 'processed', h.format.encoding, h.format.sample_rate);
    const oldest = Math.max(0, h.writeIndex - h.capacityFrames);
    // a start for an epoch capture has not created yet waits for that ring
    if (s && s.capture_epoch > h.captureEpoch) return false;
    let first = h.writeIndex;
    if (s && s.capture_epoch === h.captureEpoch && s.view_id !== view) {
      this.emit('fault', { reason: 'source_view_mismatch', detail: `${s.view_id} is not ${view}` });
      this.start = null; this.paused = true;
      return false;
    }
    if (s && s.capture_epoch === h.captureEpoch) {
      if (s.sample < oldest) { this.emit('gap', { capture_epoch: h.captureEpoch, interval: { first: s.sample, end_exclusive: oldest }, reason: 'retention_exhausted' }); first = oldest; }
      else first = Math.min(s.sample, h.writeIndex);
    } else if (s || this.epoch >= 0) {
      // capture recreated the ring after the given point (or after what this reader read): the new epoch is read from its oldest
      // retained sample, and the old epoch's unread tail is a surfaced gap
      if (this.cursor >= 0 && previous && previous.captureEpoch === this.epoch && previous.writeIndex > this.cursor) {
        this.emit('gap', { capture_epoch: this.epoch, interval: { first: this.cursor, end_exclusive: previous.writeIndex }, reason: 'source_epoch_changed' });
      }
      first = oldest;
    } else {
      this.emit('gap', { capture_epoch: h.captureEpoch, interval: { first: 0, end_exclusive: h.writeIndex }, reason: 'source_not_acknowledged' });
    }
    // The ring records only its latest reset. Samples read from before it belong to the generation just before it; a reset earlier
    // than that, never seen by this reader, cannot be told apart from the ring alone.
    const beforeReset = first < h.discontinuityIndex;
    this.generation = beforeReset ? h.processingGeneration - 1 : h.processingGeneration;
    this.headerGeneration = h.processingGeneration;
    this.boundaries = beforeReset ? [{ at: h.discontinuityIndex, generation: h.processingGeneration }] : [];
    this.epoch = h.captureEpoch; this.cursor = first; this.start = null;
    this.emit('epoch', { ref: this.ref(h), first });
    return true;
  }
  private readAvailable(h: RingHeader, includeShortTail: boolean): void {
    const size = h.format.sample_rate / 10;
    for (let budget = this.o.chunksPerPoll; budget > 0 && !this.paused && h.writeIndex - this.cursor >= size; budget--) if (!this.readChunk(h, size)) return;
    // the tail may end past a reset, so it is read in as many chunks as the resets cut it into
    while (includeShortTail && h.writeIndex > this.cursor) if (!this.readChunk(h, h.writeIndex - this.cursor)) return;
  }
  private readUntil(h: RingHeader, end: number): void {
    const size = h.format.sample_rate / 10;
    for (let budget = this.o.chunksPerPoll; budget > 0 && this.cursor < end; budget--) if (!this.readChunk(h, Math.min(size, end - this.cursor))) return;
  }
  /** Reads up to `wanted` frames, never across the next reset: at a reset the discontinuity is reported and the next chunk starts
   *  there with the new generation. */
  private readChunk(h: RingHeader, wanted: number): boolean {
    while (this.boundaries[0] && this.boundaries[0].at <= this.cursor) {
      const reset = this.boundaries.shift()!;
      this.generation = reset.generation;
      this.emit('discontinuity', { processing_generation: reset.generation, at_sample: this.cursor, ref: this.ref(h) });
    }
    const frames = this.boundaries[0] ? Math.min(wanted, this.boundaries[0].at - this.cursor) : wanted;
    const r = this.reader!.read(this.cursor, frames);
    if (!r.ok) {
      if ('overrun' in r) {
        this.emit('gap', { capture_epoch: h.captureEpoch, interval: { first: this.cursor, end_exclusive: r.overrun }, reason: 'retention_exhausted' });
        this.cursor = r.overrun; return true;
      }
      return false;
    }
    const pcm = toMonoS16(r.bytes, h.format);
    const range = { first: this.cursor, end_exclusive: this.cursor + frames };
    const chunk: WireChunk = { range, bytes: Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength), capture_epoch: h.captureEpoch, processing_generation: this.generation };
    this.cursor = range.end_exclusive;
    this.emit('chunk', { chunk, pcm, ref: this.ref(h) });
    return true;
  }
}
