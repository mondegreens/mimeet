// Audio feed for main's readers (loudness bars, voice prints): follows one capture ring and emits
// 100 ms chunks while capture is capturing, silence included. On off or an epoch change it emits 'stop'; on an ordinary end it first
// sends the rest of the written stream, the last short chunk included. The call's canonical recognition reads rings in the voice
// worker (voice/source-feed.ts), never here.
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { RingReader, toMonoS16, type RingHeader } from '../ipc/ring.ts';
import { formatHostNs, type HostNs } from '../voice/interfaces.ts';
import type { ChannelName, Chunk } from './types.ts';

/** An acknowledged start or resume position in a named view, with its host time so another view can map it. */
export type ResumePoint = { epoch: number; sample: number; sample_rate?: number; view_id?: string; host_ns?: HostNs };
export type FeedSourceMap = { epoch: number; sample_rate: number; anchor_sample: number; anchor_ns: HostNs; processing_delay_frames: number;
  processing_generation: number; converter_leading_frames: number; source_rate: number | null };
const CHUNKS_PER_POLL = 10;

export class AudioFeed extends EventEmitter {
  private r?: RingReader;
  private cursor = 0;
  private epoch = -1;
  private capturing = false;
  private t?: NodeJS.Timeout;
  readonly channel: ChannelName; readonly file: string;
  overruns = 0;
  private resumePoint?: ResumePoint;
  private paused = false;
  private latest?: RingHeader;
  constructor(channel: ChannelName, file: string, options?: { resume?: ResumePoint }) { super(); this.channel = channel; this.file = file; this.resumePoint = options?.resume; }
  /** The ring's actual rate; reading it before the ring exists is a defect, never a guessed rate. */
  get sampleRate(): number {
    const h = this.latest ?? this.readHeader();
    if (!h) throw new Error('feed_rate_unknown');
    return h.format.sample_rate;
  }
  get sourceMap(): FeedSourceMap | null {
    const h = this.latest ?? this.readHeader();
    return h ? { epoch: h.captureEpoch, sample_rate: h.format.sample_rate, anchor_sample: h.anchorSample, anchor_ns: formatHostNs(h.anchorHostNs),
      processing_delay_frames: Math.round(h.processingDelayNs * h.format.sample_rate / 1e9), processing_generation: h.processingGeneration,
      converter_leading_frames: h.converterLeadingFrames, source_rate: h.captureRate } : null;
  }
  private readHeader(): RingHeader | undefined {
    if (!this.r) { if (!fs.existsSync(this.file)) return undefined; this.r = new RingReader(this.file); }
    this.latest = this.r.header(); return this.latest;
  }
  private viewId(h: RingHeader): string { return `${this.channel}:processed:${h.format.encoding}:${h.format.sample_rate}`; }
  pause(): void { this.paused = true; }
  resume(from?: number | ResumePoint): void {
    if (typeof from === 'number') this.cursor = from;
    else if (from) {
      if (this.latest && this.capturing) { this.resumePoint = from; this.cursor = this.resumeCursor(this.latest); this.resumePoint = undefined; }
      else this.resumePoint = from;
    }
    this.paused = false;
  }
  /** The start or resume cursor in this ring's own sample domain: the same view uses its sample; another view is mapped through host
   *  time with this ring's anchor. An unusable point is an explicit 'resume_gap' with its interval, never a silent live-edge start. */
  private resumeCursor(h: RingHeader): number {
    const p = this.resumePoint; if (!p) return h.writeIndex;
    const view = this.viewId(h), rate = h.format.sample_rate;
    const gap = (reason: string, from: number | null, to: number): number => {
      this.emit('resume_gap', { reason, epoch: p.epoch, ring_epoch: h.captureEpoch, from, to, view_id: view }); return to; };
    if (p.epoch !== h.captureEpoch) return gap('capture_epoch_changed', null, h.writeIndex);
    let target: number;
    if (p.view_id === view || (p.view_id === undefined && p.sample_rate === rate)) target = p.sample;
    else if (p.host_ns !== undefined && h.anchorHostNs > 0n) target = Math.floor(h.anchorSample + Number(BigInt(p.host_ns) - h.anchorHostNs) * rate / 1e9);
    else return gap('resume_point_unmappable', null, h.writeIndex);
    const validFrom = Math.max(0, h.writeIndex - h.capacityFrames);
    if (!Number.isFinite(target) || target > h.writeIndex) return gap('resume_point_ahead_of_capture', Number.isFinite(target) ? target : null, h.writeIndex);
    if (target < validFrom) return gap('resume_point_beyond_retention', Math.max(0, target), validFrom);
    return target;
  }
  start(pollMs = 20): void { this.t = setInterval(() => { try { this.poll(); } catch (error) { this.emit('fault', String(error)); } }, pollMs); }
  stopFeed(): void { clearInterval(this.t); this.r?.close(); this.r = undefined; }
  get position(): number { return this.cursor; }
  get currentEpoch(): number { return this.epoch; }

  private poll(): void {
    if (this.r?.replaced()) { this.r.close(); this.r = undefined; this.latest = undefined; }
    const h = this.readHeader(); if (!h) return;
    if (this.paused) return;
    if (h.captureEpoch !== this.epoch) {
      if (this.capturing) this.emit('stop', { reason: 'epoch_change', epoch: this.epoch });
      this.epoch = h.captureEpoch; this.capturing = false;
    }
    if (h.state !== 'capturing') {
      if (h.state === 'rebuilding' && this.capturing) return;
      if (this.capturing) {
        this.capturing = false;
        // an ordinary end (idle): capture wrote its converter and framer tail before the state change, so everything up to the write
        // index is authorized call audio and is sent; off is a privacy stop: nothing more is read
        if (h.state === 'idle') this.drainRemainder(h);
        this.emit('stop', { reason: h.state === 'off' ? 'off' : 'idle', epoch: this.epoch, end: this.cursor });
      }
      this.cursor = h.writeIndex; return;
    }
    if (!this.capturing) {
      this.capturing = true;
      this.cursor = this.resumeCursor(h);
      this.resumePoint = undefined;
      this.emit('start', { epoch: this.epoch, first: this.cursor });
    }
    const size = h.format.sample_rate / 10;
    for (let budget = CHUNKS_PER_POLL; !this.paused && budget > 0 && h.writeIndex - this.cursor >= size; budget--) {
      if (!this.emitChunk(h, size)) return;
    }
  }
  private emitChunk(h: RingHeader, n: number): boolean {
    const r = this.r!.read(this.cursor, n);
    if (!r.ok) {
      if ('overrun' in r) { this.overruns++; this.emit('gap', { from: this.cursor, to: r.overrun }); this.cursor = r.overrun; return true; }
      return false;
    }
    const c: Chunk = { channel: this.channel, epoch: this.epoch, first: this.cursor, pcm: toMonoS16(r.bytes, h.format), sample_rate: h.format.sample_rate, view_id: this.viewId(h) };
    this.cursor += n;
    this.emit('chunk', c);
    return true;
  }
  private drainRemainder(h: RingHeader): void {
    const size = h.format.sample_rate / 10;
    while (!this.paused && this.cursor < h.writeIndex) {
      if (!this.emitChunk(h, Math.min(size, h.writeIndex - this.cursor))) return;
    }
  }
}
