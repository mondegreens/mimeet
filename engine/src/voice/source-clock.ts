// Capture stamps audio with CLOCK_UPTIME_RAW (mach_absolute_time), which stops while the Mac sleeps. Node's process.hrtime reads
// mach_continuous_time (libuv's darwin uv__hrtime), which keeps counting through sleep, so the two differ by the total sleep time
// since boot and the difference grows at every sleep. Host times from capture are therefore never compared with this process's
// own clock directly: this estimator maps the local clock onto capture's from capture's own stamped messages.
import { formatHostNs, parseHostNs, type HostNs } from './interfaces.ts';

const OBSERVATIONS = 64;

export class CaptureClock {
  private readonly jumpToleranceNs: bigint;
  private readonly offsets: bigint[] = [];
  private estimate: bigint | null = null;
  readonly counters = { observations: 0, jumps: 0 };
  constructor(jumpToleranceMs: number) { this.jumpToleranceNs = BigInt(Math.round(jumpToleranceMs * 1e6)); }

  /** A message capture stamped at `captureNs` arrived now. Transit only delays a message, so the largest observed difference is
   *  the closest to the true offset; a difference far below the estimate means the Mac slept and the offset moved. */
  observe(captureNs: HostNs | bigint, localNs: bigint = process.hrtime.bigint()): void {
    const offset = (typeof captureNs === 'bigint' ? captureNs : parseHostNs(captureNs)) - localNs;
    this.counters.observations++;
    if (this.estimate !== null && offset < this.estimate - this.jumpToleranceNs) { this.offsets.length = 0; this.counters.jumps++; }
    this.offsets.push(offset);
    if (this.offsets.length > OBSERVATIONS) this.offsets.shift();
    this.estimate = this.offsets.reduce((a, b) => (b > a ? b : a));
  }
  get ready(): boolean { return this.estimate !== null; }
  /** Capture's clock now, or null before the first observation. */
  now(localNs: bigint = process.hrtime.bigint()): bigint | null { return this.estimate === null ? null : localNs + this.estimate; }
  nowHostNs(): HostNs | null { const n = this.now(); return n === null ? null : formatHostNs(n); }
  /** Milliseconds from a capture host time until now (negative when it lies in the future), or null before the first observation. */
  msSince(hostNs: HostNs): number | null {
    const n = this.now(); return n === null ? null : Number(n - parseHostNs(hostNs)) / 1e6;
  }
}
