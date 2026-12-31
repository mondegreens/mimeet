// Dates and times as one thing each: the day of a meeting lets an answer name that day, in digits or with the month's name in any
// language, and gives no other 5 a pass. Month names come from the system's locale data, never from a list here.

export type Day = { y: number; m: number; d: number };
const YEAR_MIN = 1900, YEAR_MAX = 2100;
export const isYear = (n: number): boolean => n >= YEAR_MIN && n <= YEAR_MAX;
const day = (y: number, m: number, d: number): Day[] => (isYear(y) && m >= 1 && m <= 12 && d >= 1 && d <= 31 ? [{ y, m, d }] : []);

/** What stands in place of something already dealt with: as long as it was, so places in the text stay right, and no digit or space. */
export const covered = (s: string): string => '\u0001'.repeat(s.length);

const FULL_DATE = /(?<!\d)(?:(\d{4})([-/.])(\d{1,2})\2(\d{1,2})|(\d{1,2})([-/.])(\d{1,2})\6(\d{4}))(?!\d)/g;
/** Goes over the dates written in digits; 05/12/2026 is read both ways round. `each` returns what to put in the date's place. */
export function eachDate(t: string, each: (days: Day[], written: string, at: number) => string): string {
  return t.replace(FULL_DATE, (w: string, y1, _s1, m1, d1, a, _s2, b, y2, at: number) => {
    const days = y1 ? day(+y1, +m1, +d1) : [...day(+y2, +b, +a), ...(a === b ? [] : day(+y2, +a, +b))];
    return days.length ? each(days, w, at) : w;
  });
}
const YEAR_MONTH = /(?<![\d/.-])(?:(\d{4})-(\d{2})|(\d{1,2})\/(\d{4}))(?![\d/-])/g;
/** The same for a month of a year: 2026-12, 12/2026. */
export function eachMonth(t: string, each: (y: number, m: number, written: string) => string): string {
  return t.replace(YEAR_MONTH, (w: string, y1, m1, m2, y2) => { const y = +(y1 ?? y2), m = +(m1 ?? m2); return isYear(y) && m >= 1 && m <= 12 ? each(y, m, w) : w; });
}
/** The same for a day with no year: 12/5, 05.12, 5.12. (a bare "5.12" is a number). */
const DAY_MONTH = /(?<![\d/.,])(\d{1,2})(?:\/(\d{1,2})|\.(\d{1,2})(\.(?!\d))?)(?![\d/]|[.,]\d)/g;
export function eachShortDay(t: string, each: (either: [number, number][], written: string) => string): string {
  return t.replace(DAY_MONTH, (w: string, a: string, b1, b2, dot) => {
    const b: string = b1 ?? b2;
    if (b2 !== undefined && !dot && !a.startsWith('0') && !b.startsWith('0')) return w;
    return each([[+b, +a], [+a, +b]], w);
  });
}
const TIME = /(?<![\d:.,])(\d{1,2}):(\d{2})(?::(\d{2}))?(?![\d:])/g;
/** The same for times: 9:30, 15:00:07. */
export function eachTime(t: string, each: (h: number, min: number, withSeconds: boolean, written: string, at: number) => string): string {
  return t.replace(TIME, (w: string, h, min, s, at: number) => (+h <= 24 && +min < 60 && (s === undefined || +s < 60) ? each(+h, +min, s !== undefined, w, at) : w));
}
/** A time as people say it, morning and afternoon alike: 15:30 and 3:30 are one. */
export const clockKey = (h: number, min: number): number => (h % 12) * 60 + min;

// ---- month names ----
/** How far a day may stand from the month's name: "5th of December", "5 de diciembre", "December the 5th". */
const GAP = '[^\\d\\n]{0,6}?', RANGE = '(?:\\p{Zs}?[-–—]\\p{Zs}?(\\d{1,2}))?';
/** A shorter name is also the start of other words ("mar" of "market"), so it counts only as a whole word. */
const LONG_NAME = 5;
export type MonthNames = { byName: Map<string, number[]>; dayAndMonth: RegExp;
  /** whether a text names this day with its month, asked only at the places where the day's number stands */
  names: (t: string, m: number, d: number) => boolean };
let months: Promise<MonthNames> | null = null;
/** Read once, at the first answer with a number in it, a few languages at a time: a call goes on meanwhile. */
export function monthNames(): Promise<MonthNames> { return months ??= readMonthNames(); }
/** How long the names are read before other work gets its turn. */
const SLICE_MS = 4;
/** Every language this system has date words for, two letters each (and Filipino, whose code has three). */
function languages(): string[] {
  const az = 'abcdefghijklmnopqrstuvwxyz', codes = ['fil'];
  for (const a of az) for (const b of az) codes.push(a + b);
  return Intl.DateTimeFormat.supportedLocalesOf(codes);
}
/** One name can be two months: "listopada" is October in Croatian, November in Polish. */
async function readMonthNames(): Promise<MonthNames> {
  const byName = new Map<string, number[]>();
  const put = (name: string, m: number) => {
    const n = name.normalize('NFC').toLowerCase().replace(/\.$/, '').trim();
    if (!/\p{L}/u.test(n) || [...n].length < 2) return;
    const had = byName.get(n); if (!had) byName.set(n, [m]); else if (!had.includes(m)) had.push(m);
  };
  let since = performance.now();
  for (const l of languages()) for (const month of ['long', 'short'] as const) for (const form of [{ month }, { month, day: 'numeric' }] as const) {
    if (performance.now() - since > SLICE_MS) { await new Promise((go) => setImmediate(go)); since = performance.now(); }
    const f = new Intl.DateTimeFormat(`${l}-u-ca-gregory-nu-latn`, { ...form, timeZone: 'UTC' });
    for (let m = 1; m <= 12; m++) {
      const parts = f.formatToParts(new Date(Date.UTC(2026, m - 1, 5))), i = parts.findIndex((p) => p.type === 'month');
      if (i < 0) continue;
      const name = parts[i]!.value, sign = /^\p{L}/u.exec(parts[i + 1]?.type === 'literal' ? parts[i + 1]!.value : '');
      // Japanese and Chinese write the month as a number and a sign: "12" + "月"
      put(/^\d+$/.test(name) && sign ? name + sign[0] : name, m);
    }
  }
  // a name starts its word; one that starts with a number may follow a letter ("2026年12月5日")
  const starts = '(?<!\\d)(?:(?=\\d)|(?<!\\p{L}))';
  const anyOf = (names: string[]): string => {
    const whole = (n: string) => /^\d/.test(n) || [...n].length >= LONG_NAME, longestFirst = [...names].sort((x, y) => y.length - x.length);
    const either = (ns: string[]) => `(?:${ns.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') || '(?!)'})`;
    return `(?:${either(longestFirst.filter(whole))}|${either(longestFirst.filter((n) => !whole(n)))}(?!\\p{L}))`;
  };
  const name = `(${anyOf([...byName.keys()])})`;
  const names = (t: string, m: number, d: number): boolean => {
    const month = `${starts}${anyOf([...byName].filter(([, ms]) => ms.includes(m)).map(([n]) => n))}`;
    return new RegExp(`(?<!\\d)0?${d}(?!\\d)(?:${GAP}${month}|(?<=${month}${GAP}0?${d}))`, 'iu').test(t);
  };
  return { byName, names, dayAndMonth: new RegExp(`(?<!\\d)(\\d{1,2})${RANGE}${GAP}${starts}${name}|${starts}${name}${GAP}(?<!\\d)(\\d{1,2})(?!\\d)${RANGE}`, 'giu') };
}
/** Goes over the days written beside a month's name: "December 5", "5–7 декабря", "12月5日". */
export function eachNamedDay(t: string, names: MonthNames, each: (months: number[], days: number[], written: string, at: number) => string): string {
  return t.replace(names.dayAndMonth, (w: string, d1, d2, n1, n2, d3, d4, at: number) =>
    each(names.byName.get(String(n1 ?? n2).toLowerCase()) ?? [], [d1 ?? d3, d2 ?? d4].filter((x) => x !== undefined).map(Number), w, at));
}

// ---- the year of a day ----
const DAY_MS = 86_400_000, HALF_YEAR = 183;
/** A day said without its year is the one nearest to when it was said. */
export const isNear = (a: Day, b: Day): boolean => Math.abs(Date.UTC(a.y, a.m - 1, a.d) - Date.UTC(b.y, b.m - 1, b.d)) <= HALF_YEAR * DAY_MS;
/** A place in a text and what to write there instead. */
export type Edit = { start: number; end: number; put: string };
/** The year beside a day written with its month's name: "5 January 2027", "le 5 janvier 2027", "2027年1月5日". */
const YEAR_AFTER = /^([^\d\n]{0,8})(\d{4})(?!\d)/, YEAR_BEFORE = /(?<!\d)(\d{4})[^\d\n]{0,2}$/, YEAR_REACH = 14;
/** Goes over the years written beside a day with its month's name: the days it can be, and where the year stands. */
export function eachYearOfNamedDay(t: string, names: MonthNames, each: (days: Day[], at: number) => void): void {
  eachNamedDay(t, names, (ms, ds, w, at) => {
    const after = YEAR_AFTER.exec(t.slice(at + w.length, at + w.length + YEAR_REACH)), before = YEAR_BEFORE.exec(t.slice(Math.max(0, at - YEAR_REACH), at));
    const y = Number(after?.[2] ?? before?.[1]);
    if (isYear(y)) each(ms.flatMap((m) => ds.map((d) => ({ y, m, d }))), after ? at + w.length + after[1]!.length : at - before![0].length);
    return w;
  });
}
/** The years of the dates in a text that `guessed` calls a guess, each taken out: a date in digits goes on without it, elsewhere "…"
 *  stands for it, since the words around a year differ from language to language. */
export function guessedYears(t: string, names: MonthNames, guessed: (days: Day[]) => boolean): Edit[] {
  const out: Edit[] = [];
  const rest = eachDate(t, (days, w, at) => {
    if (guessed(days)) {
      const first = /^\d{4}./.exec(w)?.[0], last = /[-/]?\d{4}$/.exec(w)?.[0] ?? '';
      out.push(first ? { start: at, end: at + first.length, put: '' } : { start: at + w.length - last.length, end: at + w.length, put: '' });
    }
    return covered(w);
  });
  eachYearOfNamedDay(rest, names, (days, at) => { if (guessed(days)) out.push({ start: at, end: at + 4, put: '…' }); });
  return out;
}
