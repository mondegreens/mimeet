// The voice keeps the pace of the person it speaks for. Failures a person meets: a translation longer than the speech falls further
// behind with every phrase; the voice races because much is waiting; the speed changes in the middle of a phrase.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SpeakingPace } from '../../../engine/src/voice/speaking-pace.ts';
import { echo, HEARING, phrase, run, saidCount } from './fixtures/phrases.ts';
import { SAMPLE_RATE, startTranslating, type WorkerRig } from './fixtures/worker-rig.ts';

/** Each phrase below is spoken for a quarter of a second a word; its translation is "to " and the same words. */
const WORDS = 'aa bb cc dd ee ff gg hh ii jj kk ll mm', SPOKEN_FRAMES = 13 * SAMPLE_RATE / 4, VOICED_CHARS = `to ${WORDS}`.length;
const voiceLongerBy = (ratio: number) => ({ anthropic: { script: echo }, dialogue: { framesPerChar: Math.round(SPOKEN_FRAMES * ratio / VOICED_CHARS) } });
/** The speeds of the lane's phrases in order; every block of one phrase must carry the same. */
function speeds(rig: WorkerRig): number[] {
  const of = new Map<string, number>();
  for (const m of rig.capture.of('pcm_block')) {
    const id = String(m.block.parent_id), speed = Number(m.speed ?? 1);
    assert.equal(of.get(id) ?? speed, speed, 'the speed changed inside a phrase');
    of.set(id, speed);
  }
  return [...of.values()];
}
const three = async (rig: WorkerRig) => { await startTranslating(rig, HEARING); for (let i = 1; i <= 3; i++) { await phrase(rig, 'listen', WORDS); await saidCount(rig, i); } };

describe('the voice keeps the pace of the one who speaks', { concurrency: 6 }, () => {
  // catches: every phrase is played at the voice's own pace
  it('is sped up by as much as its phrases run longer', run(voiceLongerBy(1.1), async (rig) => { await three(rig); assert.deepEqual(speeds(rig).slice(1), [1.1, 1.1]); }));
  // catches: the voice begins at its own slow pace, and what is said after it waits
  it('does not begin slowly', run(voiceLongerBy(1.5), async (rig) => { await three(rig); assert.equal(speeds(rig)[0], 1.2); }));
  // catches: no upper bound
  it('is never sped up past ordinary speech', run(voiceLongerBy(2), async (rig) => { await three(rig); assert.deepEqual(speeds(rig), [1.2, 1.2, 1.2]); }));
  it('is never slower than its own pace', run(voiceLongerBy(0.7), async (rig) => { await three(rig); assert.deepEqual(speeds(rig), [1.2, 1, 1]); }));
  it('leaves a speed the person chose', run({ ...voiceLongerBy(1.5), config: { voice_out: { speed: 0.9 } } }, async (rig) => {
    await three(rig);
    assert.ok(rig.capture.of('pcm_block').every((m) => m.speed === undefined), 'capture was told another speed');
  }));
  // catches: a full queue makes the voice faster
  it('does not depend on how much is waiting', run({ ...voiceLongerBy(1), autoRender: false }, async (rig) => {
    await startTranslating(rig, HEARING);
    for (let i = 0; i < 6; i++) await phrase(rig, 'listen', WORDS);
    await rig.waitForParents(6);
    const all = speeds(rig);
    // a phrase may begin before the sound of the first one is complete, so only the last ones surely know the pace
    assert.ok(all.every((s, i) => s <= (all[i - 1] ?? 1.2)), `the voice was sped up while phrases waited: ${all}`);
    assert.deepEqual(all.slice(3), [1, 1, 1]);
  }));
  // catches: a pace learned before is forgotten when translation is turned on again; the first phrases after each
  // switch then play slowly and everything said meanwhile waits behind them
  it('keeps the pace after translation was turned off and on, and into another language', run(voiceLongerBy(1.1), async (rig) => {
    await three(rig);
    for (const [i, target] of [HEARING.listen, 'uk'].entries()) {
      await rig.worker.laneStop({ control_id: `stop-${i}`, lane: 'listen', mode: 'original' });
      await rig.activate('listen', target, 2 + i);
      await phrase(rig, 'listen', WORDS);
      await saidCount(rig, 4 + i);
    }
    assert.deepEqual(speeds(rig), [1.2, 1.1, 1.1, 1.1, 1.1]);
  }));
  it('needs enough speech to judge', () => {
    const pace = new SpeakingPace(() => 1.2);
    pace.note(1000, 1000);
    assert.equal(pace.speed(), 1.2);
    pace.note(4000, 4000);
    assert.equal(pace.speed(), 1);
    assert.equal(new SpeakingPace(() => 1).speed(), 1);
  });
});
