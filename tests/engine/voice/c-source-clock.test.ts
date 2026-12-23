import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { makeClock } from './fixtures/engine-shapes.ts';

const MS = 1_000_000n;

describe('capture clock maps this process onto the capture clock', () => {
  it('has no time before the first observation', () => {
    const clock = makeClock(500);
    assert.equal(clock.ready, false);
    assert.equal(clock.nowHostNs(), null);
  });

  // catches: offset taken from the latest observation instead of the maximum
  it('uses the largest offset seen over the window', () => {
    const clock = makeClock(500);
    clock.observe(1000n * MS, 100n * MS);
    clock.observe(1105n * MS, 200n * MS);
    clock.observe(1203n * MS, 300n * MS);
    assert.equal(clock.ready, true);
    assert.equal(clock.now(400n * MS), 1305n * MS);
  });

  it('measures the age of a host time in milliseconds', () => {
    const clock = makeClock(500);
    clock.observe(5000n * MS, 1000n * MS);
    const now = clock.nowHostNs() as bigint;
    const age = clock.msSince(now - 250n * MS);
    assert.ok(age >= 250 && age < 1000, `age was ${age}`);
  });

  // catches: the window is never reset after the machine sleeps
  it('starts a new window when an observation falls far below the estimate', () => {
    const clock = makeClock(500);
    clock.observe(1000n * MS, 100n * MS);
    clock.observe(10_000n * MS, 9_000n * MS);
    assert.equal(clock.now(9_100n * MS), 10_100n * MS);
    clock.observe(20_000n * MS, 25_000n * MS);
    assert.equal(clock.now(25_100n * MS), 20_100n * MS);
  });

  it('keeps the estimate when a lower observation is within the tolerance', () => {
    const clock = makeClock(500);
    clock.observe(1000n * MS, 100n * MS);
    clock.observe(1100n * MS, 300n * MS);
    assert.equal(clock.now(500n * MS), 1400n * MS);
  });
});
