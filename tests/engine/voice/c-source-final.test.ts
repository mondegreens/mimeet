import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildFinalOf, iface, textConflicts } from './fixtures/engine-shapes.ts';
import { makeSourceRef } from './fixtures/pcm.ts';
import { field } from './fixtures/wait.ts';

const ID = { call_id: 'call-1', source_kind: 'remote', source_generation: 1, provider_session: 'session-1', provider_segment_index: 4 };

function build(text: string, timing: unknown, vendorCode = 'sr-Cyrl') {
  return buildFinalOf({
    id: ID, text, ref: makeSourceRef({ kind: 'remote', rate: 48000 }), timing, language: { state: 'known', vendor_code: vendorCode },
    provider: 'elevenlabs', ownerId: 'owner-1', commitCause: 'turn_prediction',
  });
}

describe('a final is built from provider identity and keeps its text and timing as given', () => {
  // catches: event id derived from text
  it('derives the durable event id from the provider identity', () => {
    const final = build('yes', { state: 'pending' });
    assert.equal(final.source_event_id, `final:${iface.finalKey(ID)}`);
    assert.equal(build('no', { state: 'pending' }).source_event_id, final.source_event_id);
  });

  it('keeps the committed text exactly, including surrounding spaces and case', () => {
    assert.equal(build(' Yes. ', { state: 'pending' }).immutable_text, ' Yes. ');
  });

  // catches: timing filled in from a cursor
  it('keeps unknown and pending timing as given and never invents a range', () => {
    assert.deepEqual(build('hi', { state: 'unknown' }).timing, { state: 'unknown' });
    assert.deepEqual(build('hi', { state: 'pending' }).timing, { state: 'pending' });
    const known = { state: 'known', range: { first: 100, end_exclusive: 4900 } };
    assert.deepEqual(build('hi', known).timing, known);
  });

  // catches: the vendor's tag is stored by its base, or the vendor's own code is replaced
  it('keeps the full language tag next to the vendor code and the provider and owner', () => {
    const final = build('hi', { state: 'unknown' });
    assert.deepEqual(final.language, { state: 'known', bcp47: 'sr-Cyrl', vendor_code: 'sr-Cyrl' });
    assert.deepEqual(build('hi', { state: 'unknown' }, 'srp').language, { state: 'known', bcp47: 'sr', vendor_code: 'srp' });
    assert.deepEqual(build('hi', { state: 'unknown' }, 'tgl').language, { state: 'known', bcp47: 'tl', vendor_code: 'tgl' });
    assert.equal(final.provider, 'elevenlabs');
    assert.equal(final.owner_id, 'owner-1');
    assert.equal(field(final, 'source_ref', 'sample_rate'), 48000);
  });
});

describe('text conflicts compare meaning, not encoding', () => {
  // catches: byte comparison raises a conflict for a recomposed letter
  it('treats the same text in another Unicode composition as equal', () => {
    assert.equal(textConflicts('caf\u00e9', 'cafe\u0301'), false);
  });

  it('ignores differences in white space only', () => {
    assert.equal(textConflicts('we  meet\tat three', 'we meet at three'), false);
  });

  it('flags different words', () => {
    assert.equal(textConflicts('we meet at three', 'we meet at four'), true);
    assert.equal(textConflicts('yes', 'yes please'), true);
  });
});
