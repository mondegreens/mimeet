// Every way two people on a call can have the app set, and the same conversation played on each of them. What each person was promised is
// measured at their ear and on their voices: a limit that is not met is reported, never softened.
import { CALL_MS, CLAUSE_WORDS, into, talk, type AtEar, type Heard, type Language, type Person, type Setting, type Turn } from './two-macs.ts';

export type Route = { a: Setting; b: Setting; languages: 'two' | 'one'; underneath: boolean };
export const nameOf = (r: Route): string => `${r.a} + ${r.b}, ${r.languages === 'two' ? 'two languages' : 'one language'}${speaks(r) ? r.underneath ? ', live voice underneath' : ', no live voice underneath' : ''}`;
const speaks = (r: Route): boolean => [r.a, r.b].some((s) => s === 'speak' || s === 'both');
const SETTINGS: readonly Setting[] = ['none', 'speak', 'listen', 'both'];
/** The two people do the same things one after the other, so who of them has which setting makes no difference. */
export const ROUTES: readonly Route[] = (['two', 'one'] as const).flatMap((languages) => SETTINGS.flatMap((a, i) => SETTINGS.slice(i).flatMap((b) => [true, false].map((underneath) => ({ a, b, languages, underneath })))))
  .filter((r) => (r.a !== 'none' || r.b !== 'none') && (speaks(r) || r.underneath));

const LONG = 30, SHORT = 1, CUT_IN = 12, SECOND_AT = 26_000, TOGETHER_AT = 52_000, ENDS_AT = 58_000;
const heardSince = (from: number, words: number) => (ear: readonly AtEar[], at: number): boolean => at >= from && ear.filter((w) => w.from >= from).length >= words;
/** They listen from `from` on: an answer of one word soon after the other one has begun, and later an interruption. */
const listens = (from: number): Person['reacts'] => [{ when: heardSince(from, 4), takes: 300, says: { words: SHORT } }, { when: heardSince(from, 14), takes: 300, says: { words: CUT_IN } }];
const together = { at: TOGETHER_AT, words: 8 };

export type Limit = 'heard to begin' | 'quieter' | 'gives way' | 'goes on' | 'interruption stops it' | 'short answer stops nothing' | 'no word lost' | 'no word twice' | 'speed' | 'translation begins';
export type Measured = { limit: Limit; value: number; ok: boolean; whose: string };
/** The limits, in milliseconds without the way through the call, which is not the app's. */
export const LIMITS = { begin: 250, quieter: 200, givesWay: 750, goesOn: 500, translation: 1500, speed: 1.2 } as const;
/** An app of the other side that translates too is known by so many of its words. */
const KNOWN_BY_WORDS = 6;
/** Speech this long over a voice is an interruption, and one still without a stop by then was not given way to. */
const STOPS_WITHIN_MS = 3000, INTERRUPTS_FROM_MS = 1200;
/** A voice that said its last word sooner than this into an interruption was over by itself: there was nothing left to stop. */
const SPEAKS_ON_AFTER_MS = 1200;

type One = { name: string; setting: Setting; language: Language; heard: Heard };
type Speech = { from: number; to: number; words: number };
function speeches(h: Heard): Speech[] {
  const list: Speech[] = [];
  for (const w of h.said) { const last = list.at(-1); if (last && w.from - last.to < 1000) { last.to = w.to; last.words++; } else list.push({ from: w.from, to: w.to, words: 1 }); }
  return list;
}
export async function measure(r: Route): Promise<Measured[]> {
  const la: Language = 'de', lb: Language = r.languages === 'two' ? 'en' : 'de';
  const { a, b } = await talk(
    { language: la, setting: r.a, underneath: r.underneath, says: [{ at: 500, words: LONG }, together], reacts: listens(SECOND_AT) },
    { language: lb, setting: r.b, underneath: r.underneath, says: [{ at: SECOND_AT, words: LONG }, together], reacts: listens(0) }, ENDS_AT);
  const one: One = { name: 'a', setting: r.a, language: la, heard: a }, two: One = { name: 'b', setting: r.b, language: lb, heard: b };
  return [...of(one, two, r), ...of(two, one, r)];
}
const has = (o: One, lane: 'speak' | 'listen'): boolean => o.setting === lane || o.setting === 'both';

/** What `me` hears of `they`, and how the voices that `me` hears treat `me`. */
function of(me: One, they: One, r: Route): Measured[] {
  const out: Measured[] = [], add = (limit: Limit, value: number, ok: boolean): void => { out.push({ limit, value: Math.round(value * 100) / 100, ok, whose: me.name }); };
  const ear = [...me.heard.atEar].sort((x, y) => x.from - y.from);
  for (const s of speeches(they.heard)) {
    const first = ear.find((w) => w.by === 'person' && w.from >= s.from + CALL_MS - 60) ?? ear.find((w) => w.from >= s.from + CALL_MS - 60), late = (first?.from ?? Infinity) - s.from - CALL_MS;
    add('heard to begin', Math.max(0, late), late <= LIMITS.begin);
  }
  const voices = [['their voice', they, 'speak', CALL_MS], ['my voice', me, 'listen', 0]] as const;
  for (const [by, owner, lane, away] of voices) {
    const said = ear.filter((w) => w.by === by), turns = owner.heard.turns.filter((t) => t.lane === lane);
    if (!said.length) continue;
    for (const s of speeches(me.heard)) {
      const reaches = s.from + away, after = (what: Turn['what'], from = reaches): number => (turns.find((t) => t.what === what && t.at >= from)?.at ?? Infinity);
      // a voice that sounded before they began, and had more to say
      const before = said.some((w) => w.from < s.from && w.to > s.from - 600), more = said.some((w) => w.from > s.from + INTERRUPTS_FROM_MS);
      if (!before || !more) continue;
      const sounds = said.some((w) => w.from - away < reaches + LIMITS.quieter && w.to - away > reaches), was = turns.findLast((t) => t.at < reaches)?.what;
      if (sounds && was !== 'quieter' && was !== 'silent') { const late = Math.min(after('quieter', reaches - 20), after('silent', reaches - 20)) - reaches; add('quieter', Math.max(0, late), late <= LIMITS.quieter); }
      const stopped = after('silent') - reaches;
      if (s.words <= SHORT) { add('short answer stops nothing', stopped, stopped > STOPS_WITHIN_MS); continue; }
      const speaksOn = said.some((w) => w.from > reaches + away + SPEAKS_ON_AFTER_MS && w.from < s.to + 2 * away);
      if (s.to - s.from < INTERRUPTS_FROM_MS) continue;
      add('interruption stops it', stopped < STOPS_WITHIN_MS ? 1 : 0, stopped < STOPS_WITHIN_MS || !speaksOn);
      if (stopped >= STOPS_WITHIN_MS) continue;
      add('gives way', stopped, stopped <= LIMITS.givesWay);
      const on = turns.find((t) => t.what === 'goes on' && t.at > s.to + away - 200);
      if (on) add('goes on', on.at - s.to - away, on.at - s.to - away <= LIMITS.goesOn);
    }
  }
  const translated = r.languages === 'two' ? has(they, 'speak') || has(me, 'listen') : has(they, 'speak');
  const target: Language = they.language === 'de' ? 'en' : 'de', voiced = ear.filter((w) => w.by !== 'person');
  // until the other side's app has been heard, nobody can know that it translates too: what was said before that may be heard twice
  const twoApps = has(they, 'speak') && has(me, 'listen'), knownAt = twoApps ? ear.filter((w) => w.by === 'their voice')[KNOWN_BY_WORDS - 1]?.from ?? Infinity : 0;
  let lost = 0, twice = 0, clause = Infinity;
  const starts: number[] = [];
  for (const [i, w] of they.heard.said.entries()) {
    const inTarget = into(w.text, target), times = [inTarget, w.text].map((text) => voiced.filter((x) => x.text === text)), live = ear.some((x) => x.by === 'person' && x.text === w.text);
    if (translated ? !times.flat().length : !live) lost++;
    if (times.some((t) => t.length > 1) && w.from >= knownAt) twice++;
    const next = they.heard.said[i + 1], first = Math.min(...times.flat().map((x) => x.from));
    clause = Math.min(clause, first);
    if (next && next.from - w.to < 700 && (i + 1) % CLAUSE_WORDS !== 0) continue;
    if (Number.isFinite(clause)) starts.push(clause - w.to - CALL_MS);
    clause = Infinity;
  }
  add('no word lost', lost, lost === 0);
  add('no word twice', twice, twice === 0);
  if (starts.length) { const p50 = starts.sort((x, y) => x - y)[Math.floor(starts.length / 2)]!; add('translation begins', p50, p50 <= LIMITS.translation); }
  for (const s of me.heard.speeds) if (s > LIMITS.speed) add('speed', s, false);
  add('speed', Math.max(1, ...me.heard.speeds), me.heard.speeds.every((s) => s <= LIMITS.speed));
  return out;
}
