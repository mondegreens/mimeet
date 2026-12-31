// The translation prepared while a phrase is still open. Failures a person meets: the translation starts only after the recognizer
// has closed the phrase, so every reply is late by a whole translation; words that were never said are spoken because the draft
// changed; a phrase is said twice, or paid for again and again while someone speaks. Phrases interpreted while they are still being
// said are p-worker-along.ts; here that is off.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BOTH, echo, heard, HEARING, phrase, run, saidCount, wait } from './fixtures/phrases.ts';
import { startTranslating, type WorkerRig } from './fixtures/worker-rig.ts';
import { waitFor } from './fixtures/wait.ts';

const SLOW_MS = 400;
const slowly = async (call: Parameters<typeof echo>[0]) => { await wait(SLOW_MS); return echo(call); };
const AHEAD = { 'voice.translate_ahead_ms': 60, 'voice.along_words': 0 };
const draft = (rig: WorkerRig, text: string, lane: 'speak' | 'listen' = 'listen', language: string | null = null): void =>
  rig.worker.partial(lane, { source_kind: lane === 'speak' ? 'mic' : 'remote', text, language });
const sources = (rig: WorkerRig): string[] => rig.anthropic.calls.map((call) => call.source ?? '');

describe('a phrase whose draft stood still', { concurrency: 8 }, () => {
  // catches: the translation starts at the final
  it('is spoken as soon as it is final, from one translation', run({ anthropic: { script: slowly }, tunables: AHEAD }, async (rig) => {
    await startTranslating(rig, HEARING);
    draft(rig, 'We can start');
    draft(rig, 'We can start on Monday');
    await wait(60 + SLOW_MS + 100);
    assert.deepEqual(rig.dialogue.textsSent(), [], 'a draft was given to the voice');
    const at = Date.now();
    await phrase(rig, 'listen', 'We can start on Monday.');
    await waitFor(() => rig.dialogue.textsSent().length > 0, 3000, 'the voice');
    assert.ok(Date.now() - at < SLOW_MS / 2, `the voice got the text ${Date.now() - at} ms after the final`);
    await saidCount(rig, 1);
    assert.deepEqual(heard(rig, 'listen'), ['to We can start on Monday']);
    assert.equal(rig.anthropic.calls.length, 1);
  }));

  // catches: the translation waits for the text to stand still although the speaker has already paused
  it('is prepared from the first moment of the pause, once', run({ anthropic: { script: slowly }, tunables: { 'voice.translate_ahead_ms': 5000 } }, async (rig) => {
    await startTranslating(rig, HEARING);
    draft(rig, 'We can start');
    rig.worker.paused('listen', 'We can start', null);
    rig.worker.paused('listen', 'We can start', null);
    await wait(SLOW_MS + 100);
    assert.deepEqual(sources(rig), ['We can start']);
    assert.deepEqual(rig.dialogue.textsSent(), [], 'a draft was given to the voice');
    await phrase(rig, 'listen', 'We can start');
    await saidCount(rig, 1);
    assert.equal(rig.anthropic.calls.length, 1);
  }));

  // catches: any prepared translation is used, whatever the final says
  for (const [was, is] of [['He agreed', 'He agreed not to'], ['We are done', 'We are done?'], ['It costs 1.5', 'It costs 15']] as const) {
    it(`and then read "${is}" is translated anew, and the draft is never heard`, run({ anthropic: { script: slowly }, tunables: AHEAD }, async (rig) => {
      await startTranslating(rig, HEARING);
      draft(rig, was);
      await wait(60 + SLOW_MS + 100);
      await phrase(rig, 'listen', is);
      await saidCount(rig, 1);
      assert.deepEqual(heard(rig, 'listen'), [`to ${is}`]);
      assert.deepEqual(sources(rig), [was, is]);
    }));
  }

  // catches: a failed preparation is taken for the phrase's own failure
  it('is translated anew when preparing it failed', () => {
    let refused = true;
    return run({ anthropic: { script: (call) => (refused ? { kind: 'refusal' } : echo(call)) }, tunables: AHEAD }, async (rig) => {
      await startTranslating(rig, HEARING);
      draft(rig, 'one two');
      await waitFor(() => rig.anthropic.calls.length === 2, 3000, 'both tries of the preparation');
      await wait(50);
      refused = false;
      await phrase(rig, 'listen', 'one two');
      await saidCount(rig, 1);
      assert.deepEqual(heard(rig, 'listen'), ['to one two']);
    })();
  });

  // catches: every new draft of a phrase starts a translation
  // the drafts come over a longer time than the text has to stand still, and each far sooner, so a busy machine does not make it stand
  it('costs nothing while the text is still changing', run({ anthropic: { script: slowly }, tunables: { ...AHEAD, 'voice.translate_ahead_ms': 200 } }, async (rig) => {
    await startTranslating(rig, HEARING);
    let text = 'word';
    for (let i = 0; i < 20; i++) { text += ' word'; draft(rig, text); await wait(15); }
    assert.equal(rig.anthropic.calls.length, 0);
  }));

  it('in the language it would be translated into is not translated', run({ anthropic: { script: echo }, tunables: AHEAD }, async (rig) => {
    await startTranslating(rig, HEARING);
    draft(rig, 'уже по-русски', 'listen', 'ru');
    await wait(200);
    assert.equal(rig.anthropic.calls.length, 0);
  }));

  it('on both sides at once prepares each for its own side', run({ anthropic: { script: slowly }, tunables: AHEAD }, async (rig) => {
    await startTranslating(rig, BOTH);
    draft(rig, 'left side', 'speak');
    draft(rig, 'right side', 'listen');
    await wait(60 + SLOW_MS + 100);
    await Promise.all([phrase(rig, 'speak', 'left side'), phrase(rig, 'listen', 'right side')]);
    await saidCount(rig, 2);
    assert.deepEqual(heard(rig, 'speak'), ['to left side']);
    assert.deepEqual(heard(rig, 'listen'), ['to right side']);
    assert.equal(rig.anthropic.calls.length, 2);
  }));
});
