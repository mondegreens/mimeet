import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { withRig } from './fixtures/rig.ts';
import { quietFor, waitFor } from './fixtures/wait.ts';

const MIC = { kinds: ['mic' as const] };
const MASKED_FRAMES = 14400;

describe('a held command interval is invisible to the call transcript', () => {
  // catches: the masked interval is skipped, which lets the service close the session after silence
  it('keeps streaming the masked zeros to the call recognizer and opens no second recognizer', () => withRig(MIC, async (rig) => {
    const session = await rig.scribeSession('mic');
    rig.write('mic', 9600);
    await session.waitForChunks(2);
    const ring = rig.rings.mic!;
    ring.setCommandMaskGeneration(1);
    ring.appendSilence(MASKED_FRAMES);
    ring.setCommandMaskGeneration(2);
    rig.write('mic', 4800);
    await session.waitForChunks(2 + 3 + 1);
    const zeros = session.chunks.slice(2, 5);
    assert.ok(zeros.every((chunk) => chunk.bytes.length === 9600 && chunk.bytes.every((byte) => byte === 0)), 'the masked interval did not reach the recognizer as zeros');
    assert.equal(rig.scribe.sessions.length, 1);
    assert.equal(rig.soniox.streams.length, 0);
    assert.equal(rig.flux.sessions.length, 0);
    assert.deepEqual(rig.scribe.refusals, []);
  }));

  // catches: command text published into the canonical outboxes
  it('never turns a command into a final, a source event or an admission', () => withRig(MIC, async (rig) => {
    const session = await rig.scribeSession('mic');
    const ring = rig.rings.mic!;
    ring.setCommandMaskGeneration(1);
    ring.appendSilence(MASKED_FRAMES);
    ring.setCommandMaskGeneration(2);
    await session.waitForChunks(3);
    session.partial('call the next speaker');
    rig.write('mic', 4800);
    session.commit('and then we continue');
    await waitFor(() => rig.sink.finals().length === 1, 5000, 'the spoken final after the interval');
    await quietFor(200);
    assert.deepEqual(rig.sink.finalTexts(), ['and then we continue']);
    assert.equal(rig.journal.allEvents().some((event) => /command/i.test(event.kind)), false);
    assert.equal(JSON.stringify(rig.journal.allEvents()).includes('next speaker'), false);
    assert.equal(rig.sink.of('metadata').length, 0);
  }));
});
