import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { journalTexts, withRig } from './fixtures/rig.ts';
import { field, waitFor } from './fixtures/wait.ts';

const FLUX = { kinds: ['mic' as const], providers: { mic: 'deepgram' as const } };

describe('flux is used only when the saved preference names it', () => {
  // catches: voice setup promotes Flux
  it('uses Scribe for the microphone by default and never opens Flux', () => withRig({ kinds: ['mic'] }, async (rig) => {
    await rig.scribeSession('mic');
    assert.equal(rig.flux.sessions.length, 0);
  }));

  it('opens Flux for the microphone when the preference names it', () => withRig(FLUX, async (rig) => {
    const session = await rig.flux.waitForSession(1);
    assert.equal(rig.scribe.sessions.length, 0);
    assert.equal(session.eagerEnabled, false);
    assert.equal(session.rate, 48000);
    assert.deepEqual(rig.flux.refusals, []);
  }));
});

describe('a flux turn is one final on the speak lane', () => {
  // catches: an update is admitted, or a turn without words gets a cursor-derived time
  it('commits only the end of a turn and keeps its timing unknown when the turn carries no words', () => withRig(FLUX, async (rig) => {
    const session = await rig.flux.waitForSession(1);
    session.update('hello wor');
    session.update('hello world');
    session.endTurn('hello world');
    await waitFor(() => rig.sink.finals().length === 1, 5000, 'the final');
    assert.deepEqual(rig.sink.finalTexts(), ['hello world']);
    assert.equal(rig.sink.finalCalls()[0].lane, 'speak');
    assert.equal(field(rig.sink.finals()[0], 'timing', 'state'), 'unknown');
  }));
});

describe('a flux call end forces the open turn and closes only after it ended', () => {
  // catches: close the stream first, which ends no turn
  it('journals the last turn without handing it to the lane', () => withRig({ ...FLUX, preloadFrames: { mic: 9600 }, flux: { holdForcedEnd: true } }, async (rig) => {
    const session = await rig.flux.waitForSession(1);
    session.update('last words of the call');
    const ending = rig.path.callEnd({ mic: 9600 });
    await session.waitForControl('ForceEndTurn');
    assert.deepEqual(session.controls, ['ForceEndTurn']);
    session.forcedEnd();
    assert.match(JSON.stringify(await ending), /complete/);
    assert.deepEqual(session.controls, ['ForceEndTurn', 'CloseStream']);
    assert.deepEqual(journalTexts(rig.journal), ['last words of the call']);
    assert.deepEqual(rig.sink.finalTexts(), []);
  }));
});
