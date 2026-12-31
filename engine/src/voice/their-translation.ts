// The other side's own app may say their words in the listener's language as well. Then the listener would hear every phrase twice: from
// that app and from the voice here. Nothing announces such an app, so only what it said tells of it: the same phrase, in much the same
// words. A phrase is left to it only once its words were heard; one that it did not say is said here, a little later.
import { tokens } from './interpreting.ts';

/** This share of a phrase's letters stands, in the same order, in another translation of it. Measured on 34 sentences translated twice from
 *  German: 0.68 and more for the same sentence, 0.26 and less for 99 of 100 others. Short phrases differ more, and are then said twice. */
const SAME_PHRASE = 0.7;
/** A phrase of fewer words is in too many others to tell of an app that translates. */
const TELLS_WORDS = 4;
/** Fewer do when they are the whole of a translation. */
const WHOLE_TELLS_WORDS = 2;
/** Of a phrase that is still being said the last words are compared at each word, with every place of so many words in what was translated here:
 *  the beginning may be of words that were not heard here at all. */
const TELLS_OPEN_WORDS = 6;
/** Two words are forms of one when they begin alike for this share of the longer one, and for this many letters. */
const SAME_WORD = 0.6, SAME_LETTERS = 4;
/** How many of their phrases are remembered. */
const PHRASES_KEPT = 16;

const wordsOf = (text: string): string[] => tokens(text).list.map((t) => t.key).filter(Boolean);
function sameWord(a: string, b: string): boolean {
  if (a === b) return true;
  let alike = 0;
  while (alike < a.length && a[alike] === b[alike]) alike++;
  return alike >= Math.max(SAME_LETTERS, SAME_WORD * Math.max(a.length, b.length));
}
/** The share of the letters of `phrase` whose words stand in `text` in the same order. */
function shareIn(phrase: readonly string[], text: readonly string[]): number {
  let row = new Array<number>(text.length + 1).fill(0);
  for (const word of phrase) {
    const next = [0];
    for (const [j, other] of text.entries()) next.push(Math.max(row[j + 1]!, next[j]!, sameWord(word, other) ? row[j]! + word.length : 0));
    row = next;
  }
  return row.at(-1)! / Math.max(1, phrase.reduce((n, word) => n + word.length, 0));
}

/** Where these words stand together in `text`, a place at most twice as long as they are: the same words far apart are another phrase. */
function placeOf(words: readonly string[], text: readonly string[]): readonly string[] | null {
  for (let at = 0; words.length > 0 && at < text.length; at += words.length) {
    const place = text.slice(at, at + 2 * words.length);
    if (shareIn(words, place) >= SAME_PHRASE) return place;
  }
  return null;
}
/** Of each word whether it was said in `text`: it stands there between two words of its neighbourhood, or is one of them. */
function saidIn(words: readonly string[], text: readonly string[], neighbourhood: number): boolean[] {
  const said = words.map(() => false), near = Math.min(neighbourhood, words.length);
  for (let at = 0; at + near <= words.length; at++) {
    const some = words.slice(at, at + near), place = placeOf(some, text);
    if (!place) continue;
    const stands = (word: string): boolean => place.some((other) => sameWord(word, other));
    said.fill(true, at + some.findIndex(stands), at + some.findLastIndex(stands) + 1);
  }
  return said;
}

export class TheirTranslation {
  private readonly phrases: { words: string[]; at: number }[] = [];
  private openWords: string[] = [];
  /** the last finished phrase that no translation held when it ended: theirs may be ready before the one made here */
  private unmatched = '';
  /** of each word of the open phrase, whether no voice sounded over it when it came */
  private heardOpen: boolean[] = [];
  private known = false;
  /** Whether their app was heard to say what was translated here too: the next phrases may come from it as well. */
  get comes(): boolean { return this.known; }
  /** It said nothing of a phrase that waited for it. */
  missed(): void { this.known = false; }
  /** The words of theirs, in the listener's language, that are being said now. */
  speaks(text: string, heard: boolean): void {
    const words = wordsOf(text);
    this.heardOpen.length = Math.min(this.heardOpen.length, words.length);
    while (this.heardOpen.length < words.length) this.heardOpen.push(heard);
    this.openWords = words.filter((_, i) => this.heardOpen[i]);
  }
  /** The same words, heard well or not: they tell of their app before the phrase has ended. */
  tells(text: string, translations: readonly string[]): void {
    if (this.known) return;
    const ours = wordsOf(translations.join(' '));
    this.known = [text, this.unmatched].some((theirs) => {
      const enough = TELLS_OPEN_WORDS * tokens(theirs).perWord, last = wordsOf(theirs).slice(-enough);
      return last.length === enough && placeOf(last, ours) !== null;
    });
  }
  /** A finished phrase of theirs in the listener's language, `audible` when no voice sounded over it: else only what was heard of it while it
   *  was open counts. Returns the part that is new to the listener: '' when they heard it all, from them or from these translations. */
  said(text: string, audible: boolean, translations: readonly string[], now: number): string {
    const { list: all, perWord } = tokens(text), list = all.filter((t) => t.key), words = list.map((t) => t.key), ours = wordsOf(translations.join(' '));
    const wasHeard = (i: number): boolean => audible || (this.heardOpen[i] ?? this.heardOpen.at(-1) ?? false);
    const heard = words.filter((_, i) => wasHeard(i));
    if (heard.length) this.phrases.push({ words: heard, at: now });
    if (this.phrases.length > PHRASES_KEPT) this.phrases.shift();
    const same = placeOf(words, ours) !== null;
    const whole = words.length >= WHOLE_TELLS_WORDS * perWord && translations.some((t) => { const one = wordsOf(t); return shareIn(words, one) >= SAME_PHRASE && shareIn(one, words) >= SAME_PHRASE; });
    if ((same && words.length >= TELLS_WORDS * perWord) || whole) this.known = true;
    this.unmatched = this.known ? '' : text;
    let fresh = text;
    if (this.known && same) fresh = '';
    else if (this.known) {
      const here = saidIn(words, ours, TELLS_OPEN_WORDS * perWord), missed = words.map((_, i) => !wasHeard(i) && !here[i]), from = missed.indexOf(true), last = missed.lastIndexOf(true);
      fresh = from < 0 ? '' : text.slice(from === 0 ? 0 : list[from]!.at, last === words.length - 1 ? undefined : list[last]!.end);
    }
    this.openWords = []; this.heardOpen = [];
    return fresh;
  }
  /** Whether what was heard from them since that moment holds this translation. Words that stand in the source as they are were theirs already:
   *  their app spoke between two words of the person. Names and numbers stand in both too, so what is left must be more than half of the phrase, or enough to tell an app. */
  holds(translation: string, source: string, since: number): boolean {
    const own = new Set(wordsOf(source)), all = wordsOf(translation), rest = all.filter((word) => !own.has(word));
    const words = rest.length > all.length / 2 || rest.length >= TELLS_WORDS * tokens(translation).perWord ? rest : all;
    return words.length > 0 && shareIn(words, [...this.phrases.filter((p) => p.at >= since).flatMap((p) => p.words), ...this.openWords]) >= SAME_PHRASE;
  }
}
