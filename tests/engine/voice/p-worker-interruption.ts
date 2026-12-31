// The other side begins to speak while the person's translated voice sounds to them. Failures a person meets: the voice talks on over the
// one who interrupts, at full volume until their words are recognized; it stops for a cough, a "yes" or its own echo from their loudspeaker;
// it stays quiet or silent long after they are done; a noisy room keeps lowering it; two Mimeets facing each other give way in turns and
// neither is heard; the translation the person listens to talks on over their own question.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Interruption } from '../../../engine/src/voice/interruption.ts';
import type { Speaker } from '../../../engine/src/voice/who-speaks.ts';
import { interpret } from './fixtures/interpreter.ts';
import { BOTH, phrase, run, saidCount, wait } from './fixtures/phrases.ts';
import { startTranslating, type WorkerRig } from './fixtures/worker-rig.ts';
import { waitFor } from './fixtures/wait.ts';

/** The voice sounds from 0 on; every step is given its time, so nothing here waits. */
class Talk {
  readonly holds: { at: number; until: number }[] = [];
  readonly low: { at: number; ms: number }[] = [];
  private now = 0;
  private readonly rule = new Interruption({ hold: (ms) => { this.holds.push({ at: this.now, until: this.now + ms }); }, lower: (ms) => { this.low.push({ at: this.now, ms }); } });
  private readonly voice: string;
  constructor(voice = 'WIR HABEN DAS GANZE TEAM GETROFFEN') { this.voice = voice; }
  get heldUntil(): number { return this.holds.at(-1)?.until ?? 0; }
  /** The voice sounds until `to`, except while it is held, and capture tells of it each 100 ms. */
  sounds(to: number): this { for (; this.now < to; this.now += 100) if (this.now >= this.heldUntil) this.rule.sounded(this.now); return this; }
  quiet(to: number): this { this.now = to; return this; }
  says(text: string, voice = this.voice, speaker: Speaker = null): this { this.rule.heard(text, voice, this.now, speaker); return this; }
  translation(text: string): this { return this.says(text, this.voice, 'translation'); }
  ends(): this { this.rule.phraseEnded(); return this; }
  sound(): this { this.rule.soundBegan(this.now); return this; }
  soundOver(): this { this.rule.soundEnded(this.now); return this; }
  speech(): this { this.rule.speechBegan(this.now); return this; }
  silence(): this { this.rule.speechEnded(this.now); return this; }
  detectorGone(): this { this.rule.detectorLost(); return this; }
}

describe('when the voice gives way', () => {
  // catches: nobody ever waits
  it('stops at the third word, and a little longer with every new one', () => {
    const t = new Talk().sounds(1000).says('wait').sounds(1300).says('wait a');
    assert.equal(t.holds.length, 0);
    t.sounds(1600).says('wait a moment').sounds(1900).says('wait a moment please');
    assert.deepEqual(t.holds, [{ at: 1600, until: 2600 }, { at: 1900, until: 2900 }]);
  });
  // catches: somebody who pauses near the end of the longest hold and speaks on asks for one that is over already, which the recorder refuses
  it('never asks for a hold that has ended already', () => {
    const t = new Talk().sounds(1000).says('wait').sounds(1300).says('wait a').sounds(1600).says('wait a moment');
    for (let at = 2100, words = 'wait a moment'; at <= 7000; at += 500) t.quiet(at).says(words += ' please');
    t.quiet(7100).soundOver().quiet(7700).speech();
    assert.equal(t.holds[0]!.at, 1600);
    assert.deepEqual(t.holds.filter((h) => h.until < h.at), []);
  });
  // catches: every changed letter of an answer stops the voice
  it('does not stop for a word or two', () => {
    assert.deepEqual(new Talk().sounds(1000).says('yes').sounds(1200).says('yes, sure').ends().sounds(2000).says('okay').holds, []);
  });
  // catches: the voice hears itself from the other side's loudspeaker and stops
  it('does not stop for its own echo', () => {
    assert.deepEqual(new Talk().sounds(1000).says('Haben das ganze Team').sounds(1300).says('Haben das ganze Team getroffen').holds, []);
  });
  // catches: a voice that begins over somebody who already speaks is taken for interrupted, and falls behind for nothing
  it('does not stop when it began over somebody speaking', () => {
    const t = new Talk().says('so what I think');
    assert.deepEqual(t.sounds(1000).says('so what I think is this').holds, []);
  });
  // catches: a long speech comes in phrases without a pause, each taken for a new interruption, and the person cannot get a word in
  it('does not stop for the next phrase of somebody who never paused', () => {
    const t = new Talk().says('so what I think').sounds(400).says('so what I think is this').ends().sounds(800).says('and').sounds(1100).says('and then we go on');
    assert.deepEqual(t.holds, []);
  });
  // catches: every phrase of the voice begins anew, so whoever speaks up in the pause before it is talked over to the end
  it('stops for somebody who began in the short pause between two of its phrases', () => {
    const t = new Talk().sounds(2000).quiet(3500).says('but').sounds(4000).says('but wait a moment');
    assert.deepEqual(t.holds, [{ at: 4000, until: 5000 }]);
  });
  // catches: only one long piece of speech counts, and somebody who looks for words, or speaks slowly, is talked over to the end
  it('stops for somebody who speaks in short pieces', () => {
    const t = new Talk().sounds(1000);
    for (const [i, words] of ['wait', 'wait please', 'wait please I meant'].entries()) {
      const at = 1000 + i * 1400;
      t.sounds(at).sound().sounds(at + 200).speech().sounds(at + 600).says(words).sounds(at + 700).soundOver().sounds(at + 1100).silence();
    }
    assert.ok(t.holds.length > 0 && t.holds[0]!.at <= 1000 + 2500, `stopped at ${t.holds[0]?.at ?? 'no time'}`);
  });
  // catches: their translation, which begins as soon as they are done, is taken for them after a breath, and the voice stays silent for it
  it('goes on when what sounds after they are done is their translation', () => {
    const t = new Talk().sounds(1000).sound().sounds(1200).speech().sounds(1600).says('but wait').sounds(2200);
    assert.ok(t.heldUntil > 2200, 'stopped for the person');
    t.sounds(2300).soundOver().sounds(2600).silence().sounds(2900).sound().sounds(3000).speech();
    assert.ok(t.heldUntil >= 4000, 'nobody knows yet whose sound it is');
    t.sounds(3500).translation('ich meine');
    assert.equal(t.heldUntil, 3500);
    t.sounds(4200).soundOver().sounds(4400).silence().sounds(4600).sound().sounds(4700).speech().sounds(5400).translation('ich meine das hier').sounds(6500);
    assert.equal(t.heldUntil, 3500, 'its next piece stops nothing');
  });
  it('does not stop for two short answers', () => {
    const t = new Talk().sounds(1000).sound().sounds(1200).speech().sounds(1500).soundOver().sounds(1600).says('yes').sounds(1900).silence()
      .sounds(2300).sound().sounds(2500).speech().sounds(2800).soundOver().sounds(2900).says('yes, sure').sounds(3200).silence().sounds(4000);
    assert.deepEqual(t.holds, []);
  });
  it('is not stopped when nothing of it sounds', () => {
    assert.deepEqual(new Talk().sounds(1000).quiet(5000).says('so what I think').holds, []);
  });
  // catches: the voice waits for as long as the other side talks, and falls further and further behind
  it('goes on after six seconds although they still speak, and is left alone for a while', () => {
    const t = new Talk().sounds(1000);
    let text = 'one two three';
    for (let at = 1000; at < 12_000; at += 500) t.sounds(at).says(text += ` word${at}`);
    assert.equal(t.heldUntil, 7000);
  });
  // catches: two voices that stopped for each other go on at the same moment, and stop again
  it('does not give way twice in a row', () => {
    const t = new Talk().sounds(1000).says('wait a moment').sounds(4000).ends().says('and one more thing').sounds(8000);
    assert.equal(t.holds.length, 1);
    t.ends().sounds(13_000).says('now I have it');
    assert.equal(t.holds.length, 2);
  });
  // catches: words are counted by spaces, and a language without them never interrupts
  it('counts words in a language without spaces', () => {
    assert.equal(new Talk().sounds(1000).says('等一下我有问题').holds.length, 1);
  });
});

describe('when what is heard misleads', () => {
  // catches: small words any two sentences share make a real objection an echo, and the voice talks on over it
  it('an objection made of the voice\'s own small words stops it, and its echo does not', () => {
    const voice = 'I think that we do not need it and it is not the plan';
    assert.equal(new Talk().sounds(1000).says('no I do not think that is it', voice).holds.length, 1);
    assert.equal(new Talk().sounds(1000).says('that we do not need it and', voice).holds.length, 0);
    assert.equal(new Talk().sounds(1000).says('we do not need hit and it is', voice).holds.length, 0, 'an echo misheard in one word');
  });
  // catches: "silent" once told is believed for ever, and the voice goes on after a second although they still speak
  it('an old word of the detector that they are silent does not end the pause', () => {
    const t = new Talk().sounds(1000).speech().silence().sounds(5000).says('but wait a moment');
    assert.equal(t.sounds(5700).says('but wait a moment please').heldUntil, 6700);
  });
  // catches: a detector that died in the middle of their speech makes every later "yes" stop the voice
  it('a detector that is gone is not believed any more', () => {
    assert.deepEqual(new Talk().sounds(1000).speech().detectorGone().sounds(4000).says('yes').holds, []);
  });
  // catches: a breath in the middle of their speech brings the voice back in full over them
  it('a sound in the middle of speech does not shorten the quiet', () => {
    const t = new Talk().sounds(1000).speech().sounds(2000).sound();
    assert.deepEqual(t.low, [{ at: 1000, ms: 4000 }]);
  });
});

describe('when the voice gets quieter', () => {
  // catches: the voice waits for recognized words at full volume
  it('at the first sound, for as long as they speak, and comes back when they stop', () => {
    const t = new Talk().sounds(1000).sound().sounds(1300).speech().sounds(2000).silence();
    assert.deepEqual(t.low, [{ at: 1000, ms: 600 }, { at: 1300, ms: 4000 }, { at: 2000, ms: 0 }]);
    assert.deepEqual(t.holds, []);
  });
  // catches: a fan, a keyboard or a street keeps the voice quiet for the whole call
  it('no longer for sounds that three times were not speech, until there is speech', () => {
    const t = new Talk();
    for (let at = 1000; at <= 6000; at += 1000) t.sounds(at).sound();
    assert.equal(t.low.length, 3);
    t.speech().silence().says('yes').sounds(8000).sound();
    assert.equal(t.low.at(-1)!.at, 8000);
  });
  // catches: the voice hears itself from their loudspeaker as speech and lowers itself for the whole call
  it('no longer for speech that three times brought no words of theirs', () => {
    const t = new Talk();
    for (let at = 1000; at <= 6000; at += 1000) t.sounds(at).speech().says(`das ganze Team ${at % 2000 ? 'haben' : ''}`).silence().ends();
    assert.equal(t.low.filter((l) => l.ms > 0).length, 3);
    t.says('one question').sounds(8000).speech();
    assert.equal(t.low.at(-1)!.ms, 4000);
  });
  // catches: after its longest pause the voice comes back in full over somebody still speaking
  it('and stays so for as long as whoever cut in goes on speaking', () => {
    const t = new Talk().sounds(1000).speech();
    let text = 'one';
    for (let at = 1500; at <= 14_000; at += 500) t.sounds(at).says(text += ` word${at}`);
    for (let at = 1000; at < 14_000; at += 100) assert.ok(t.low.some((l) => l.at <= at && at < l.at + l.ms), `in full at ${at} ms`);
    t.silence();
    assert.equal(t.low.at(-1)!.ms, 0);
  });
  // catches: a voice that begins over somebody who already speaks is hardly heard
  it('not when it began over somebody speaking, nor when nothing of it sounds', () => {
    assert.deepEqual(new Talk().sounds(200).speech().low, []);
    assert.deepEqual(new Talk().sounds(1000).quiet(3000).sound().speech().low, []);
  });
});

describe('when the detector hears them speak', () => {
  /** Somebody begins at `from`: their sound is told 50 ms later, their speech 200 ms, their first word 700 ms. */
  const begins = (t: Talk, from: number): Talk => t.sounds(from + 50).sound().sounds(from + 200).speech().sounds(from + 700).says('wait');
  // catches: the voice stops for "yes, sure", because the detector tells of its end half a second late and its words come later still
  it('an answer of a word or two does not stop the voice, though the detector still hears it', () => {
    for (const lasts of [250, 400, 550, 700]) {
      const t = new Talk().sounds(1050).sound().sounds(1200).speech();
      const steps: [number, () => unknown][] = [[1000 + lasts + 230, () => t.soundOver()], [1700, () => t.says('yes')], [1000 + lasts + 550, () => t.says('yes sure')], [1000 + lasts + 650, () => t.silence()]];
      for (const [at, step] of steps.sort((x, y) => x[0] - y[0])) { t.sounds(at); step(); }
      assert.deepEqual(t.sounds(6000).holds, [], `${lasts} ms`);
    }
  });
  // catches: whoever really cuts in is talked over until their next word, or until the third one
  it('the voice stops once they have spoken for most of a second, with no need of another word', () => {
    const t = begins(new Talk(), 1000);
    assert.deepEqual(t.holds, []);
    assert.equal(t.sounds(3000).holds[0]?.at, 2000);
  });
  // catches: the voice waits for the slower detector and comes back a second after their last word
  it('the voice goes on a tenth of a second after their sound is over, and words told late do not stop it again', () => {
    const t = begins(new Talk(), 1000).sounds(2100).says('wait a moment').sounds(2500).soundOver().says('wait a moment please');
    assert.equal(t.heldUntil, 2600);
    t.sounds(2900).silence().says('wait a moment please now').sounds(5000).says('wait a moment please now then');
    assert.equal(t.heldUntil, 2600);
  });
  // catches: somebody who takes a breath is talked over until the end of what they say
  it('the voice falls silent again when they speak on after a breath', () => {
    const t = begins(new Talk(), 1000).sounds(2100).soundOver().sounds(2600);
    assert.equal(t.heldUntil, 2200);
    assert.equal(t.sound().heldUntil, 3600);
  });
  // catches: a chair or a passing car that sounds before an answer counts as its length, and a "yes" stops the voice
  it('does not stop for a short answer in the middle of a longer noise', () => {
    const t = new Talk().sounds(1000).sound().sounds(2500).speech().sounds(2900).says('yes').sounds(3000).silence().sounds(3400).soundOver().sounds(5000);
    assert.deepEqual(t.holds, []);
  });
  // catches: the next phrase of the voice falls silent for somebody who has just finished, because the detector tells of it half a second late
  it('does not stop for one whose sound is over while the detector still hears them', () => {
    const t = new Talk().sounds(1000).sound().sounds(1200).speech().quiet(1900).says('so what').quiet(3300).soundOver().sounds(3700).silence().sounds(4500);
    assert.deepEqual(t.holds, []);
  });
  // catches: one who speaks so quietly that their sound breaks off all the time never gets a word in
  it('stops for a quiet speaker by the detector alone, and stays silent while their words come', () => {
    const t = new Talk().sounds(1200).speech().sounds(1900).says('wait').sounds(2700).says('wait a');
    assert.deepEqual(t.holds, []);
    assert.equal(t.sounds(3000).holds[0]?.at, 2800);
    assert.equal(t.sounds(3500).says('wait a moment').heldUntil, 4500);
  });
  // catches: a person who pauses in their own long speech is taken for one who cuts in on the answer given over it
  it('does not stop when it began over somebody the detector hears speaking, though their words came with a gap', () => {
    const t = new Talk().quiet(1000).sound().speech().quiet(1700).says('so').quiet(4000).sounds(4500).says('so what I think').sounds(6000);
    assert.deepEqual(t.holds, []);
  });
});

describe('the voice of a call', { concurrency: 2 }, () => {
  const partial = (r: WorkerRig, lane: 'speak' | 'listen', text: string): void => r.worker.partial(lane, { source_kind: lane === 'speak' ? 'mic' : 'remote', text, language: lane === 'speak' ? 'ru' : 'en' });
  const speaking = async (r: WorkerRig, lane: 'speak' | 'listen'): Promise<void> => {
    await phrase(r, lane, lane === 'speak' ? 'один два три четыре' : 'one two three four');
    await waitFor(() => r.capture.blocks().some((b) => b.lane === lane), 3000, 'the voice');
    const key = r.capture.blocks().filter((b) => b.lane === lane).map((b) => JSON.stringify([b.call_id, b.lane, b.parent_id, b.attempt, b.output_epoch])).at(-1)!;
    await r.capture.deliverProgress(key, { rendered: 100 });
    await wait(20);
  };
  // catches: the rule is right and nobody asks it
  it('is held by the recorder when the other side interrupts', run({ anthropic: { script: interpret }, autoRender: false }, async (r) => {
    await startTranslating(r, BOTH);
    await speaking(r, 'speak');
    partial(r, 'listen', 'wait a moment');
    assert.deepEqual(r.capture.of('hold_voice').map((m) => [m.lane, m.hold_ms]), [['speak', 1000]]);
  }));
  // catches: the other side's own words, heard under their translation, come back from the loudspeaker and stop it
  it('does not stop for the live voice of the other side coming back through the microphone', run({ anthropic: { script: interpret }, autoRender: false }, async (r) => {
    await startTranslating(r, BOTH);
    await speaking(r, 'listen');
    partial(r, 'listen', 'they want to start before the summer');
    partial(r, 'speak', 'want to start before');
    assert.deepEqual(r.capture.of('hold_voice'), []);
    partial(r, 'speak', 'подожди одну минуту пожалуйста');
    assert.equal(r.capture.of('hold_voice').length, 1);
  }));
  // catches: the translation the person listens to talks on over their own question
  it('gives way to the person who listens to it as well', run({ anthropic: { script: interpret }, autoRender: false }, async (r) => {
    await startTranslating(r, BOTH);
    await speaking(r, 'listen');
    await wait(350);
    await speaking(r, 'listen');
    r.worker.speech('speak', 'sound');
    r.worker.speech('speak', 'began');
    await wait(950);
    await speaking(r, 'listen');
    partial(r, 'speak', 'подожди одну минуту пожалуйста');
    r.worker.speech('speak', 'quiet');
    r.worker.speech('speak', 'ended');
    assert.deepEqual(r.capture.of('lower_voice').map((m) => [m.lane, m.lower_ms]), [['listen', 600], ['listen', 4000], ['listen', 0]]);
    assert.deepEqual(r.capture.of('hold_voice').map((m) => [m.lane, m.hold_ms]), [['listen', 1000], ['listen', 100], ['listen', 0]]);
  }));
});
