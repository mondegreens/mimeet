import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildFinalOf, cutFinalAt, type WordFrames } from './fixtures/engine-shapes.ts';
import { makeSourceRef } from './fixtures/pcm.ts';

const REF = makeSourceRef({ kind: 'remote', rate: 48000, captureEpoch: 2 });
const WORDS: WordFrames[] = [
  { text: 'one', start_frame: 0, end_frame: 48000 },
  { text: 'two', start_frame: 48000, end_frame: 96000 },
  { text: 'three', start_frame: 96000, end_frame: 144000 },
];

function finalWith(timing: unknown) {
  return buildFinalOf({
    id: { call_id: 'call-1', source_kind: 'remote', source_generation: 1, provider_session: 'session-1', provider_segment_index: 0 },
    text: 'one two three', ref: REF, timing, language: { state: 'unknown' }, provider: 'elevenlabs', ownerId: 'owner-1', commitCause: 'turn_prediction',
  });
}

function cutAt(sample: number, epoch = 2) {
  return { lane: 'listen', target_generation: 1, source_kind: 'remote', capture_epoch: epoch, processing_generation: 1, cut_sample: sample, host_ns: '1000000000', requested_target: 'en', control_id: 'control-1' };
}

const KNOWN = { state: 'known', range: { first: 0, end_exclusive: 144000 } };

describe('a cut keeps the straddling word once and excludes words already heard', () => {
  // catches: fifty percent overlap rule
  it('starts the text at the word that ends after a cut inside a word', () => {
    const outcome = cutFinalAt(finalWith(KNOWN), WORDS, cutAt(60000));
    assert.equal(outcome.text, 'two three');
  });

  it('treats a word ending exactly at the cut as already heard', () => {
    assert.equal(cutFinalAt(finalWith(KNOWN), WORDS, cutAt(96000)).text, 'three');
  });

  it('keeps the whole text when the cut is before every word and nothing when it is after every word', () => {
    assert.equal(cutFinalAt(finalWith(KNOWN), WORDS, cutAt(0)).text, 'one two three');
    assert.equal(cutFinalAt(finalWith(KNOWN), WORDS, cutAt(144000)).text, '');
  });

  it('compares epochs before samples', () => {
    assert.equal(cutFinalAt(finalWith(KNOWN), WORDS, cutAt(10, 3)).text, '');
    assert.equal(cutFinalAt(finalWith(KNOWN), WORDS, cutAt(10_000_000, 1)).text, 'one two three');
  });
});

describe('a cut waits for timing it needs and never guesses', () => {
  it('waits while timing is pending', () => {
    assert.equal(cutFinalAt(finalWith({ state: 'pending' }), null, cutAt(60000)).kind, 'pending');
  });

  // catches: unknown timing retired unspoken
  it('translates the whole final when timing will never come and says it may have been heard', () => {
    const outcome = cutFinalAt(finalWith({ state: 'unknown' }), null, cutAt(60000));
    assert.equal(outcome.kind, 'whole_unknown_timing');
    assert.equal(outcome.possiblyHeard, true);
    assert.equal(outcome.text, 'one two three');
  });
});
