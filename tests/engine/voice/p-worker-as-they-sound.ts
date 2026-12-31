// The person listens in their language and the other side speaks that very language, by themselves or through a translator of their own.
// Failures a person meets: they wait for every phrase only to hear it said again by another voice; a phrase is heard twice, once from the
// other side and once from the voice; a phrase is lost while the sound changes over; the translation does not come back when the language
// changes; a foreign "okay" switches the translation away; the window calls it a failure.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BOTH, echo, heard, HEARING, run, saidCount, sampleNow, toldUnsaid, wait } from './fixtures/phrases.ts';
import { dispositions, startTranslating, type WorkerRig } from './fixtures/worker-rig.ts';
import { waitFor } from './fixtures/wait.ts';

type Lane = 'speak' | 'listen';
/** A phrase that begins now, is recognized as it is said, and ends as a final whose place and language are known. */
async function says(rig: WorkerRig, lane: Lane, text: string, language: string, began = sampleNow()): Promise<void> {
  rig.worker.partial(lane, { source_kind: lane === 'speak' ? 'mic' : 'remote', text, language });
  await wait(20);
  await rig.say(lane, text, { language, timing: { state: 'known', range: { first: began, end_exclusive: Math.max(began + 1, sampleNow()) } } });
}
const backs = (rig: WorkerRig): { lane: string; reason: string; cancelled_parents: unknown[] }[] => rig.capture.of('cancel_lane') as never;
const playsThemselves = (rig: WorkerRig, times = 1): Promise<void> => waitFor(() => backs(rig).length === times, 5000, 'the other side played as they sound');

describe('the other side speaks the language the person listens in', { concurrency: 4 }, () => {
  // catches: every phrase is said again by the voice, a second or two after it was heard to be understood
  it('is played as they sound, and each phrase is heard once', run({ anthropic: { script: echo } }, async (rig) => {
    await startTranslating(rig, HEARING);
    await says(rig, 'listen', 'мы можем начать прямо сейчас', 'ru');
    await playsThemselves(rig);
    assert.deepEqual(backs(rig).map((b) => [b.lane, b.reason, b.cancelled_parents]), [['listen', 'already_in_target', []]]);
    await says(rig, 'listen', 'тогда я расскажу про план', 'ru');
    await says(rig, 'listen', 'он совсем короткий', 'ru');
    await saidCount(rig, 3);
    await wait(150);
    assert.deepEqual(heard(rig, 'listen'), []);
    assert.deepEqual(toldUnsaid(rig), []);
    assert.equal(backs(rig).length, 1);
  }));
  // catches: a phrase in another language stays without a translation once the sound was changed over
  it('is translated again from the first phrase that needs it, and played as they sound after it', run({ anthropic: { script: echo } }, async (rig) => {
    await startTranslating(rig, HEARING);
    await says(rig, 'listen', 'мы можем начать прямо сейчас', 'ru');
    await playsThemselves(rig);
    await says(rig, 'listen', 'one more thing', 'en');
    await saidCount(rig, 2);
    assert.deepEqual(heard(rig, 'listen'), ['to one more thing']);
    await says(rig, 'listen', 'и ещё одно слово напоследок', 'ru');
    await playsThemselves(rig, 2);
    assert.equal(heard(rig, 'listen').at(-1), 'и ещё одно слово напоследок', 'said by the voice, because the translation sounded over it');
  }));
  // catches: a phrase the translation sounded over is taken for heard, and is lost
  it('a phrase that the translation sounded over is said by the voice', run({ anthropic: { script: echo } }, async (rig) => {
    await startTranslating(rig, HEARING);
    const before = sampleNow();
    await says(rig, 'listen', 'one more thing', 'en');
    await saidCount(rig, 1);
    await says(rig, 'listen', 'это я начал раньше', 'ru', before);
    await waitFor(() => heard(rig, 'listen').length === 2, 5000, 'the phrase said by the voice');
  }));
  // catches: the original comes back while they are in the middle of a phrase, and its beginning was never heard
  it('waits for the end of a phrase they are in the middle of', run({ anthropic: { script: echo } }, async (rig) => {
    await startTranslating(rig, HEARING);
    const before = sampleNow();
    await says(rig, 'listen', 'one more thing', 'en');
    await saidCount(rig, 1);
    await says(rig, 'listen', 'мы можем начать прямо сейчас', 'ru', before);
    rig.worker.partial('listen', { source_kind: 'remote', text: 'и потом', language: 'ru' });
    await saidCount(rig, 2);
    await wait(150);
    assert.deepEqual(backs(rig), []);
    rig.worker.phraseEmpty('listen');
    await playsThemselves(rig);
  }));
  // catches: one "okay" taken for the person's language gives the next foreign phrase to them untranslated
  it('is not decided by a word or two', run({ anthropic: { script: echo } }, async (rig) => {
    await startTranslating(rig, HEARING);
    await says(rig, 'listen', 'да конечно', 'ru');
    await says(rig, 'listen', 'one more thing', 'en');
    await says(rig, 'listen', 'хорошо', 'ru');
    await saidCount(rig, 3);
    await wait(150);
    assert.deepEqual(backs(rig), []);
  }));
  // catches: the language they spoke before the translation was turned on again decides for the one the person listens in now
  it('begins anew when the translation is turned on again', run({ anthropic: { script: echo } }, async (rig) => {
    await startTranslating(rig, HEARING);
    await says(rig, 'listen', 'мы можем начать прямо сейчас', 'ru');
    await playsThemselves(rig);
    await rig.activate('listen', 'en', 2);
    await says(rig, 'listen', 'теперь поговорим об этом', 'ru');
    await waitFor(() => heard(rig, 'listen').length === 1, 5000, 'the phrase translated');
  }));
  // catches: the rule is applied to what the other side hears, and they hear the person's own voice
  it('changes nothing on Speak', run({ anthropic: { script: echo } }, async (rig) => {
    await startTranslating(rig, BOTH);
    await says(rig, 'speak', 'we can begin right now', 'en');
    await saidCount(rig, 1);
    await says(rig, 'speak', 'and then the second one', 'en');
    await saidCount(rig, 2);
    await wait(100);
    assert.deepEqual(backs(rig), []);
    assert.equal(heard(rig, 'speak').length, 2);
    assert.equal(dispositions(rig, 'said').length, 2);
  }));
  // catches: whoever speaks the listener's language after a foreign phrase is taken for its translation, and the phrase is heard by nobody
  it('a phrase is translated although somebody else answers it in the language of the listener', run({ anthropic: { script: echo } }, async (rig) => {
    await startTranslating(rig, HEARING);
    for (const [theirs, answer] of [['one more thing about it', 'мы можем начать прямо сейчас'], ['now we speak about money', 'тогда я расскажу про план'], ['and then we go home', 'он совсем короткий сегодня вечером']]) {
      await says(rig, 'listen', theirs!, 'en');
      await says(rig, 'listen', answer!, 'ru');
    }
    await saidCount(rig, 6);
    for (const said of ['to one more thing about it', 'to now we speak about money', 'to and then we go home']) assert.equal(heard(rig, 'listen').filter((t) => t === said).length, 1, said);
  }));
  // catches: every phrase is heard twice, from the other side's app and from the voice; or, once such an app is known, a phrase it leaves out
  // is heard by nobody
  it('is not said by the voice when their own app says it, and is said when it does not', run({ anthropic: { script: echo } }, async (rig) => {
    await startTranslating(rig, HEARING);
    await rig.activate('listen', 'en', 2);
    const before = sampleNow();
    await says(rig, 'listen', 'wir gehen jetzt alle nach Hause', 'de');
    await saidCount(rig, 1);
    await says(rig, 'listen', 'to wir gehen jetzt alle nach Hause', 'en', before);
    await saidCount(rig, 2);
    await wait(900);
    await says(rig, 'listen', 'morgen reden wir weiter davon', 'de');
    await wait(300);
    await says(rig, 'listen', 'to morgen reden wir weiter davon', 'en');
    await saidCount(rig, 4);
    assert.deepEqual(heard(rig, 'listen'), ['to wir gehen jetzt alle nach Hause']);
    await says(rig, 'listen', 'das ist aber noch nicht alles', 'de');
    await waitFor(() => heard(rig, 'listen').length === 2, 9000, 'the phrase their app left out');
    assert.equal(heard(rig, 'listen')[1], 'to das ist aber noch nicht alles');
  }));
  // catches: their app is known only at the end of its phrase, and until then everything is said here too
  it('is left to their app as soon as it is heard to say the same, before its phrase has ended', run({ anthropic: { script: echo } }, async (rig) => {
    await startTranslating(rig, HEARING);
    await rig.activate('listen', 'en', 2);
    await says(rig, 'listen', 'wir gehen jetzt alle nach Hause', 'de');
    await saidCount(rig, 1);
    rig.worker.partial('listen', { source_kind: 'remote', text: 'to wir gehen jetzt alle nach Hause', language: 'en' });
    await wait(50);
    await says(rig, 'listen', 'morgen reden wir weiter davon', 'de');
    await wait(1500);
    assert.deepEqual(heard(rig, 'listen'), ['to wir gehen jetzt alle nach Hause']);
  }));
  // catches: their finished phrase is compared only with what was translated here by then, and an app that translates sooner is not known by it
  it('is left to their app that translated the first phrase sooner than it was translated here', run({ anthropic: { script: async (call) => { await wait(400); return echo(call); } } }, async (rig) => {
    await startTranslating(rig, HEARING);
    await rig.activate('listen', 'en', 2);
    await says(rig, 'listen', 'wir gehen jetzt alle nach Hause', 'de');
    await says(rig, 'listen', 'to wir gehen jetzt alle nach Hause', 'en');
    await saidCount(rig, 2);
    await says(rig, 'listen', 'morgen reden wir weiter davon', 'de');
    await wait(1500);
    assert.deepEqual(heard(rig, 'listen'), ['to wir gehen jetzt alle nach Hause']);
  }));
  // catches: the end of their app's phrase is compared only at the next word anybody says, and the last phrase of a turn is said again seconds later
  it('is left to their app whose last words come with the end of its phrase', run({ anthropic: { script: echo } }, async (rig) => {
    await startTranslating(rig, HEARING);
    await rig.activate('listen', 'en', 2);
    await says(rig, 'listen', 'wir gehen jetzt alle nach Hause', 'de');
    await saidCount(rig, 1);
    await says(rig, 'listen', 'to wir gehen jetzt alle nach Hause', 'en');
    await saidCount(rig, 2);
    await wait(900);
    await says(rig, 'listen', 'morgen reden wir weiter davon', 'de');
    await wait(300);
    rig.worker.partial('listen', { source_kind: 'remote', text: 'to morgen reden', language: 'en' });
    await wait(20);
    const began = sampleNow();
    await rig.say('listen', 'to morgen reden wir weiter davon', { language: 'en', timing: { state: 'known', range: { first: began - 1, end_exclusive: began } } });
    await wait(7000);
    assert.deepEqual(heard(rig, 'listen'), ['to wir gehen jetzt alle nach Hause']);
  }));
});
