// The check of an Ask answer before it shows, the same in every language: the reader writes every number, amount and date in
// digits (its instructions say so), and a sentence with a number that is not in what was read is dropped whole, since a fragment
// would read as a different claim.

export type FilterCtx = { briefClients: string[]; allowedNumbersText: string[]; strictNumbersText?: string[]; passedCardIds: string[]; allowedCommitmentCards: string[] };
export type FilterResult = { text: string; removed: string[] };

/** Any script's digits as ASCII digits: "４２" and "٤٢" are 42. Unicode keeps each script's ten digits in a row. */
const asciiDigits = (t: string): string => t.replace(/\p{Nd}/gu, (c) => { let z = c.codePointAt(0)!; const cp = z;
  while (/\p{Nd}/u.test(String.fromCodePoint(z - 1))) z--; return String((cp - z) % 10); });
/** "1,200", "1 200" and "1200" are one number; "3.5" and "3,5" are one number. A space joins digits only as a thousands separator
 *  (groups of 3 digits, never a tab or a line break): "1200 1500" are two numbers. A leading zero is not part of the number: "05" is 5,
 *  "09:30" is 9 and 30. */
const numbersIn = (t: string): string[] => (asciiDigits(t).match(/(?:\d{1,3}(?:\p{Zs}\d{3})+(?!\d)|\d+)(?:[.,]\d+)*/gu) ?? []).map((n) => n.replace(/\p{Zs}/gu, '').replace(/,(?=\d{3}\b)/g, '').replace(',', '.').replace(/^0+(?=\d)/, ''));

/** Between two sentences: a dot inside a number ("3.5") or a name ends none. */
const BETWEEN_SENTENCES = /(?<=[.!?])\s+|(?<=[。！？])\s*/u;
/** The start of a list item or heading: layout, not something the answer says, so its number is not checked. */
const LAYOUT = /^\s*(?:[-*+•]\s+|\d{1,3}[.)]\s+|#{1,6}\s+)?/u;

export function filterText(text: string, ctx: FilterCtx, _clientTag?: string, _opt: object = {}): FilterResult {
  const allowed = new Set(ctx.allowedNumbersText.flatMap(numbersIn));
  const removed: string[] = [];
  const lines = text.split('\n').flatMap((line) => {
    const layout = LAYOUT.exec(line)![0], said = line.slice(layout.length), before = removed.length;
    const keep = said.split(BETWEEN_SENTENCES).filter((s) => {
      const bad = numbersIn(s).filter((n) => !allowed.has(n));
      removed.push(...bad.map((n) => `number:${n}`));
      return bad.length === 0;
    });
    if (removed.length === before) return [line];
    return keep.join('').trim() ? [layout + keep.join(' ').trim()] : [];
  });
  return { text: removed.length ? lines.join('\n').trim() : text, removed };
}

/** How an answer is laid out: the window draws exactly these marks (AnswerText in the app). */
export const LAYOUT_RULE = ' Lay the answer out to be read at a glance, in Markdown inside the JSON string: short paragraphs with an empty line (\\n\\n) between them; several items, steps or people as a list, one per line starting with "- "; the few words that matter most in **bold**. A simple question gets one or two plain sentences with no list. No headings, tables, links or code blocks.';

/** Every reader's instructions end with this, so the check above covers numbers and dates in every language. */
export const DIGITS_RULE = ' Write every number, amount and date in digits (12, 3.5, 2026-12-18), never in words, in any language.';

export const counters = {};
