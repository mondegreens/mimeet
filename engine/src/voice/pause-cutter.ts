// The voice breathes between sentences longer than an interpreter who is behind can afford. Each pause in it is cut down to a short one
// as the sound arrives, from its middle, so no word is touched.

const WINDOW_MS = 10;
/** What stays of a pause: half of it after the last sound, half before the next. */
const KEPT_MS = 150;
/** A stretch this quiet, of the loudest sound so far or in itself, holds no speech. */
const QUIET = { ofPeak: 0.02, least: 80 };
const BYTES = 2;

export class PauseCutter {
  private readonly window: number;
  private readonly half = Math.floor(KEPT_MS / WINDOW_MS / 2);
  private rest: Buffer = Buffer.alloc(0);
  private peak = 0;
  /** quiet windows since the last sound: how many, and the last of them that were not passed on */
  private quiet = 0;
  private held: Buffer[] = [];
  constructor(sampleRate: number) { this.window = Math.round(sampleRate * WINDOW_MS / 1000) * BYTES; }
  /** Mono 16-bit sound as it comes; what may be played of it now. */
  add(pcm: Buffer): Buffer {
    const all = this.rest.length ? Buffer.concat([this.rest, pcm]) : pcm, out: Buffer[] = [];
    let at = 0;
    for (; at + this.window <= all.length; at += this.window) this.next(all.subarray(at, at + this.window), out);
    this.rest = Buffer.from(all.subarray(at));
    return Buffer.concat(out);
  }
  /** The sound is over: what is left of it, without the rest of a pause. */
  end(): Buffer { const left = this.rest; this.rest = Buffer.alloc(0); this.held = []; return left; }
  private next(window: Buffer, out: Buffer[]): void {
    let loud = 0;
    for (let i = 0; i < window.length; i += BYTES) loud = Math.max(loud, Math.abs(window.readInt16LE(i)));
    this.peak = Math.max(this.peak, loud);
    if (loud > Math.max(QUIET.least, this.peak * QUIET.ofPeak)) { out.push(...this.held, window); this.held = []; this.quiet = 0; return; }
    if (++this.quiet <= this.half) { out.push(window); return; }
    this.held.push(window);
    if (this.held.length > this.half) this.held.shift();
  }
}
