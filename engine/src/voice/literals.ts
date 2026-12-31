// Text that goes to a voice. The translated text is kept exactly as the translator wrote it; what the voice receives differs only
// where the synthesis models would read characters as control syntax: square brackets (performance tags), slashes (phoneme
// notation), angle brackets and braces (markup). Each such character is spoken by its name in the target language, so "[laughs]"
// is said, never performed. The full stops inside a row of one repeated word ("Yes. Yes. Yes.") become commas, so that a quick
// answer is said in one breath; every other character passes unchanged. Every span of the voice text maps back to the target text
// in UTF-16 and grapheme offsets, and a reassembly that loses, changes or adds anything is refused.
import { InterfaceError, graphemeBoundaries, type SampleRange, type SpeechRepresentation, type FinalKey } from './interfaces.ts';

/** Characters a tag-capable synthesis endpoint (v4 and v3 dialogue) may interpret instead of speaking. */
export const CONTROL_CHARACTERS: ReadonlySet<string> = new Set(['[', ']', '/', '<', '>', '{', '}']);
const CONTROL_PATTERN = /[[\]/<>{}]/u;
/** Characters a spoken label must never contain: control syntax, line breaks and other control codes. */
const LABEL_FORBIDDEN = /[[\]/<>{}\p{Cc}]/u;
const LABEL_MAX_LENGTH = 64;

export type ControlSpan = { kind: 'verbatim' | 'delimiter'; text: string; utf16: SampleRange };
export type SpokenLabels = Record<string, string>;

export const needsLabels = (text: string): boolean => CONTROL_PATTERN.test(text);
/** The distinct control characters of a text, in first-seen order: what a label request names. */
export const controlsOf = (text: string): string[] => [...new Set([...text].filter((c) => CONTROL_CHARACTERS.has(c)))];

/** Splits text into verbatim runs and single control characters; every character lands in exactly one span. */
export function tokenizeControls(text: string): ControlSpan[] {
  const spans: ControlSpan[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (!CONTROL_CHARACTERS.has(text[i]!)) continue;
    if (i > start) spans.push({ kind: 'verbatim', text: text.slice(start, i), utf16: { first: start, end_exclusive: i } });
    spans.push({ kind: 'delimiter', text: text[i]!, utf16: { first: i, end_exclusive: i + 1 } });
    start = i + 1;
  }
  if (start < text.length) spans.push({ kind: 'verbatim', text: text.slice(start), utf16: { first: start, end_exclusive: text.length } });
  return spans;
}

/** UTF-16 offset → grapheme index; an offset inside a grapheme is refused (a map never splits one). */
function graphemeIndex(text: string): (utf16: number) => number {
  const byUtf16 = new Map(graphemeBoundaries(text).map((b) => [b.utf16, b.grapheme]));
  return (utf16) => {
    const g = byUtf16.get(utf16);
    if (g === undefined) throw new InterfaceError('literal_check_failed', 'span boundary inside a grapheme');
    return g;
  };
}

/** Checks the serialization request's answer: exactly one usable label for each control character of the text, nothing else. */
export function checkLabels(controls: string[], labels: unknown): SpokenLabels {
  if (!labels || typeof labels !== 'object' || Array.isArray(labels)) throw new InterfaceError('literal_check_failed', 'labels not an object');
  const out: SpokenLabels = {};
  for (const [symbol, label] of Object.entries(labels as Record<string, unknown>)) {
    if (!controls.includes(symbol)) throw new InterfaceError('literal_check_failed', 'label for an absent character');
    if (typeof label !== 'string' || !label.trim() || label.length > LABEL_MAX_LENGTH || LABEL_FORBIDDEN.test(label)) {
      throw new InterfaceError('literal_check_failed', 'unusable label');
    }
    out[symbol] = label.trim();
  }
  for (const c of controls) if (!(c in out)) throw new InterfaceError('literal_check_failed', 'missing label');
  return out;
}

/** The full stop between a word and the same word again. A single letter with a stop is an initial, unless its script writes words so. */
const STOP_IN_A_ROW = /(?<![\p{L}\p{M}\p{N}])(\p{L}[\p{L}\p{M}]+|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])([.。])(?=\s*\1[.。,，](?!\2))/giu;
/** The same for a word of one letter, where no name follows the row. */
const STOP_IN_A_ROW_OF_LETTERS = /(?<![\p{L}\p{M}\p{N}.])(\p{L})\.(?=(?:\s+\1\.)*\s+\1\.?\s*$)/giu;
const inOneBreath = (text: string): string => text.replace(STOP_IN_A_ROW, (_, word: string, stop: string) => word + (stop === '。' ? '，' : ','))
  .replace(STOP_IN_A_ROW_OF_LETTERS, '$1,');

/** The voice text for a target text, with its span map. `labels` must name every control character the text contains and nothing
 *  else; they are checked here, whoever supplied them. */
export function speechRepresentation(target: string, sourceIds: FinalKey[], version: number, labels: SpokenLabels): SpeechRepresentation {
  checkLabels(controlsOf(target), labels);
  const spans = tokenizeControls(target);
  const targetG = graphemeIndex(target);
  const pieces: { speech: string; span: ControlSpan }[] = spans.map((span) => {
    if (span.kind === 'verbatim') return { speech: inOneBreath(span.text), span };
    const label = labels[span.text];
    if (!label) throw new InterfaceError('literal_check_failed', 'missing label');
    return { speech: ` ${label} `, span };
  });
  const speech_text = pieces.map((p) => p.speech).join('');
  if (needsLabels(speech_text)) throw new InterfaceError('literal_check_failed', 'control syntax survived');
  const speechG = graphemeIndex(speech_text);
  let at = 0;
  const representation_map = pieces.map(({ speech, span }) => {
    const speechRange = { first: at, end_exclusive: at + speech.length };
    at += speech.length;
    return {
      target: { utf16: span.utf16, grapheme: { first: targetG(span.utf16.first), end_exclusive: targetG(span.utf16.end_exclusive) } },
      speech: { utf16: speechRange, grapheme: { first: speechG(speechRange.first), end_exclusive: speechG(speechRange.end_exclusive) } },
      kind: span.kind === 'delimiter' ? 'delimiter' as const : speech === span.text ? 'verbatim' as const : 'spoken_form' as const,
    };
  });
  if (spans.map((s) => s.text).join('') !== target) throw new InterfaceError('literal_check_failed', 'span lost');
  return { target_text: target, speech_text, source_final_ids: [...sourceIds], representation_map, representation_version: version };
}

/** A written number: digits of any script, inner separators, and groups of three after a space or an apostrophe. */
const NUMBER = /\p{Nd}{1,3}(?:[ \u00a0\u202f'\u2019]\p{Nd}{3})+(?!\p{Nd})(?:[.,]\p{Nd}+)?|\p{Nd}+(?:[.,:/]\p{Nd}+)*/gu;
const HALF_DAY = /^\s*([ap])\.?\s?m\b/iu;
/** The value of a decimal digit in any script: every script's digits are ten code points in a row, zero first. */
function digitValue(cp: number): number {
  let zero = cp;
  while (/\p{Nd}/u.test(String.fromCodePoint(zero - 1))) zero--;
  return (cp - zero) % 10;
}
/** What each number of a text can mean, as comparable forms: "1 000", "1,000" and "1000" share one; "1,5" and "1.5" share one;
 *  "15:00" and "3 pm" share one. A form with a slash is a date or a fraction and means only what is written. */
function numberForms(text: string): Set<string>[] {
  return [...text.matchAll(NUMBER)].map((m) => {
    const raw = m[0].replace(/\p{Nd}/gu, (d) => String(digitValue(d.codePointAt(0)!)));
    const forms = new Set([raw]);
    const half = HALF_DAY.exec(text.slice(m.index! + m[0].length))?.[1]?.toLowerCase();
    const clock = /^(\d{1,2})(?::(\d{2}))?$/.exec(raw);
    if (clock && (clock[2] !== undefined || half)) {
      const hour = half ? Number(clock[1]) % 12 + (half === 'p' ? 12 : 0) : Number(clock[1]);
      forms.add(`time ${hour}:${clock[2] ?? '00'}`);
    }
    if (/[:/]/.test(raw)) return forms;
    const plain = raw.replace(/[ \u00a0\u202f'\u2019]/g, '');
    const value = (digits: string) => { forms.add(`value ${digits.replace(/^0+(?=\d)/, '').replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')}`); };
    const separators = [...plain.matchAll(/[.,]/g)].map((x) => x[0]), last = separators.at(-1);
    if (!last) { value(plain); return forms; }
    if (/^\d{1,3}(?:([.,])\d{3})(?:\1\d{3})*$/.test(plain)) value(plain.replace(/[.,]/g, ''));
    // the last separator is the decimal one when it occurs once
    if (separators.filter((x) => x === last).length === 1) value(`${plain.slice(0, plain.lastIndexOf(last)).replace(/[.,]/g, '')}.${plain.slice(plain.lastIndexOf(last) + 1)}`);
    return forms;
  });
}
/** Whether every number of `some` can be paired with its own number of `all` that shares a form with it. */
function pairNumbers(some: readonly Set<string>[], all: readonly Set<string>[]): boolean {
  const taken = new Map<number, number>();
  const pair = (i: number, seen: Set<number>): boolean => all.some((forms, j) => {
    if (seen.has(j) || ![...some[i]!].some((f) => forms.has(f))) return false;
    seen.add(j);
    const holder = taken.get(j);
    if (holder !== undefined && !pair(holder, seen)) return false;
    taken.set(j, i);
    return true;
  });
  return some.every((_, i) => pair(i, new Set()));
}

const WRITTEN_WITH_SPACES = String.raw`(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}\p{Script=Tibetan}])[\p{L}\p{M}\p{N}]`;
/** Whether a text holds this name as a word: "Mark" is not in "Markt". In a script without spaces any neighbour may be another word. */
export function holdsName(text: string, name: string): boolean {
  if (!name || !text.includes(name)) return false;
  return new RegExp(`(?<!${WRITTEN_WITH_SPACES})${name.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}(?!${WRITTEN_WITH_SPACES})`, 'u').test(text);
}

/** Whether a translation does not hold a glossary name of its source as it is written there. */
export function losesName(source: string, target: string, glossary: readonly string[]): boolean {
  return glossary.some((name) => holdsName(source, name) && !target.includes(name));
}
/** Whether a translation holds a written number its source does not. One that is only missing is no sign of a fault: it is there in words,
 *  which no code can read ("half past 6" is "halb sieben", "10 past 3" is "las tres y diez"). */
export function holdsAnotherNumber(source: string, target: string): boolean {
  return !pairNumbers(numberForms(target), numberForms(source));
}
/** What a translation may have changed: a number the source does not have, or a glossary name the source holds. Null when neither. */
export function literalDoubt(source: string, target: string, glossary: readonly string[]): 'numbers' | 'names' | null {
  if (holdsAnotherNumber(source, target)) return 'numbers';
  return losesName(source, target, glossary) ? 'names' : null;
}

/** Spans no boundary may fall inside: URLs, addresses, numbers with separators, identifiers joined by punctuation. */
const OPEN_SPANS = /\b[a-z][a-z0-9+.-]*:\/\/\S+|\S+@\S+\.\S+|\p{Nd}+(?:[.,:/\-]\p{Nd}+)+|\p{L}[\p{L}\p{Nd}]*(?:[._\-/][\p{L}\p{Nd}]+)+/giu;

/** Splits text into parts of at most `maxScalars` scalars at sentence boundaries, else at word boundaries outside open spans,
 *  never inside a grapheme; the parts joined give the text back. A single unsplittable run longer than the bound stays whole. */
export function splitAtBoundaries(text: string, maxScalars: number, locale: string | undefined): string[] {
  const scalars = (first: number, end: number): number => [...text.slice(first, end)].length;
  if (scalars(0, text.length) <= maxScalars) return [text];
  const blocked: SampleRange[] = [...text.matchAll(OPEN_SPANS)].map((m) => ({ first: m.index!, end_exclusive: m.index! + m[0].length }));
  const allowed = (at: number): boolean => !blocked.some((r) => at > r.first && at < r.end_exclusive);
  const boundaries = (granularity: 'sentence' | 'word'): number[] => {
    const out: number[] = [];
    for (const seg of new Intl.Segmenter(locale, { granularity }).segment(text)) if (seg.index > 0 && allowed(seg.index)) out.push(seg.index);
    return out;
  };
  /** Greedy: each part runs to the last boundary that keeps it within the bound. */
  const cut = (range: SampleRange, cuts: number[]): SampleRange[] => {
    const parts: SampleRange[] = [];
    let start = range.first, last = range.first;
    for (const at of [...cuts.filter((c) => c > range.first && c < range.end_exclusive), range.end_exclusive]) {
      if (scalars(start, at) > maxScalars && last > start) { parts.push({ first: start, end_exclusive: last }); start = last; }
      last = at;
    }
    parts.push({ first: start, end_exclusive: range.end_exclusive });
    return parts;
  };
  const words = boundaries('word');
  return cut({ first: 0, end_exclusive: text.length }, boundaries('sentence'))
    .flatMap((r) => scalars(r.first, r.end_exclusive) <= maxScalars ? [r] : cut(r, words))
    .map((r) => text.slice(r.first, r.end_exclusive));
}

/** Scripts written without spaces between words. */
const UNSPACED_SCRIPTS: ReadonlySet<string> = new Set(['Hani', 'Hans', 'Hant', 'Jpan', 'Hira', 'Kana', 'Thai', 'Laoo', 'Khmr', 'Mymr', 'Tibt']);
const unspaced = (bcp47: string): boolean => {
  try { return UNSPACED_SCRIPTS.has(new Intl.Locale(bcp47).maximize().script ?? ''); } catch { return false; }
};
/** The separator between two consecutive pieces of text in a target language: a space, or nothing in a script without spaces. */
export function wordSeparator(bcp47: string): string {
  return unspaced(bcp47) ? '' : ' ';
}

/** The shortest part a voice says well on its own, in scalars: about four words. */
const PART_MIN = { spaced: 24, unspaced: 8 };
/** The end of a clause with more text after it; punctuation of scripts with spaces counts only before a space. */
const CLAUSE = /(?:[.!?…;:,،؛؟।—][\p{Pe}\p{Pf}"']*\s+|[、。！？；：，][\p{Pe}\p{Pf}"']*\s*)(?=\S)/gu;
const SENTENCE_CLOSE = /[.!?…؟।。！？][\p{Pe}\p{Pf}"']*\s*$/u;
/** The first clause end after `from` that leaves a part long enough to be said, in a text still being written; null when there is
 *  none yet. `sentence` tells whether it also closes a sentence. */
export function clauseEnd(text: string, from: number, bcp47: string): { at: number; sentence: boolean } | null {
  const least = unspaced(bcp47) ? PART_MIN.unspaced : PART_MIN.spaced;
  const open = [...text.matchAll(OPEN_SPANS)].map((m) => ({ first: m.index!, end_exclusive: m.index! + m[0].length }));
  for (const m of text.matchAll(CLAUSE)) {
    const at = m.index! + m[0].length;
    if (at <= from || [...text.slice(from, at).trim()].length < least || open.some((r) => at > r.first && at < r.end_exclusive)) continue;
    return { at, sentence: SENTENCE_CLOSE.test(text.slice(from, at)) };
  }
  return null;
}
