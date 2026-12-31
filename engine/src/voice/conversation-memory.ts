// What was said before, on one lane and by the other person, given with every request to the translator so that it knows what the talk
// is about. A request goes out several times a phrase, and the model's service charges far less for a beginning it has just read. So
// the memory only grows at its end, and when it is full its oldest part goes at once: dropped phrase by phrase, it would begin anew
// each time and be paid in full with every request.
import type { Told } from './translator.ts';

/** The memory grows by this share over what is kept before its oldest part goes. */
const ROOM = 0.5;
const size = (s: Told): number => ('other_person' in s ? [...s.other_person].length : [...s.source].length + [...s.translation].length);

export class ConversationMemory {
  private readonly kept: () => { characters: number; phrases: number };
  private generation = -1;
  private said: Told[] = [];
  /** `kept`: at least this much of the talk stays, of what was said since the translation was last turned on or changed */
  constructor(kept: () => { characters: number; phrases: number }) { this.kept = kept; }
  add(generation: number, said: Told): void {
    if (generation < this.generation) return;
    if (generation > this.generation) { this.generation = generation; this.said = []; }
    this.said.push(said);
    const { characters, phrases } = this.kept();
    let held = this.said.reduce((n, s) => n + size(s), 0);
    if (held <= characters * (1 + ROOM) && this.said.length <= phrases * (1 + ROOM)) return;
    let gone = 0;
    // the last phrase stays, however long it is
    while (gone < this.said.length - 1 && (held > characters || this.said.length - gone > phrases)) held -= size(this.said[gone++]!);
    // one phrase more than fits is kept, so that never less than the promised part stays
    this.said = this.said.slice(Math.max(0, gone - 1));
  }
  /** What a phrase of this generation may be told of the talk, oldest first. */
  of(generation: number): Told[] { return generation === this.generation ? [...this.said] : []; }
  /** The last translations of this generation, oldest first. */
  translations(generation: number, last: number): string[] { return this.of(generation).flatMap((s) => ('translation' in s ? [s.translation] : [])).slice(-last); }
}
