// Reading a question on this Mac, no model: whether a sentence is a question (Home's one box asks or prepares a meeting) and which
// time window it names ("in October", "last week", "вчера", "先月"). Ask's search (recall/library.ts) narrows by that window. No
// language is written here: month, weekday and relative-day words come from the system's locale data for the person's
// languages (text/locale.ts); with a model key the question is read by a model instead (recall/question.ts).
import { calendarOf, endsAsQuestion, monthIn, personLocales, relativeIn } from '../text/locale.ts';

/** A question, not a meeting to prepare: it ends with a question mark of any script. A question typed without one is read as a
 *  meeting to prepare; the window shows what it understood and the person can correct it. */
export function isQuestion(s: string): boolean { return endsAsQuestion(s); }

const pad = (n: number) => String(n).padStart(2, '0');
/** The time window a question names, in the person's local days ("2026-10-01".."2026-10-31"), or null for all time. */
export function window(q: string, nowLocal: string, locales: string[] = personLocales()): { from: string; to: string } | null {
  const cal = calendarOf(locales), [y, mo, d] = nowLocal.slice(0, 10).split('-').map(Number) as [number, number, number];
  const day = (dt: Date) => dt.toISOString().slice(0, 10), base = new Date(Date.UTC(y, mo - 1, d));
  const add = (n: number) => { const x = new Date(base); x.setUTCDate(x.getUTCDate() + n); return x; };
  const monthSpan = (yy: number, m: number) => ({ from: `${yy}-${pad(m)}-01`, to: day(new Date(Date.UTC(yy, m, 0))) });
  const rel = relativeIn(q, cal);
  if (rel?.unit === 'day') return { from: day(add(rel.n)), to: day(add(rel.n)) };
  if (rel?.unit === 'week') { const wd = (base.getUTCDay() + 6) % 7; return rel.n < 0 ? { from: day(add(-wd - 7)), to: day(add(-wd - 1)) } : { from: day(add(-wd)), to: day(base) }; }
  if (rel?.unit === 'month') { if (rel.n >= 0) return monthSpan(y, mo); const m = mo === 1 ? 12 : mo - 1; return monthSpan(mo === 1 ? y - 1 : y, m); }
  // a month by its name: the last one that has begun (asked in December, "October" is this year's; asked in March, last year's)
  const m = monthIn(q, cal);
  if (m) return monthSpan(m > mo ? y - 1 : y, m);
  return null;
}
