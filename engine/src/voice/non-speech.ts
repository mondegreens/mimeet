// What a recognizer writes down that nobody said as words: a hum, a cough or a breath comes back either as one letter drawn out
// ("m-m-m") or as a word or two in a writing system nobody in the call uses. Both rules look only at the letters, never at words of a
// language, and both leave everything longer alone: a real line lost is worse than a stray one shown.

/** Writing systems where a letter repeated is ordinary speech (a word said three times), and where a few characters say much. */
const WORD_PER_CHARACTER = '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}';
const DRAWN_OUT = /^(\p{L})(?:[-‐-—]*\1){2,}$/iu;
const CHARACTER_WORDS = new RegExp(`[${WORD_PER_CHARACTER}]`, 'u');
const CAPITALS = /^\p{Lu}+$/u;

/** Whether the whole text is one sound drawn out, nothing to translate or say. */
export function isDrawnOutSound(text: string): boolean {
  const words = text.replace(/[^\p{L}\p{N}\-‐-—\s]/gu, ' ').split(/\s+/u).filter((w) => /[\p{L}\p{N}]/u.test(w));
  return words.length > 0 && words.every((w) => { const x = w.replace(/^[-‐-—]+|[-‐-—]+$/gu, ''); return DRAWN_OUT.test(x) && !CHARACTER_WORDS.test(x) && !CAPITALS.test(x); });
}

const SCRIPTS: readonly (readonly [name: string, letters: RegExp])[] = [
  ['Latin', /\p{Script=Latin}/u], ['Cyrillic', /\p{Script=Cyrillic}/u], ['EastAsian', CHARACTER_WORDS],
  ...['Greek', 'Arabic', 'Hebrew', 'Devanagari', 'Bengali', 'Gurmukhi', 'Gujarati', 'Tamil', 'Telugu', 'Kannada', 'Malayalam', 'Sinhala',
    'Thai', 'Lao', 'Khmer', 'Myanmar', 'Georgian', 'Armenian', 'Ethiopic'].map((name) => [name, new RegExp(`\\p{Script=${name}}`, 'u')] as const),
];
/** Lines heard before the call's writing systems are taken as known. */
const KNOWN_AFTER_LINES = 20;
/** The longest text a stray sound becomes, in letters. */
const STRAY_LETTERS = 8;
const STRAY_CHARACTERS = 2;

/** The writing systems heard in a call, on either side: a person may answer in the other side's language. */
export class HeardScripts {
  private readonly heard = new Set<string>();
  private lines = 0;

  /** Whether a finished line is a word or two in a writing system nobody has used in a call already well under way. The line
   *  itself counts as heard only when it is not stray, so a person who really changes language is shown from their first longer line. */
  stray(text: string): boolean {
    const letters = [...text].filter((c) => /\p{L}/u.test(c));
    const scripts = SCRIPTS.filter(([, of]) => letters.some((c) => of.test(c))).map(([name]) => name);
    const limit = scripts.includes('EastAsian') ? STRAY_CHARACTERS : STRAY_LETTERS;
    const stray = this.lines >= KNOWN_AFTER_LINES && scripts.length > 0 && letters.length <= limit && !/\p{N}/u.test(text)
      && !scripts.some((s) => this.heard.has(s));
    if (!stray && scripts.length) { this.lines++; for (const s of scripts) this.heard.add(s); }
    return stray;
  }
}
