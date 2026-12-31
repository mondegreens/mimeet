// Two people talk through two Macs, and each scene is one that happens in life. What a person meets when it fails: the voice talks on
// over them, or stops when nobody has spoken; a phrase begins over their answer; they are not heard until they have finished; a word is
// lost or said twice. Times are of the ear, not of the messages. The words, the services and the recorder are stand-ins; the two voice
// workers are real.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { into, talk, type AtEar, type Heard, type Language, type Line, type Person, type Reaction } from './fixtures/two-macs.ts';

/** What a person is promised. */
const GIVES_WAY_MS = 2500, KNOWS_OF_THE_OTHER_MS = 1500, TALKS_OVER_MS = 800, FASTEST = 1.2;
/** For how long two voices may stop and begin again together before one is left to speak. */
const ONE_TURN_MS = 6500;
/** By now the first translation of a scene has been heard. */
const KNOWN_BY_MS = 7000;
/** The time a person takes to answer what they heard. */
const TAKES_MS = 300;

/** The live voice goes under each translation, unless a scene says otherwise. */
const german = (person: Omit<Person, 'language'>): Person => ({ language: 'de', underneath: true, ...person });
const english = (person: Omit<Person, 'language'>): Person => ({ language: 'en', underneath: true, ...person });
const voiced = (ear: readonly AtEar[]): AtEar[] => ear.filter((w) => w.by !== 'person');
/** Says a line once so many words of a translated voice were heard. */
const afterHearing = (words: number, says: Line, takes = TAKES_MS): Reaction => ({ when: (ear) => voiced(ear).length >= words, takes, says });
/** Takes a quiet of `ms` after a voice for the end of it, and answers. */
const inPauseOf = (ms: number, says: Line): Reaction => ({ when: (ear, at) => { const last = voiced(ear).at(-1); return last !== undefined && at - last.to >= ms; }, takes: 0, says });

const beginnings = (h: Heard): number[] => h.said.filter((w, i) => i === 0 || w.from - h.said[i - 1]!.to > 1000).map((w) => w.from);
/** The first words of a sound are recognized within this time, and only they tell a translation from the person. */
const KNOWN_BY_WORDS_MS = 800;
const silences = (h: Heard): number[] => h.turns.filter((t) => t.what === 'silent').map((t) => t.at);
/** How long each silence of the voices lasted that somebody stopped after `from`. */
const silentFor = (h: Heard, from: number): number[] => h.turns.filter((t) => t.what === 'silent' && t.at > from)
  .map((t) => (h.turns.find((next) => next.lane === t.lane && next.what === 'goes on' && next.at > t.at)?.at ?? Infinity) - t.at);
/** How long voices went on in the ears of a person while they spoke, from `after` on: the longest unbroken stretch. */
function talkedOver(h: Heard): number {
  let longest = 0, from: number | null = null, to = 0;
  for (const w of voiced(h.atEar).sort((x, y) => x.from - y.from)) {
    const speaks = h.said.some((s) => s.from < w.to && s.to > w.from);
    if (!speaks) { from = null; continue; }
    if (from === null || w.from - to > 300) from = w.from;
    to = w.to; longest = Math.max(longest, to - from);
  }
  return longest;
}
/** Every word of the speaker reached the listener's ear in a translated voice once, in the order it was said; `after`: of those said later than that. */
function assertAllHeardOnce(speaker: Heard, listener: Heard, target: Language, after = 0): void {
  const expected = speaker.said.filter((w) => w.from >= after).map((w) => into(w.text, target)), heard = voiced(listener.atEar).map((w) => w.text);
  assert.deepEqual(heard.filter((w) => expected.includes(w)), expected, 'each word is heard once and in order');
}
function assertNeverFaster(...people: Heard[]): void { for (const h of people) assert.ok(h.speeds.every((s) => s <= FASTEST), `speeds ${h.speeds.join(' ')}`); }

describe('two people talk through two Macs', { concurrency: 8 }, () => {
  for (const setting of ['none', 'speak', 'both'] as const) {
    it(`a person whose own translation is ${setting === 'none' ? 'off' : setting === 'speak' ? 'Speak as' : 'both'} interrupts, and the voice stops for them`, async () => {
      const { a, b } = await talk(german({ setting: 'speak', says: [{ at: 500, words: 36 }] }), english({ setting, reacts: [afterHearing(8, { words: 14 })] }), 22_000);
      const began = beginnings(b)[0]!, stopped = silences(a).find((t) => t >= began);
      assert.ok(stopped !== undefined && stopped - began <= GIVES_WAY_MS, `began at ${Math.round(began)}, the voice stopped at ${silences(a).map(Math.round).join(' ') || 'no time'}`);
      // until the other side's translation is heard for the first time, nobody can know that it comes
      assertAllHeardOnce(a, b, 'en', setting === 'both' ? KNOWN_BY_MS : 0);
      assertNeverFaster(a, b);
    });
  }
  it('a person interrupts the voice their own Mac makes for them, and it stops', async () => {
    const { a, b } = await talk(german({ setting: 'none', says: [{ at: 500, words: 36 }] }), english({ setting: 'listen', reacts: [afterHearing(8, { words: 14 })] }), 22_000);
    const began = beginnings(b)[0]!, stopped = silences(b).find((t) => t >= began);
    assert.ok(stopped !== undefined && stopped - began <= GIVES_WAY_MS, `began at ${Math.round(began)}, the voice stopped at ${silences(b).map(Math.round).join(' ') || 'no time'}`);
    assertAllHeardOnce(a, b, 'en');
  });
  for (const setting of ['none', 'speak'] as const) {
    it(`a short word of agreement stops no voice, the listener\u2019s own translation ${setting === 'none' ? 'off' : 'on'}`, async () => {
      const { a, b } = await talk(german({ setting: 'speak', says: [{ at: 500, words: 30 }] }), english({ setting, reacts: [afterHearing(6, { words: 1 }), afterHearing(16, { words: 1 })] }), 20_000);
      assert.deepEqual(silences(a).map(Math.round), []);
      assertAllHeardOnce(a, b, 'en');
    });
  }
  it('no voice stops for the other side\u2019s translated voice when its person is silent', async () => {
    const { a, b } = await talk(german({ setting: 'speak', says: [{ at: 500, words: 36 }] }), english({ setting: 'speak', says: [{ at: 1500, words: 9 }] }), 22_000);
    const last = b.said.at(-1)!.to;
    // a voice may break off until the sound is known for a translation, never for the length of it
    const broken = silentFor(a, last);
    assert.ok(broken.every((ms) => ms <= KNOWN_BY_WORDS_MS), `silent for ${broken.map(Math.round).join(', ')} ms after the person had finished`);
    assertAllHeardOnce(a, b, 'en'); assertAllHeardOnce(b, a, 'de');
  });
  for (const setting of ['none', 'speak'] as const) {
    it(`a person who answers in a pause is not talked over by the next phrase, their own translation ${setting === 'none' ? 'off' : 'on'}`, async () => {
      const { a, b } = await talk(german({ setting: 'speak', says: [{ at: 500, words: 16, pauses: [{ after: 5, ms: 2200 }] }] }), english({ setting, reacts: [inPauseOf(600, { words: 16 })] }), 20_000);
      assert.ok(talkedOver(b) <= TALKS_OVER_MS, `a voice went on over them for ${Math.round(talkedOver(b))} ms`);
      assertAllHeardOnce(a, b, 'en');
    });
  }
  it('a person who answers after a longer pause is not talked over by what was said before their answer', async () => {
    const { a, b } = await talk(german({ setting: 'speak', says: [{ at: 500, words: 16, pauses: [{ after: 5, ms: 2700 }] }] }), english({ setting: 'none', reacts: [inPauseOf(600, { words: 16 })] }), 21_000);
    assert.ok(talkedOver(b) <= TALKS_OVER_MS, `a voice went on over them for ${Math.round(talkedOver(b))} ms`);
    assertAllHeardOnce(a, b, 'en');
  });
  it('a person who cuts in on a long speech is heard over it at once', async () => {
    const { a, b } = await talk(german({ setting: 'speak', reacts: [{ when: (_ear, at) => at >= 6000, takes: 0, says: { words: 8 } }] }), english({ setting: 'none', says: [{ at: 500, words: 40 }] }), 22_000);
    assert.deepEqual(silences(a).map(Math.round), []);
    assertAllHeardOnce(a, b, 'en');
  });
  it('a person hears at once that the other one has begun to speak, not when the translation comes', async () => {
    const { a, b } = await talk(german({ setting: 'speak', says: [{ at: 500, words: 12 }] }), english({ setting: 'speak', reacts: [afterHearing(6, { words: 14 })] }), 18_000);
    const began = beginnings(b)[0]!, heard = a.atEar.find((w) => w.from >= began);
    assert.ok(heard && heard.from - began <= KNOWS_OF_THE_OTHER_MS, `began at ${Math.round(began)}, first heard at ${heard ? Math.round(heard.from) : 'no time'}`);
  });
  it('a person who stops to think and goes on is given way to a second time', async () => {
    const { a, b } = await talk(german({ setting: 'speak', says: [{ at: 500, words: 44 }] }), english({ setting: 'none', reacts: [afterHearing(6, { words: 18, pauses: [{ after: 6, ms: 2000 }] })] }), 26_000);
    const again = beginnings(b)[1]!, stopped = silences(a).find((t) => t >= again);
    assert.ok(stopped !== undefined && stopped - again <= GIVES_WAY_MS, `went on at ${Math.round(again)}, the voice stopped at ${silences(a).map(Math.round).join(' ') || 'no time'}`);
    assertAllHeardOnce(a, b, 'en');
  });
  it('what the other side\u2019s Mac has already translated is not said again', async () => {
    const { a, b } = await talk(german({ setting: 'speak', underneath: false, says: [{ at: 500, words: 30, pauses: [{ after: 10, ms: 1200 }, { after: 20, ms: 1200 }] }] }), english({ setting: 'listen' }), 22_000);
    assertAllHeardOnce(a, b, 'en');
  });
  it('two translations of one person become one as soon as the other side\u2019s is heard', async () => {
    const { a, b } = await talk(german({ setting: 'speak', says: [{ at: 500, words: 6 }, { at: 9000, words: 20, pauses: [{ after: 10, ms: 1200 }] }] }), english({ setting: 'listen' }), 26_000);
    assertAllHeardOnce(a, b, 'en', 9000);
  });
  it('a person whose app no longer translates is translated here again', async () => {
    const { a, b } = await talk(german({ setting: 'speak', says: [{ at: 500, words: 6 }, { at: 9000, words: 6 }], turnsOffAt: 8000 }), english({ setting: 'listen' }), 26_000);
    assertAllHeardOnce(a, b, 'en', 9000);
  });
  it('two people begin at the same moment, and their voices do not stop each other in turns', async () => {
    const { a, b } = await talk(german({ setting: 'speak', says: [{ at: 500, words: 24 }] }), english({ setting: 'speak', says: [{ at: 500, words: 24 }] }), 20_000);
    assert.ok(silences(a).length === 0 || silences(b).length === 0, `stopped at ${silences(a).map(Math.round).join(' ')} and at ${silences(b).map(Math.round).join(' ')}`);
    assertAllHeardOnce(a, b, 'en'); assertAllHeardOnce(b, a, 'de');
  });
  it('a person who begins while the other one speaks, not yet translated, hears it at once', async () => {
    const { a, b } = await talk(german({ setting: 'speak', says: [{ at: 500, words: 14 }] }), english({ setting: 'speak', says: [{ at: 1800, words: 3 }] }), 16_000);
    const heard = b.atEar[0];
    assert.ok(heard && heard.from - a.said[0]!.from <= KNOWS_OF_THE_OTHER_MS, `began at ${Math.round(a.said[0]!.from)}, first heard at ${heard ? Math.round(heard.from) : 'no time'}`);
  });
  it('a cough and talk in the room stop no voice', async () => {
    const { a, b } = await talk(german({ setting: 'speak', says: [{ at: 500, words: 36 }] }), english({ setting: 'none', noises: [{ at: 6000, ms: 350 }, { at: 9000, ms: 1500 }, { at: 13_000, ms: 600 }] }), 22_000);
    assert.deepEqual(silences(a).map(Math.round), []);
    assertAllHeardOnce(a, b, 'en');
  });
  it('a person who speaks in short pieces is given way to', async () => {
    const pieces = { words: 10, pauses: [2, 4, 6, 8].map((after) => ({ after, ms: 700 })) };
    const { a, b } = await talk(german({ setting: 'speak', says: [{ at: 500, words: 40 }] }), english({ setting: 'none', reacts: [afterHearing(6, pieces)] }), 24_000);
    const began = beginnings(b)[0]!, stopped = silences(a).find((t) => t >= began);
    assert.ok(stopped !== undefined && stopped - began <= GIVES_WAY_MS, `began at ${Math.round(began)}, the voice stopped at ${silences(a).map(Math.round).join(' ') || 'no time'}`);
    assertAllHeardOnce(a, b, 'en');
  });
  describe('of one language, both translated into the same other one', { concurrency: 8 }, () => {
    it('a person interrupts, and the voice stops for them', async () => {
      const { a, b } = await talk(german({ setting: 'speak', says: [{ at: 500, words: 36 }] }), german({ setting: 'speak', says: [{ at: 1500, words: 3 }], reacts: [afterHearing(12, { words: 14 })] }), 24_000);
      const began = beginnings(b).at(-1)!, stopped = silences(a).find((t) => t >= began);
      assert.ok(stopped !== undefined && stopped - began <= GIVES_WAY_MS, `began at ${Math.round(began)}, the voice stopped at ${silences(a).map(Math.round).join(' ') || 'no time'}`);
      assertAllHeardOnce(a, b, 'en');
    });
    it('their voices do not stop each other in turns', async () => {
      const { a, b } = await talk(german({ setting: 'speak', says: [{ at: 500, words: 24 }] }), german({ setting: 'speak', says: [{ at: 500, words: 24 }] }), 20_000);
      assert.ok(silences(a).length === 0 || silences(b).length === 0, `stopped at ${silences(a).map(Math.round).join(' ')} and at ${silences(b).map(Math.round).join(' ')}`);
      assertAllHeardOnce(a, b, 'en'); assertAllHeardOnce(b, a, 'en');
    });
    it('nobody can tell a person from a voice when no live voice is heard: they stop each other for one turn, and then no more', async () => {
      const { a, b } = await talk(german({ setting: 'speak', underneath: false, says: [{ at: 500, words: 24 }] }), german({ setting: 'speak', underneath: false, says: [{ at: 500, words: 24 }] }), 20_000);
      for (const h of [a, b]) assert.ok(!silences(h).length || silences(h).at(-1)! - silences(h)[0]! <= ONE_TURN_MS, `stopped at ${silences(h).map(Math.round).join(' ')}`);
      assertAllHeardOnce(a, b, 'en'); assertAllHeardOnce(b, a, 'en');
    });
  });
});
