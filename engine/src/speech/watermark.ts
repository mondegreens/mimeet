// Watermark: per channel W_c = max(last_sample of the last final, end of the latest VAD non-speech run,
// vendor processed time). An event at sample t (host-aligned across channels by the caller) is released when
// min over live channels of W_c >= t, or after 300 ms, counted as watermark_timeout. A channel marked down is skipped.
// a quiet channel is skipped too. Silence sends no events, so without this a question followed by the person's silence would wait
// the full 300 ms every time. A channel is quiet when local VAD saw it stop and the final of its
// last speech has arrived: nothing earlier can still come from it. Without VAD events on a channel the W_c rule alone holds.
import type { ChannelName } from './types.ts';

type Pending<T> = { t: number; item: T; since: number };
export class Watermark<T> {
  private w: Record<ChannelName, number> = { remote: 0, mic: 0 };
  private down = new Set<ChannelName>();
  private vadSeen = new Set<ChannelName>();
  private speaking: Record<ChannelName, boolean> = { remote: false, mic: false };
  private speechFrom: Record<ChannelName, number> = { remote: -1, mic: -1 };
  private finalTo: Record<ChannelName, number> = { remote: -1, mic: -1 };
  private q: Pending<T>[] = [];
  counters = { released: 0, watermark_timeout: 0, released_quiet: 0 };
  readonly maxWaitMs: number; readonly release: (item: T, timedOut: boolean) => void;
  constructor(release: (item: T, timedOut: boolean) => void, maxWaitMs = 300) { this.release = release; this.maxWaitMs = maxWaitMs; }

  /** A final (or another sure point of processed audio) on the channel up to `sample`. */
  advance(ch: ChannelName, sample: number, nowMs = Date.now()): void {
    if (sample > this.finalTo[ch]) this.finalTo[ch] = sample;
    if (sample > this.w[ch]) this.w[ch] = sample;
    this.flush(nowMs);
  }
  /** Local VAD on the channel: speech starts or stops at `sample`. */
  vad(ch: ChannelName, kind: 'start' | 'end', sample: number, nowMs = Date.now()): void {
    this.vadSeen.add(ch);
    if (kind === 'start') { this.speaking[ch] = true; this.speechFrom[ch] = sample; }
    else { this.speaking[ch] = false; if (sample > this.w[ch]) this.w[ch] = sample; }
    this.flush(nowMs);
  }
  setDown(ch: ChannelName, isDown: boolean, nowMs = Date.now()): void { isDown ? this.down.add(ch) : this.down.delete(ch); this.flush(nowMs); }
  value(ch: ChannelName): number { return this.w[ch]; }
  push(t: number, item: T, nowMs = Date.now()): void { this.q.push({ t, item, since: nowMs }); this.flush(nowMs); }
  /** Nothing earlier can still come from the channel: VAD saw it stop, and its last speech has its final. */
  quiet(ch: ChannelName): boolean { return this.vadSeen.has(ch) && !this.speaking[ch] && this.finalTo[ch] >= this.speechFrom[ch]; }

  private low(): { at: number; quietSkipped: boolean } {
    const live = (Object.keys(this.w) as ChannelName[]).filter((c) => !this.down.has(c));
    const waiting = live.filter((c) => !this.quiet(c));
    return { at: waiting.length ? Math.min(...waiting.map((c) => this.w[c])) : Infinity, quietSkipped: waiting.length < live.length };
  }
  flush(nowMs = Date.now()): void {
    const low = this.low();
    const strict = low.quietSkipped ? Math.min(...(Object.keys(this.w) as ChannelName[]).filter((c) => !this.down.has(c)).map((c) => this.w[c])) : low.at;
    this.q.sort((a, b) => a.t - b.t);
    const keep: Pending<T>[] = [];
    for (const p of this.q) {
      if (p.t <= low.at) { this.counters.released++; if (p.t > strict) this.counters.released_quiet++; this.release(p.item, false); }
      else if (nowMs - p.since >= this.maxWaitMs) { this.counters.watermark_timeout++; this.release(p.item, true); }
      else keep.push(p);
    }
    this.q = keep;
  }
}
