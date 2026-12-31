// Whose words come from the other side: the person's own, or a translation somebody's app says for them. A voice stops for a person who
// speaks up; for the translation of what they said seconds ago it does not, or two apps would give way to each other in turns. Nothing
// but the call itself tells the two apart: a person is heard first, and their translation follows in another language. Taken for a
// translation, somebody who changes languages is not stopped for, only made louder than the voice, and no word of theirs is dropped.
import { langBase } from '../speech/lang.ts';

/** A translation comes within this time of the last words it translates. Later than that, the other language is somebody speaking it. */
const FOLLOWS_WITHIN_MS = 20_000;
/** Under their translation the person themselves may not be recognized: one that goes on without a break is theirs for this long. */
const GOES_ON_FOR_MS = 60_000;

/** null: nothing tells. */
export type Speaker = 'person' | 'translation' | null;

export class WhoSpeaks {
  /** the language heard first and when it was last heard; the one that follows it, and when */
  private own = '';
  private ownAt = -Infinity;
  private translation = '';
  private translatedAt = -Infinity;
  /** Words in `language` were recognized on the other side, to whom a voice speaks `voiceLanguage`. */
  heard(language: string | null, voiceLanguage: string | null, now: number): Speaker {
    const spoken = langBase(language);
    if (!spoken) return null;
    if (spoken !== this.own && this.follows(spoken, now)) { this.translation = spoken; this.translatedAt = now; return 'translation'; }
    if (spoken !== this.own) { this.own = spoken; this.translation = ''; }
    this.ownAt = now;
    // one language alone may be a translation whose speaker is not heard, unless it is the one the voice was made for
    return this.translation || spoken === langBase(voiceLanguage) ? 'person' : null;
  }
  private follows(spoken: string, now: number): boolean {
    const sinceOwn = now - this.ownAt;
    return sinceOwn <= FOLLOWS_WITHIN_MS || (spoken === this.translation && now - this.translatedAt <= FOLLOWS_WITHIN_MS && sinceOwn <= GOES_ON_FOR_MS);
  }
}
