// Dates, times and spans written the way the person's languages write them, read without a model and without any language in the
// code: every pattern is built from the system's own formats (ICU through Intl) for the person's languages, so "5
// декабря", "December 5", "5. Dezember", "12月5日", "3 PM", "午後3時", "3 дня", "in 20 minutes", "через 20 минут", "90 Minuten"
// are read by the same code. What a sentence means beyond that (who, what about, which files) is the model's to read.
import { calendarOf, type Calendar } from './locale.ts';

export type Lexicon = {
  cal: Calendar;
  /** a day of a month: groups day and month (a month name, mapped through cal.months) or monthnum (written as a number, "12月5日") */
  dayMonth: RegExp[];
  /** a time on the 24-hour clock written with a word ("14 Uhr", "14時"): groups hour, minute (optional) */
  time24: RegExp[];
  /** a time of day with its day period: groups hour, minute (optional), period */
  timeWithPeriod: RegExp[];
  /** a day period → whether its hours are after noon (true), before (false) */
  periods: Map<string, boolean>;
  /** "in 20 minutes" / "in 2 hours": group n */
  inMinutes: RegExp[]; inHours: RegExp[];
  /** "20 minutes" / "2 hours" (a span): group n */
  minutes: RegExp[]; hours: RegExp[];
};

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A literal of a format, loose about its spaces (ICU writes a narrow no-break space before "PM"; people type a space or none). */
const literal = (s: string) => s.split(/[\s\u00a0\u202f]+/).map(esc).join('[\\s\\u00a0\\u202f]*');
const alt = (xs: Iterable<string>) => [...new Set(xs)].filter(Boolean).sort((a, b) => b.length - a.length).map(esc).join('|');
/** Numbers whose plural forms differ between languages (one, few, many, other). */
const PLURAL_SAMPLES = [1, 2, 3, 5, 7, 11, 21, 22, 25];

const lexicons = new Map<string, Lexicon>();
export function lexiconOf(locales: string[]): Lexicon {
  const key = locales.join(','); const hit = lexicons.get(key); if (hit) return hit;
  const cal = calendarOf(locales);
  const months = alt(cal.months.keys());
  const lx: Lexicon = { cal, dayMonth: [], time24: [], timeWithPeriod: [], periods: new Map(), inMinutes: [], inHours: [], minutes: [], hours: [] };
  const add = (list: RegExp[], src: string) => { if (!list.some((r) => r.source === src)) list.push(new RegExp(src, 'iu')); };
  for (const loc of locales) {
    // a day of a month, as the locale writes it: its parts in its order, the month as any name the calendar knows
    for (const style of ['long', 'short'] as const) {
      const parts = new Intl.DateTimeFormat(loc, { month: style, day: 'numeric', timeZone: 'UTC' }).formatToParts(new Date(Date.UTC(2026, 11, 5, 12)));
      add(lx.dayMonth, parts.map((p) => p.type === 'day' ? '(?<![\\d:.])(?<day>\\d{1,2})(?![\\d]|[:.]\\d)' : p.type === 'month' ? (/^\p{N}+$/u.test(p.value) ? '(?<monthnum>\\d{1,2})' : `(?<month>${months})`) : literal(p.value)).join(''));
    }
    // the 24-hour clock, when the locale writes the hour with a word ("14 Uhr", "14時"); a bare number is no time
    const h24 = new Intl.DateTimeFormat(loc, { hour: 'numeric', hourCycle: 'h23', timeZone: 'UTC' }).formatToParts(new Date(Date.UTC(2026, 0, 5, 14)));
    if (h24.some((x) => x.type === 'literal' && /\p{L}/u.test(x.value))) add(lx.time24, h24.map((x) => x.type === 'hour' ? '(?<hour>\\d{1,2})(?:[:.](?<minute>\\d{2}))?' : literal(x.value)).join(''));
    // day periods: AM/PM and the longer ones ("in the afternoon", "дня", "午後"), each with the hours it covers
    const hoursOf = new Map<string, number[]>();
    for (const opt of [{ hour12: true }, { dayPeriod: 'long' }, { dayPeriod: 'short' }, { dayPeriod: 'narrow' }] as Intl.DateTimeFormatOptions[]) {
      const f = new Intl.DateTimeFormat(loc, { hour: 'numeric', timeZone: 'UTC', ...opt });
      for (let h = 0; h < 24; h++) {
        const ps = f.formatToParts(new Date(Date.UTC(2026, 0, 5, h)));
        const p = ps.find((x) => x.type === 'dayPeriod')?.value.toLocaleLowerCase(); if (!p) continue;
        hoursOf.set(p, [...(hoursOf.get(p) ?? []), h]);
        if (h === 15) add(lx.timeWithPeriod, ps.map((x) => x.type === 'hour' ? '(?<hour>\\d{1,2})(?:[:.](?<minute>\\d{2}))?' : x.type === 'dayPeriod' ? '(?<period>@P@)' : literal(x.value)).join(''));
      }
    }
    for (const [p, hs] of hoursOf) {
      const pm = hs.every((h) => h >= 12), am = hs.every((h) => h < 12);
      // a one-letter period ("n" for noon) is too easily another word
      if ((pm || am) && [...p.replace(/\./g, '')].length > 1) { lx.periods.set(p, pm); const bare = p.replace(/\./g, ''); if (bare !== p) lx.periods.set(bare, pm); }
    }
    // spans and "in N minutes", in every plural form of the locale
    const rtf = new Intl.RelativeTimeFormat(loc, { numeric: 'always' });
    for (const n of PLURAL_SAMPLES) {
      const pat = (s: string) => { const i = s.indexOf(String(n)); return i < 0 ? literal(s) : `${literal(s.slice(0, i))}(?<n>\\d+)${literal(s.slice(i + String(n).length))}`; };
      add(lx.inMinutes, pat(rtf.format(n, 'minute'))); add(lx.inHours, pat(rtf.format(n, 'hour')));
      add(lx.minutes, pat(new Intl.NumberFormat(loc, { style: 'unit', unit: 'minute', unitDisplay: 'long' }).format(n)));
      add(lx.hours, pat(new Intl.NumberFormat(loc, { style: 'unit', unit: 'hour', unitDisplay: 'long' }).format(n)));
      add(lx.minutes, pat(new Intl.NumberFormat(loc, { style: 'unit', unit: 'minute', unitDisplay: 'short' }).format(n)));
    }
  }
  const periods = alt(lx.periods.keys());
  lx.timeWithPeriod = periods ? lx.timeWithPeriod.map((r) => new RegExp(r.source.replace('@P@', periods), 'iu')) : [];
  lexicons.set(key, lx); return lx;
}

/** The first match of any of the patterns, by its place in the text. */
export function firstOf(text: string, rs: RegExp[]): RegExpExecArray | null {
  let best: RegExpExecArray | null = null;
  for (const r of rs) { const m = r.exec(text); if (m && (!best || m.index < best.index)) best = m; }
  return best;
}
/** Every match of any of the patterns, for telling one value from two different ones. */
export function allOf(text: string, rs: RegExp[]): RegExpExecArray[] {
  const out: RegExpExecArray[] = [];
  for (const r of rs) { const g = new RegExp(r.source, r.flags.includes('g') ? r.flags : `${r.flags}g`); for (const m of text.matchAll(g)) out.push(m as RegExpExecArray); }
  return out.sort((a, b) => a.index - b.index);
}
