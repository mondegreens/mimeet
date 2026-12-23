import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { makeCoverage, restoreCoverage, type CoverageState } from './fixtures/engine-shapes.ts';
import { reasonOf } from './fixtures/wait.ts';

const VIEW = 'remote:processed:s16le:48000';
const range = (first: number, end: number) => ({ first, end_exclusive: end });

function statesOf(coverage: ReturnType<typeof makeCoverage>): [number, number, CoverageState][] {
  return coverage.snapshot().intervals.map((entry) => [entry.range.first, entry.range.end_exclusive, entry.state]);
}

describe('coverage keeps every sample in exactly one state', () => {
  // catches: submitted treated as committed
  it('does not count submitted audio as recognized when choosing where to resume', () => {
    const coverage = makeCoverage(1, VIEW, 64);
    coverage.mark(range(0, 4800), 'submitted');
    coverage.mark(range(4800, 9600), 'submitted');
    assert.equal(coverage.resumeSample(9600), 0);
    coverage.mark(range(0, 4800), 'committed');
    assert.equal(coverage.resumeSample(9600), 4800);
    coverage.mark(range(4800, 9600), 'committed');
    assert.equal(coverage.resumeSample(9600), 9600);
  });

  // catches: a scalar cursor skipping an earlier pending final
  // catches: a new epoch forgets the old epoch's unrecognized audio, so the words lost there are never surfaced as a gap
  it('returns the old epoch\'s unsettled audio when a new epoch starts, and not its committed audio', () => {
    const coverage = makeCoverage(1, VIEW, 64);
    coverage.mark(range(0, 4800), 'committed');
    coverage.mark(range(4800, 9600), 'submitted');
    const open = (coverage as unknown as { reset(epoch: number, view: string): { range: { first: number; end_exclusive: number }; state: string }[] }).reset(2, VIEW);
    assert.deepEqual(open.map((i) => [i.range.first, i.range.end_exclusive, i.state]), [[4800, 9600, 'submitted']]);
  });

  // catches: audio no session can be given any more keeps the lane's reading place at the start of the call
  it('names the open audio that ended before a sample, and nothing finished or still going on', () => {
    const coverage = makeCoverage(1, VIEW, 64);
    coverage.mark(range(0, 100), 'captured');
    coverage.mark(range(100, 200), 'committed');
    coverage.mark(range(200, 300), 'submitted');
    coverage.mark(range(300, 500), 'alignment_pending');
    assert.deepEqual((coverage as unknown as { openBefore(sample: number): unknown }).openBefore(400), [range(0, 100), range(200, 300)]);
  });

  it('resumes at an earlier alignment-pending interval even when later audio is committed', () => {
    const coverage = makeCoverage(1, VIEW, 64);
    coverage.mark(range(0, 4800), 'alignment_pending');
    coverage.mark(range(4800, 9600), 'committed');
    assert.equal(coverage.resumeSample(9600), 0);
  });

  it('splits an interval where a later mark covers part of it and keeps intervals disjoint', () => {
    const coverage = makeCoverage(1, VIEW, 64);
    coverage.mark(range(0, 100), 'submitted');
    coverage.mark(range(50, 150), 'committed');
    assert.deepEqual(statesOf(coverage), [[0, 50, 'submitted'], [50, 150, 'committed']]);
  });

  it('never moves a sample back to an earlier state', () => {
    const coverage = makeCoverage(1, VIEW, 64);
    coverage.mark(range(0, 100), 'admitted');
    coverage.mark(range(0, 100), 'submitted');
    coverage.mark(range(20, 40), 'committed');
    assert.deepEqual(statesOf(coverage), [[0, 100, 'admitted']]);
  });

  it('merges neighbouring settled intervals of the same state and keeps unsettled ones apart', () => {
    const coverage = makeCoverage(1, VIEW, 64);
    for (let i = 0; i < 10; i++) coverage.mark(range(i * 100, i * 100 + 100), 'committed');
    assert.deepEqual(statesOf(coverage), [[0, 1000, 'committed']]);
    const pending = makeCoverage(1, VIEW, 64);
    pending.mark(range(0, 100), 'submitted');
    pending.mark(range(100, 200), 'submitted');
    assert.equal(pending.snapshot().intervals.every((entry) => entry.state === 'submitted'), true);
  });

  // catches: an uncertain interval reported as rendered
  it('keeps an uncertain interval visible as uncertain', () => {
    const coverage = makeCoverage(1, VIEW, 64);
    coverage.mark(range(0, 480), 'uncertain');
    assert.deepEqual(statesOf(coverage), [[0, 480, 'uncertain']]);
  });
});

describe('coverage survives a restart and stays bounded', () => {
  it('restores the same intervals, epoch and view from its snapshot', () => {
    const coverage = makeCoverage(3, VIEW, 64);
    coverage.mark(range(0, 4800), 'committed');
    coverage.mark(range(4800, 9600), 'alignment_pending');
    const snapshot = JSON.parse(JSON.stringify(coverage.snapshot()));
    const restored = restoreCoverage(snapshot, 64);
    assert.equal(restored.snapshot().capture_epoch, 3);
    assert.equal(restored.snapshot().view_id, VIEW);
    assert.deepEqual(statesOf(restored), statesOf(coverage));
    assert.equal(restored.resumeSample(9600), 4800);
  });

  it('forgets everything on reset', () => {
    const coverage = makeCoverage(1, VIEW, 64);
    coverage.mark(range(0, 100), 'committed');
    coverage.reset();
    assert.deepEqual(coverage.snapshot().intervals, []);
  });

  // catches: an unbounded map
  it('refuses to track more unsettled intervals than its bound and says so', () => {
    const coverage = makeCoverage(1, VIEW, 4);
    for (let i = 0; i < 4; i++) coverage.mark(range(i * 20, i * 20 + 10), 'submitted');
    assert.throws(() => coverage.mark(range(100, 110), 'submitted'), (error: unknown) => reasonOf(error) === 'pending_bound_reached');
    assert.equal(coverage.snapshot().intervals.length, 4);
  });
});
