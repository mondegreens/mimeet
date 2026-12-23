// One source's coverage: every retained interval of the current capture epoch is in exactly one state. Submitted audio is never
// recognized coverage; only a durable committed final, or silence its session answered with no words, moves an interval to committed,
// and the resume cursor never passes an interval that is not committed (or surfaced as a gap). Adjacent intervals of one state merge, so the record stays bounded.
import type { CoverageSnapshot, CoverageState, SampleRange } from './interfaces.ts';

type Interval = { range: SampleRange; state: CoverageState };
/** States after which an interval needs nothing more from the source path. */
const SETTLED: ReadonlySet<CoverageState> = new Set(['committed', 'admitted', 'leased', 'rendered', 'uncertain', 'conflicting']);
/** States an interval moves through; a later report of an earlier state never moves it back. */
const ORDER: Readonly<Record<CoverageState, number>> = { captured: 0, submitted: 1, alignment_pending: 2, committed: 3, conflicting: 3,
  uncertain: 3, admitted: 4, leased: 5, rendered: 6 };

export class Coverage {
  private intervals: Interval[] = [];
  captureEpoch: number;
  viewId: string;
  private readonly maxIntervals: number;
  constructor(captureEpoch: number, viewId: string, maxIntervals: number) { this.captureEpoch = captureEpoch; this.viewId = viewId; this.maxIntervals = maxIntervals; }
  static restore(s: CoverageSnapshot, maxIntervals: number): Coverage {
    const c = new Coverage(s.capture_epoch, s.view_id, maxIntervals);
    c.intervals = s.intervals.map((i) => ({ range: { ...i.range }, state: i.state }));
    return c;
  }
  snapshot(): CoverageSnapshot { return { capture_epoch: this.captureEpoch, view_id: this.viewId, intervals: this.intervals.map((i) => ({ range: { ...i.range }, state: i.state })) }; }
  /** A new epoch or view starts a new record; the old one's unsettled intervals are returned for the caller to surface. */
  reset(captureEpoch: number, viewId: string): Interval[] {
    const open = this.intervals.filter((i) => !SETTLED.has(i.state));
    this.intervals = []; this.captureEpoch = captureEpoch; this.viewId = viewId;
    return open;
  }
  /** Marks `range` with `state`, never moving an interval to an earlier state. */
  mark(range: SampleRange, state: CoverageState): void {
    if (range.end_exclusive <= range.first) return;
    const out: Interval[] = [];
    for (const i of this.intervals) {
      if (i.range.end_exclusive <= range.first || i.range.first >= range.end_exclusive) { out.push(i); continue; }
      if (i.range.first < range.first) out.push({ range: { first: i.range.first, end_exclusive: range.first }, state: i.state });
      const lo = Math.max(i.range.first, range.first), hi = Math.min(i.range.end_exclusive, range.end_exclusive);
      out.push({ range: { first: lo, end_exclusive: hi }, state: ORDER[state] >= ORDER[i.state] ? state : i.state });
      if (i.range.end_exclusive > range.end_exclusive) out.push({ range: { first: range.end_exclusive, end_exclusive: i.range.end_exclusive }, state: i.state });
    }
    // parts of `range` not yet covered by any interval
    let at = range.first;
    for (const i of [...out].filter((x) => x.range.end_exclusive > range.first && x.range.first < range.end_exclusive).sort((a, b) => a.range.first - b.range.first)) {
      if (i.range.first > at) out.push({ range: { first: at, end_exclusive: i.range.first }, state });
      at = Math.max(at, i.range.end_exclusive);
    }
    if (at < range.end_exclusive) out.push({ range: { first: at, end_exclusive: range.end_exclusive }, state });
    // a mark the bound refuses leaves the record as it was
    this.intervals = this.compacted(merge(out.sort((a, b) => a.range.first - b.range.first)));
  }
  /** The first sample not yet settled: where a restarted reader resumes so no uncommitted input is skipped. */
  resumeSample(fallback: number): number {
    for (const i of this.intervals) if (!SETTLED.has(i.state)) return i.range.first;
    return this.intervals.at(-1)?.range.end_exclusive ?? fallback;
  }
  /** The unsettled intervals that ended before `sample`. */
  openBefore(sample: number): SampleRange[] {
    return this.intervals.filter((i) => !SETTLED.has(i.state) && i.range.end_exclusive <= sample).map((i) => ({ ...i.range }));
  }
  stateAt(sample: number): CoverageState | null {
    return this.intervals.find((i) => sample >= i.range.first && sample < i.range.end_exclusive)?.state ?? null;
  }
  /** Intervals in `state` within `range`. */
  within(range: SampleRange, state: CoverageState): SampleRange[] {
    return this.intervals.filter((i) => i.state === state && i.range.first < range.end_exclusive && i.range.end_exclusive > range.first)
      .map((i) => ({ first: Math.max(i.range.first, range.first), end_exclusive: Math.min(i.range.end_exclusive, range.end_exclusive) }));
  }
  get size(): number { return this.intervals.length; }
  /** The list within the bound: settled intervals before the first unsettled one merge into one committed record; when that is not
   *  enough, `pending_bound_reached`. */
  private compacted(list: Interval[]): Interval[] {
    if (list.length <= this.maxIntervals) return list;
    const firstOpen = list.findIndex((i) => !SETTLED.has(i.state));
    const head = firstOpen < 0 ? list.length - 1 : firstOpen;
    if (head < 2) throw new Error('pending_bound_reached');
    const merged: Interval = { range: { first: list[0]!.range.first, end_exclusive: list[head - 1]!.range.end_exclusive }, state: 'committed' };
    const out = [merged, ...list.slice(head)];
    if (out.length > this.maxIntervals) throw new Error('pending_bound_reached');
    return out;
  }
}
function merge(list: Interval[]): Interval[] {
  const out: Interval[] = [];
  for (const i of list) {
    const last = out.at(-1);
    if (last && last.state === i.state && last.range.end_exclusive === i.range.first) last.range = { first: last.range.first, end_exclusive: i.range.end_exclusive };
    else out.push({ range: { ...i.range }, state: i.state });
  }
  return out;
}
