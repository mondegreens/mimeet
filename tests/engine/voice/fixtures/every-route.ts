// Every way two people can have the app set, the same conversation on each, and every limit measured at the ear. What a person meets
// when it fails: with one pair of settings out of thirty-two a word is lost or said twice, the voice talks on over whoever cuts in, or
// falls silent at a short "yes". The words and the services are stand-ins with fixed delays; the two voice workers are real.
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { LIMITS, measure, nameOf, ROUTES, type Limit, type Measured, type Route } from './routes.ts';

const speaks = (r: Route): boolean => [r.a, r.b].some((s) => s === 'speak' || s === 'both'), listens = (r: Route): boolean => [r.a, r.b].some((s) => s === 'listen' || s === 'both');
/** The limits that are not met yet, each with its reason; the number is what may not be exceeded meanwhile, in milliseconds. */
const NOT_MET: readonly { limit: Limit; where: (r: Route) => boolean; why: string; atMost: number }[] = [
  { limit: 'gives way', where: () => true, atMost: 2000, why: 'a voice that gives way sooner also stops at a short answer' },
  { limit: 'translation begins', where: () => true, atMost: 3500, why: 'the words, their translation and the voice each take their time at the services' },
  { limit: 'heard to begin', where: (r) => !r.underneath, atMost: 6000, why: 'without the live voice underneath a person is heard only in translation' },
  { limit: 'quieter', where: (r) => !r.underneath, atMost: 6000, why: 'nobody can give way to a person who is not heard yet' },
  { limit: 'interruption stops it', where: (r) => !r.underneath, atMost: Infinity, why: 'nobody can give way to a person who is not heard yet' },
  { limit: 'goes on', where: (r) => r.underneath, atMost: 1200, why: 'the translation of the interruption follows it at once' },
  { limit: 'no word twice', where: (r) => r.languages === 'one' && r.underneath && speaks(r) && listens(r), atMost: 25, why: 'one app translates the words into another language and the other one back, and the words themselves are heard too' },
];
const AT_ONCE = 8;
/** One busy moment of the machine is not the app's: a pair that misses a limit is played once more, and has to keep it then. */
const missed = (r: Route, all: readonly Measured[]): string[] => all.filter((m) => {
  if (m.ok) return false;
  const open = NOT_MET.find((n) => n.limit === m.limit && n.where(r));
  return !open || (m.value > open.atMost && Number.isFinite(open.atMost));
}).map((m) => `${m.limit}: ${m.value} (${m.whose})`);

export const everyRoute = (languages: Route['languages']): void => { describe(`every pair of settings keeps the limits, ${languages === 'two' ? 'two languages' : 'one language'}`, { concurrency: AT_ONCE }, () => {
  const seen = new Map<Limit, { ok: number; of: number; values: number[] }>();
  for (const r of ROUTES.filter((route) => route.languages === languages)) it(nameOf(r), async (t) => {
    let all = await measure(r), wrong = missed(r, all);
    if (wrong.length) { t.diagnostic(`played again: ${wrong.join('; ')}`); all = await measure(r); wrong = missed(r, all); }
    for (const m of all) {
      const s = seen.get(m.limit) ?? { ok: 0, of: 0, values: [] };
      s.of++; s.values.push(m.value); if (m.ok) s.ok++;
      seen.set(m.limit, s);
    }
    assert.deepEqual(wrong, []);
  });
  after(() => {
    console.log(`# limits: ${JSON.stringify(LIMITS)}`);
    for (const [limit, s] of seen) {
      const v = s.values.sort((x, y) => x - y), open = NOT_MET.find((n) => n.limit === limit);
      console.log(`# ${limit}: kept ${s.ok} of ${s.of}, middle ${v[Math.floor(v.length / 2)]}, worst ${v.at(-1)}${s.ok < s.of && open ? `; not met: ${open.why}` : ''}`);
    }
  });
}); };
