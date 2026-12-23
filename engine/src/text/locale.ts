// Words, names and dates read the same way in every language: the code holds no word list of any language. Words come
// from the system's own word breaker (ICU through Intl.Segmenter, which splits Japanese and Chinese by its dictionary too); month,
// weekday and "yesterday"/"last week" words come from the system's own locale data (ICU through Intl) for the person's languages.
// Why the person's languages and not every locale: over all of ICU's locales everyday words are month names somewhere (German
// "du", English "here", "mars", "may"), so a question in German would be narrowed to a month nobody named.
import { execFileSync } from 'node:child_process';
import { langBase } from '../speech/lang.ts';

const SEG = new Intl.Segmenter(undefined, { granularity: 'word' });
/** Scripts written without spaces: a phrase of them is found inside a longer run of letters. */
export const NO_SPACES = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
/** Letters of a script that carries meaning in one sign (a single Han sign is a word). */
const IDEOGRAPH = /\p{Script=Han}/u;

/** The words of a text, lower case, in one Unicode form, as the system's word breaker splits them. */
export function wordsOf(text: string): string[] {
  const out: string[] = [];
  for (const s of SEG.segment(text.normalize('NFC').toLocaleLowerCase())) if (s.isWordLike) out.push(s.segment);
  return out;
}
/** A word worth searching by: two signs or more, or one sign of a script whose one sign is a word. Numbers count. */
export const searchable = (w: string): boolean => [...w].length >= 2 || IDEOGRAPH.test(w);
/** Letters a word is compared by, so its endings do not matter: the first five, for every alphabet ("budget", "budgets"; "бюджет",
 *  "бюджету"; "Haushalt", "Haushalts"). A shorter word is compared whole. */
export const STEM_LEN = 5;
export const stemOf = (w: string): string => [...w].slice(0, STEM_LEN).join('');

/** Whether `word` is a form of `name`: the same word, or the name with another ending. The name's letters but the last one start the
 *  word (at least three letters stay), and the word is at most two letters longer than the name ("Anna", "Annas", "Анной", "Анну",
 *  "Марком"; three would let "Mark" find "market"'s cousins too often). Case and Unicode form aside. */
export function nameForm(word: string, name: string): boolean {
  const w = word.normalize('NFC').toLocaleLowerCase(), n = name.normalize('NFC').toLocaleLowerCase().trim();
  if (!w || !n) return false;
  if (w === n) return true;
  const nl = [...n], wl = [...w];
  if (nl.length < 4 || wl.length > nl.length + 2 || wl.length < nl.length - 1) return false;
  return w.startsWith(nl.slice(0, nl.length - 1).join(''));
}
/** Whether a text names `name` (any of its words is a form of it; a name of several words matches by its first word). A name in a
 *  script written without spaces is found as written: the word breaker splits a name it does not know ("ローリ" → "ロー", "リ"). */
export function namesIn(text: string, name: string): boolean {
  const n = name.normalize('NFC').toLocaleLowerCase().trim();
  if (NO_SPACES.test(n)) return text.normalize('NFC').toLocaleLowerCase().includes(n.split(/\s+/)[0]!);
  const first = wordsOf(name)[0]; if (!first) return false;
  return wordsOf(text).some((w) => nameForm(w, first));
}

// ---- common words, learnt ----
/** At least this many texts before their word counts say which words are common. */
export const COMMON_MIN = 20;
/** A stem in more than this share of the texts is common: sharing it tells nothing ("the", "это", "und", "の"). */
export const COMMON_SHARE = 0.15;
/** Below COMMON_MIN texts the counts say little: words of this many signs or fewer count as common then (in most alphabets the
 *  short words are the function words), except a word of a script whose one sign is a word. */
const SHORT_COMMON = 3;
/** A word short enough to be a function word where counts cannot tell (SHORT_COMMON). */
export const shortWord = (w: string): boolean => [...w].length <= SHORT_COMMON && !IDEOGRAPH.test(w);
/** The words (or stems) common in these texts, learnt from them: a stop list of the person's own languages, from the person's own
 *  record, never written into the code. */
export function commonWords(texts: Iterable<Set<string>>): (stem: string) => boolean {
  const df = new Map<string, number>(); let n = 0;
  for (const t of texts) { n++; for (const w of t) df.set(w, (df.get(w) ?? 0) + 1); }
  const short = shortWord;
  if (n < COMMON_MIN) return short;
  return (w) => (df.get(w) ?? 0) > n * COMMON_SHARE || (short(w) && (df.get(w) ?? 0) > 1);
}

// ---- the person's languages ----
let macLocales: string[] | null = null;
/** The Mac's preferred languages (System Settings › General › Language & Region), read once. A Node process started by launchd has
 *  no LANG, so Intl's own default is not the person's. */
function macPreferred(): string[] {
  if (macLocales) return macLocales;
  macLocales = [];
  if (process.platform !== 'darwin') return macLocales;
  try {
    const out = execFileSync('defaults', ['read', '-g', 'AppleLanguages'], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] });
    macLocales = [...out.matchAll(/"?([A-Za-z]{2,3}(?:[-_][A-Za-z0-9]+)*)"?\s*,?\s*$/gm)].map((m) => m[1]!.replace(/_/g, '-')).filter((x) => x !== 'AppleLanguages');
  } catch { /* no defaults: Intl's default stands */ }
  return macLocales;
}
/** The languages whose dates and words the person uses: MC_LOCALES (tests), the speech languages set in config.json, the Mac's
 *  preferred languages, then Intl's default. Base codes, each once, only those the system has locale data for. */
export function personLocales(configured: string[] = []): string[] {
  const env = process.env.MC_LOCALES ? process.env.MC_LOCALES.split(',') : null;
  const raw = env ?? [...configured, ...macPreferred(), Intl.DateTimeFormat().resolvedOptions().locale];
  const bases = [...new Set(raw.map((x) => langBase(x)).filter(Boolean))];
  return Intl.DateTimeFormat.supportedLocalesOf(bases);
}

// ---- dates in the person's languages ----
export type RelUnit = 'day' | 'week' | 'month';
export type Calendar = {
  /** a month's name in any form the locale writes it (long, short, standalone, inside a date) → 1..12 */
  months: Map<string, number>;
  /** a weekday's name in any form → 0 (Sunday)..6 */
  weekdays: Map<string, number>;
  /** "yesterday", "last week", "先月"… → how many units from now */
  relative: { phrase: string; unit: RelUnit; n: number }[];
};
const calendars = new Map<string, Calendar>();
/** The month, weekday and relative-day words of these locales, built once per set of locales. */
export function calendarOf(locales: string[]): Calendar {
  const key = locales.join(','); const hit = calendars.get(key); if (hit) return hit;
  const cal: Calendar = { months: new Map(), weekdays: new Map(), relative: [] };
  // a month written as a bare number (the "12" of Japanese "12月5日") is no name: dates with it are read as numbers (text/when.ts);
  // nor is a name of one sign (Japanese short weekdays "月", "日" stand inside every date)
  const put = (m: Map<string, number>, w: string, v: number) => { const k = w.normalize('NFC').toLocaleLowerCase().replace(/[.,]$/, '').trim(); if (k && [...k].length > 1 && !/^\p{N}+$/u.test(k) && !m.has(k)) m.set(k, v); };
  for (const loc of locales) {
    for (const style of ['long', 'short'] as const) {
      const alone = new Intl.DateTimeFormat(loc, { month: style, timeZone: 'UTC' }), inDate = new Intl.DateTimeFormat(loc, { month: style, day: 'numeric', timeZone: 'UTC' });
      for (let m = 1; m <= 12; m++) {
        const d = new Date(Date.UTC(2026, m - 1, 15, 12));
        put(cal.months, alone.format(d), m);
        const part = inDate.formatToParts(d).find((x) => x.type === 'month'); if (part) put(cal.months, part.value, m);
      }
      const wd = new Intl.DateTimeFormat(loc, { weekday: style, timeZone: 'UTC' });
      // 4 Jan 2026 is a Sunday
      for (let i = 0; i < 7; i++) put(cal.weekdays, wd.format(new Date(Date.UTC(2026, 0, 4 + i, 12))), i);
    }
    const rtf = new Intl.RelativeTimeFormat(loc, { numeric: 'auto' });
    for (const [unit, ns] of [['day', [-2, -1, 0, 1, 2]], ['week', [-1, 0, 1]], ['month', [-1, 0, 1]]] as [RelUnit, number[]][]) {
      for (const n of ns) { const phrase = rtf.format(n, unit).normalize('NFC').toLocaleLowerCase();
        // "in 2 days" with a digit is no fixed phrase: only words such as "the day after tomorrow" are kept
        if (!/\d/.test(phrase) && !cal.relative.some((r) => r.phrase === phrase)) cal.relative.push({ phrase, unit, n }); }
    }
  }
  // the longest phrase first: "the day after tomorrow" before "tomorrow"
  cal.relative.sort((a, b) => b.phrase.length - a.phrase.length);
  calendars.set(key, cal); return cal;
}

/** Where a phrase stands in a text (lower case, one Unicode form), as a whole: not inside a longer word, except in a script
 *  written without spaces. -1 when it is not there. */
export function phraseAt(text: string, phrase: string): number {
  let from = 0;
  for (;;) {
    const i = text.indexOf(phrase, from); if (i < 0) return -1;
    if (NO_SPACES.test(phrase)) return i;
    const before = text.slice(0, i), after = text.slice(i + phrase.length);
    if (!/[\p{L}\p{N}]$/u.test(before) && !/^[\p{L}\p{N}]/u.test(after)) return i;
    from = i + 1;
  }
}

/** A word is a name in `names` (a month or weekday table): written as the locale writes it, or with another ending (the name's
 *  letters but its last two start the word, at least four of them, and the word is at most two letters longer: "жовтні" from
 *  "жовтня", "Oktobers"). A name of three letters or fewer counts only as written. */
export function nameIn(word: string, names: Map<string, number>): number | null {
  const hit = names.get(word); if (hit !== undefined) return hit;
  const wl = [...word];
  for (const [n, v] of names) {
    const nl = [...n]; if (nl.length < 5 || wl.length > nl.length + 2 || wl.length < nl.length - 2) continue;
    if (word.startsWith(nl.slice(0, Math.max(4, nl.length - 2)).join(''))) return v;
  }
  return null;
}

/** The month a text names, 1..12, or null. A short name ("May", "Mai", "май") is also an everyday word in some language, so it counts
 *  only beside a number ("3 May", "May 2026") or as the text's last word ("…in May?"). A name written with digits ("10月") counts when
 *  no digit stands before it. */
export function monthIn(text: string, cal: Calendar): number | null {
  const t = text.normalize('NFC').toLocaleLowerCase();
  for (const [n, v] of cal.months) if (/\d/.test(n)) { const i = phraseAt(t, n); if (i >= 0 && !/\d$/.test(t.slice(0, i))) return v; }
  const ws = wordsOf(t);
  for (let i = 0; i < ws.length; i++) {
    const w = ws[i]!; if (/^\d+$/.test(w)) continue;
    const m = nameIn(w, cal.months); if (m === null) continue;
    if ([...w].length > 3) return m;
    const beside = /^\d+$/.test(ws[i - 1] ?? '') || /^\d+$/.test(ws[i + 1] ?? '');
    if (beside || i === ws.length - 1) return m;
  }
  return null;
}
/** The weekday a text names, 0 (Sunday)..6, and where, or null. Same rules as months. */
export function weekdayIn(text: string, cal: Calendar): { day: number; at: number } | null {
  const t = text.normalize('NFC').toLocaleLowerCase(), ws = wordsOf(t);
  // a name in a script written without spaces is found as written ("木曜日" is split in two by the word breaker)
  for (const [n, v] of cal.weekdays) if (NO_SPACES.test(n) && [...n].length > 1) { const at = phraseAt(t, n); if (at >= 0) return { day: v, at }; }
  for (let i = 0; i < ws.length; i++) {
    const w = ws[i]!; const d = nameIn(w, cal.weekdays); if (d === null) continue;
    if ([...w].length <= 3 && !(i === ws.length - 1 || /^\d+$/.test(ws[i + 1] ?? ''))) continue;
    return { day: d, at: t.indexOf(w) };
  }
  return null;
}
/** The first relative date a text names ("yesterday", "last week", "先月"), or null. */
export function relativeIn(text: string, cal: Calendar): { unit: RelUnit; n: number } | null {
  const t = text.normalize('NFC').toLocaleLowerCase();
  let best: { unit: RelUnit; n: number; at: number } | null = null;
  for (const r of cal.relative) { const at = phraseAt(t, r.phrase); if (at >= 0 && (!best || at < best.at)) best = { unit: r.unit, n: r.n, at }; }
  return best ? { unit: best.unit, n: best.n } : null;
}

/** The text ends as a question (its last sign but closing quotes and brackets is a question mark of any script). */
export const endsAsQuestion = (text: string): boolean => /[?？؟⸮][\s"'”’»)\]」』]*$/u.test(text.trim());
