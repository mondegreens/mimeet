// What reaches the ear of a clause. Failures a person meets: the voice reads two wrong letters for one ("SĂ­" for "Sí"); it pauses longer
// than an interpreter who is behind can afford, or a word is cut where a pause was shortened.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mended } from '../../../engine/src/voice/mended.ts';
import { parseOne } from '../../../engine/src/voice/interpreting.ts';
import { PauseCutter } from '../../../engine/src/voice/pause-cutter.ts';

const RATE = 48000, MS = RATE / 1000;
/** Loud and quiet stretches in turn, each `[ms, loudness]`; no sample of a loud one is zero, so each can be counted. */
function sound(...parts: [number, number][]): Buffer {
  const out: number[] = [];
  for (const [ms, level] of parts) for (let i = 0; i < ms * MS; i++) out.push(level ? (i % 2 ? level : -level) - (i % 7) : 0);
  const b = Buffer.alloc(out.length * 2);
  out.forEach((v, i) => b.writeInt16LE(v, i * 2));
  return b;
}
function cut(pcm: Buffer, pieces: number): Buffer {
  const c = new PauseCutter(RATE), out: Buffer[] = [];
  for (let at = 0; at < pcm.length; at += pieces) out.push(c.add(pcm.subarray(at, at + pieces)));
  return Buffer.concat([...out, c.end()]);
}
const ms = (b: Buffer): number => b.length / 2 / MS;
const loudOnly = (b: Buffer): number[] => { const out: number[] = []; for (let i = 0; i < b.length; i += 2) { const v = b.readInt16LE(i); if (Math.abs(v) > 500) out.push(v); } return out; };

describe('a letter written as the bytes that spell it', () => {
  it('is put right, and any other text stays as it is', () => {
    assert.equal(parseOne('{"translation":"SĂ\u00ad"}', 'translation'), 'Sí');
    assert.equal(mended('SĂ\u00ad, definitivamente'), 'Sí, definitivamente');
    assert.equal(mended('pelΓ\u00adcula cuando escucho esa canciΓ³n'), 'película cuando escucho esa canción');
    assert.equal(mended('SÃ\u00ad, maÃ±ana'), 'Sí, mañana');
    assert.equal(mended('pense toujours Ă  ce film'), 'pense toujours à ce film');
    for (const whole of ['Sí, quizá mañana', 'Zażółć gęślą jaźń', 'Ă și în română', 'Yes', 'Це музика', '私たち', 'Γεια σου', 'Привет, ёжик', 'Ça va, garçon ?', 'Größe', 'שלום', 'हाँ', 'Tiếng Việt']) assert.equal(mended(whole), whole);
  });
  // catches: any text whose bytes happen to spell something is taken for a broken one
  it('is told from a short word whose bytes spell a letter nobody writes', () => {
    for (const whole of ['Ні.', 'Ні', 'Ті, ', 'НІ', 'ШІ', 'Я…', 'Das macht Spaß…', '„Spaß“', 'É…', 'un café…»']) assert.equal(mended(whole), whole);
    assert.equal(mended('Itâ€™s'), 'It’s');
    assert.equal(mended('×©×œ×•×\u009d'), 'שלום');
    assert.equal(mended('ä½\u00a0å¥½'), '你好');
  });
});

describe('the pauses of a voice', () => {
  // catches: the pause is passed on
  it('longer than a short one are cut down to it, and no sound is touched', () => {
    const talk = sound([400, 9000], [600, 0], [300, 9000], [100, 0], [200, 9000]);
    for (const size of [2, 96, 1000, 4802, talk.length]) {
      const out = cut(talk, size - size % 2);
      assert.deepEqual(loudOnly(out), loudOnly(talk));
      assert.ok(Math.abs(ms(out) - (400 + 140 + 300 + 100 + 200)) <= 20, `${ms(out)} ms`);
      if (size === 2) assert.equal(ms(out), ms(cut(talk, talk.length)), 'the size of the pieces changed the sound');
    }
  });
  it('keeps no silence after the last word', () => { assert.ok(ms(cut(sound([300, 9000], [900, 0]), 4800)) <= 380); });
  it('keeps a quiet word of a quiet voice', () => { const quiet = sound([300, 900], [400, 0], [300, 600]); assert.equal(loudOnly(cut(quiet, 4800)).length, loudOnly(quiet).length); });
});
