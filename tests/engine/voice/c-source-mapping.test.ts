import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { hostNsOfSample, mapBetweenViews, rawRangeOf } from './fixtures/engine-shapes.ts';
import { makeSourceRef } from './fixtures/pcm.ts';

const T = 1_000_000_000n;

function withoutWallClock<R>(action: () => R): R {
  const real = Date.now;
  Date.now = () => { throw new Error('the wall clock was used to map audio'); };
  try { return action(); } finally { Date.now = real; }
}

describe('a sample maps to host time and between views by anchors at the actual rates', () => {
  // catches: host time from the feed position and Date.now
  it('places a sample on the host clock from its anchor and its own rate', () => {
    const ref = makeSourceRef({ kind: 'remote', rate: 48000, anchorSample: 1000, anchorHostNs: T });
    assert.equal(withoutWallClock(() => hostNsOfSample(ref, 1000)), T);
    assert.equal(withoutWallClock(() => hostNsOfSample(ref, 49000)), T + 1_000_000_000n);
    const slow = makeSourceRef({ kind: 'remote', rate: 16000, anchorSample: 0, anchorHostNs: T });
    assert.equal(withoutWallClock(() => hostNsOfSample(slow, 16000)), T + 1_000_000_000n);
  });

  it('maps a sample between a 48 kHz master and its 16 kHz view within one frame', () => {
    const master = makeSourceRef({ kind: 'remote', rate: 48000, anchorSample: 0, anchorHostNs: T });
    const view = makeSourceRef({ kind: 'remote', rate: 16000, viewKind: 'converted', anchorSample: 333, anchorHostNs: T, parentViewId: master.view_id });
    assert.ok(Math.abs(withoutWallClock(() => mapBetweenViews(master, view, 48000)) - 16333) <= 1);
  });

  it('maps a 44.1 kHz capture to a 48 kHz view within one frame', () => {
    const capture = makeSourceRef({ kind: 'mic', rate: 44100, anchorSample: 0, anchorHostNs: T });
    const converted = makeSourceRef({ kind: 'mic', rate: 48000, viewKind: 'converted', anchorSample: 0, anchorHostNs: T });
    assert.ok(Math.abs(mapBetweenViews(capture, converted, 44100) - 48000) <= 1);
  });
});

describe('a seek reaches the raw recording through processing delay and host time', () => {
  // catches: the feed-position formula, or the processing delay ignored
  it('subtracts the processing delay and maps into a raw view of the same rate', () => {
    const ref = makeSourceRef({
      kind: 'mic', rate: 48000, anchorSample: 0, anchorHostNs: T, processingDelayFrames: 480,
      rawMap: { view_id: 'mic:raw:s16le:48000', sample_rate: 48000, anchor_sample: 0, anchor_ns: T.toString() },
    });
    const raw = withoutWallClock(() => rawRangeOf(ref, { first: 48000, end_exclusive: 96000 }));
    assert.ok(Math.abs(raw.first - 47520) <= 1, `first was ${raw.first}`);
    assert.ok(Math.abs(raw.end_exclusive - 95520) <= 1, `end was ${raw.end_exclusive}`);
  });

  it('maps into a raw view of another rate by host time', () => {
    const ref = makeSourceRef({
      kind: 'mic', rate: 48000, anchorSample: 0, anchorHostNs: T, processingDelayFrames: 480,
      rawMap: { view_id: 'mic:raw:s16le:44100', sample_rate: 44100, anchor_sample: 0, anchor_ns: T.toString() },
    });
    const raw = rawRangeOf(ref, { first: 48000, end_exclusive: 96000 });
    assert.ok(Math.abs(raw.first - 43659) <= 1, `first was ${raw.first}`);
    assert.ok(Math.abs(raw.end_exclusive - 87759) <= 1, `end was ${raw.end_exclusive}`);
  });
});
