// Sounds that are not words. Failures a person meets: a hum is read out loud by the voice, a cough appears in the transcript as a
// word in a writing system nobody uses here; or, worse, a real short reply is taken for noise and lost.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HeardScripts, isDrawnOutSound } from '../../../engine/src/voice/non-speech.ts';

const after = (lines: number, line = 'We can start on Monday.'): HeardScripts => {
  const h = new HeardScripts();
  for (let i = 0; i < lines; i++) h.stray(line);
  return h;
};

describe('a sound drawn out', () => {
  it('is known in any alphabet', () => {
    for (const t of ['m-m-m...', 'М-м-м?', 'А-а-а...', 'э-э-э, м-м-м', 'mmm', 'Ααα…', 'E–e–e']) assert.equal(isDrawnOutSound(t), true, t);
  });
  // catches: any repeated letter or short word counts
  it('is never a word, an abbreviation or a word said three times', () => {
    for (const t of ['Я. Я.', 'No.', 'Да.', 'AAA', 'э-э-э, да', 'a', '对对对', '네네네', '111', 'ну-ну', '', '...']) assert.equal(isDrawnOutSound(t), false, t);
  });
});

describe('a line in a writing system nobody uses', () => {
  it('is stray once the call is under way', () => {
    const h = after(20);
    for (const t of ['बाद, बाद है।', 'أها.', '嗯。']) assert.equal(h.stray(t), true, t);
  });
  // catches: the rule holds from the first line
  it('is a line like any other at the start of a call', () => assert.equal(after(5).stray('Да.'), false));
  // catches: length is not looked at
  it('is a person who changed language when it is longer, and everything after it is shown', () => {
    const h = after(20);
    assert.equal(h.stray('Давайте начнём в понедельник.'), false);
    assert.equal(h.stray('Да.'), false);
  });
  // catches: each side is judged by its own lines only
  it('is not a short answer in the language of the other side', () => {
    const h = after(20);
    h.stray('Давайте начнём в понедельник.');
    assert.equal(h.stray('Да, да.'), false);
  });
  // catches: a mixed line or a number counts as stray
  it('is not a line with a number or with a word in the usual one', () => {
    const h = after(20);
    assert.equal(h.stray('да 15'), false);
    assert.equal(h.stray('ok да'), false);
  });
});
