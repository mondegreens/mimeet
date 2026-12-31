// A recognizer that guesses the next word partly from the ones it has just written can catch itself in a loop: it writes one word
// hundreds of times while the person goes on speaking, and gives no error. People repeat themselves too ("yes, yes, yes"), so a few
// repeats only make what follows wait, and a loop is named when there are more of them than people say.

/** Repeats people do say: what they are is not decided until the next word, or a pause. */
export const REPEATS_IN_DOUBT = 4;
/** More repeats than people say, even in a song, and far fewer than a loop writes, which are a hundred and more. */
const REPEATS_OF_A_LOOP = 16;
/** Counting aloud or a row of zeros is read out this fast at most: a shorter run is one long number. */
const LOOP_LASTS_MS = 2000;
/** The longest thing that repeats, in the pieces of words a service writes. */
const LONGEST_UNIT = 10;

type Written = { text: string; start_ms?: number; end_ms?: number };
const key = (text: string): string => text.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '');

export class WordLoop {
  private pieces = 0;
  /** the last pieces with letters, newest at the end; `at` counts all pieces */
  private readonly last: { key: string; at: number; ms: number }[] = [];
  /** for each length of the unit, how many pieces in a row equal the one that length before, and where the first unit began */
  private readonly runs = Array.from({ length: LONGEST_UNIT + 1 }, () => ({ length: 0, from: { at: 0, ms: 0 } }));
  /** Takes the next final piece: how many times the last words were said in a row and, when that is a loop, how many of the last
   *  pieces it holds. */
  add(piece: Written): { repeats: number; loop: number } {
    const now = key(piece.text), at = this.pieces++, ms = piece.start_ms ?? this.last.at(-1)?.ms ?? 0, endMs = piece.end_ms ?? ms;
    let repeats = 1, loop = 0;
    for (let unit = 1; unit <= LONGEST_UNIT; unit++) {
      const run = this.runs[unit]!, before = this.last.at(-unit);
      if (now) {
        if (before?.key !== now) run.length = 0;
        else if (run.length++ === 0) run.from = before;
      }
      if (!run.length) continue;
      const times = Math.floor(run.length / unit) + 1;
      repeats = Math.max(repeats, times);
      if (times >= REPEATS_OF_A_LOOP && endMs - run.from.ms >= LOOP_LASTS_MS) loop = Math.max(loop, this.pieces - run.from.at);
    }
    if (now) { this.last.push({ key: now, at, ms }); if (this.last.length > LONGEST_UNIT) this.last.shift(); }
    return { repeats, loop };
  }
}
