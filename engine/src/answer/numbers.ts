// The numbers a text holds, whatever script and notation they are written in, so that "1.200,50", "1 200.50" and "1200.5" are one
// number. A text that was read gives every number it can stand for; an answer is read strictly, as the numbers it writes.

/** A digit's value by its character: Unicode keeps each script's ten digits in a row. */
const digitValue = new Map<string, string>();
function valueOf(c: string): string {
  let v = digitValue.get(c);
  if (v === undefined) {
    const cp = c.codePointAt(0)!; let first = cp;
    while (/\p{Nd}/u.test(String.fromCodePoint(first - 1))) first--;
    v = String((cp - first) % 10); digitValue.set(c, v);
  }
  return v;
}
/** Any script's digits as ASCII digits ("４２" and "٤٢" are 42), with the separators written between them in those scripts. */
export function asciiDigits(t: string): string {
  return t.replace(/(?![0-9])\p{Nd}/gu, valueOf).replace(/(?<=\d)٬(?=\d)/g, ',').replace(/(?<=\d)٫(?=\d)/g, '.').replace(/(?<=\d)，(?=\d{3}(?!\d))/g, ',');
}

/** One way to write a value: no leading zeros, no zeros at the end of the decimals. */
function canon(whole: string, decimals = ''): string {
  const w = whole.replace(/^0+(?=\d)/, ''), d = decimals.replace(/0+$/, '');
  return d ? `${w}.${d}` : w;
}

/** Digits with the marks that may stand inside one number; a space is looked at apart, since it also stands between two numbers. */
const TOKEN = /\d+(?:[.,'’]\d+)*/g;
const allSame = (s: string): boolean => [...s].every((c) => c === s[0]);
/** Groups as thousands are written: 1,200,000, or 12,00,000 as in India. */
const grouped = (g: string[]): boolean => !g[0]!.startsWith('0') && ((g[0]!.length <= 3 && g.slice(1).every((x) => x.length === 3))
  || (g.length > 2 && g[0]!.length <= 2 && g.slice(1, -1).every((x) => x.length === 2) && g.at(-1)!.length === 3));
/** The values one token can stand for: "1.200" is 1200 or 1.2, by who wrote it. None when it is no single number ("10,20,30", "1.10.2"). */
function valuesOf(token: string): string[] {
  const marks = token.replace(/\d/g, '').replace(/’/g, "'"), g = token.split(/\D/);
  if (!marks) return [canon(token)];
  const out: string[] = [], last = marks.at(-1)!, before = marks.slice(0, -1);
  if (allSame(marks) && grouped(g)) out.push(canon(g.join('')));
  if (last !== "'" && (!before || (allSame(before) && before[0] !== last && grouped(g.slice(0, -1))))) out.push(canon(g.slice(0, -1).join(''), g.at(-1)));
  return out;
}

export type Found = { start: number; end: number; values: string[]; parts: string[] };
type Token = { start: number; end: number; text: string; spaceBefore: string };
const HEAD = /^[1-9]\d{0,2}$/, GROUP = /^\d{3}$/, LAST_GROUP = /^\d{3}(?:[.,]\d+)?$/;
/** Spaces that are only ever a thousands separator between digits: they are typed to keep one number on one line. */
const HARD_SPACE = /[\u00a0\u202f]/;
/** Groups in the longest number written with spaces: 999 999 999 999 999. */
const GROUPS_MAX = 5;

function* runsOf(t: string): Generator<Token[]> {
  let run: Token[] = [];
  for (const m of t.matchAll(TOKEN)) {
    const prev = run.at(-1), between = prev ? t.slice(prev.end, m.index) : '';
    const joined = prev !== undefined && between.length === 1 && /\p{Zs}/u.test(between);
    if (prev && !joined) { yield run; run = []; }
    run.push({ start: m.index, end: m.index + m[0].length, text: m[0], spaceBefore: joined ? between : '' });
  }
  if (run.length) yield run;
}
const joinedValue = (run: Token[], from: number, to: number): string => {
  const [whole, decimals = ''] = run.slice(from, to + 1).map((x) => x.text).join('').split(/[.,]/); return canon(whole!, decimals);
};

/** Adds every number a text that was read can stand for. "42 000" is one number; "150 300" is 150300, or 150 beside 300 as in a
 *  table, so it gives all three. */
export function addNumbers(t: string, into: Set<string>): void {
  for (const run of runsOf(t)) {
    // tied[i]: token i can only be read as the next group of the number before it
    const chain: boolean[] = [], tied: boolean[] = [];
    run.forEach((x, i) => {
      const goesOn = i > 0 && chain[i - 1]! && LAST_GROUP.test(x.text);
      tied[i] = goesOn && (x.text.startsWith('0') || HARD_SPACE.test(x.spaceBefore));
      chain[i] = HEAD.test(x.text) || (goesOn && GROUP.test(x.text));
    });
    for (let i = 0; i < run.length; i++) {
      if (!tied[i] && !tied[i + 1]) {
        const token = run[i]!.text, values = valuesOf(token);
        for (const v of values) into.add(v);
        if (!values.length) { into.add(token); for (const p of token.split(/\D/)) into.add(canon(p)); }
      }
      if (tied[i] || !HEAD.test(run[i]!.text)) continue;
      for (let j = i + 1; j < run.length && j < i + GROUPS_MAX && LAST_GROUP.test(run[j]!.text); j++) {
        if (!tied[j + 1]) into.add(joinedValue(run, i, j));
        if (!GROUP.test(run[j]!.text)) break;
      }
    }
  }
}

/** The numbers an answer writes, where they stand. Groups that can be one number are one number: an answer that says "12 300" is not
 *  held by a 12 here and a 300 there. */
export function numbersOf(t: string): Found[] {
  const out: Found[] = [];
  for (const run of runsOf(t)) {
    for (let i = 0; i < run.length; i++) {
      let j = i;
      if (HEAD.test(run[i]!.text)) while (j + 1 < run.length && GROUP.test(j === i ? '000' : run[j]!.text) && LAST_GROUP.test(run[j + 1]!.text)) j++;
      const token = run[i]!.text;
      if (j > i) out.push({ start: run[i]!.start, end: run[j]!.end, values: [joinedValue(run, i, j)], parts: [] });
      else { const values = valuesOf(token); out.push({ start: run[i]!.start, end: run[i]!.end, values: values.length ? values : [token], parts: values.length ? [] : token.split(/\D/).map((p) => canon(p)) }); }
      i = j;
    }
  }
  return out;
}

/** A telephone or account number: at least seven digits, in at least three groups or in one. It is the same number however it is grouped. */
const LONG = /\d[\d\p{Zs}()\-./]{5,28}\d/gu;
const LONG_DIGITS = 7, LONG_GROUPS = 3;
export function* longNumbers(t: string): Generator<{ start: number; end: number; digits: string }> {
  for (const m of t.matchAll(LONG)) {
    const groups = m[0].match(/\d+/g)!, digits = groups.join('');
    if (digits.length >= LONG_DIGITS && (groups.length === 1 || groups.length >= LONG_GROUPS)) yield { start: m.index, end: m.index + m[0].length, digits };
  }
}
