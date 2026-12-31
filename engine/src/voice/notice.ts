// What Mimeet says to the other side before the person's first translated words: that the call is recorded and translated by an AI
// voice. It is said once per language of a call, in that language, through the same queue as the person's own phrases.
import { randomUUID } from 'node:crypto';
import { langTitle } from '../speech/lang.ts';
import { journalKeys, type DispositionState } from './interfaces.ts';

/** The phrase, in English: the translator says it in the listener's language like any other. */
const SAID_BY_STOCK_VOICE = 'This call is recorded and translated by an AI voice. Is that okay?';
const SAID_BY_OWN_VOICE = 'This call is recorded and translated by an AI copy of my voice. Is that okay?';
export const noticeText = (ownVoice: boolean): string => ownVoice ? SAID_BY_OWN_VOICE : SAID_BY_STOCK_VOICE;

const PREFIX = 'notice:';
/** The admission id of a notice names its language, so a restarted worker knows from the journal who has been told. */
export const noticeId = (target: string): string => `${PREFIX}${target}:${randomUUID()}`;
/** The language of a notice by its admission id or by one of its unit ids; null for any other phrase. */
export const noticeTarget = (id: string): string | null => id.startsWith(PREFIX) ? id.slice(PREFIX.length).split(':')[0]! : null;

/** How a transcript line says that nobody may have heard the notice. */
const heardText = (state: DispositionState): string => state === 'partial' ? 'cut short' : state === 'uncertain' ? 'may not have been heard' : 'not heard';

/** The transcript line of a notice: its words as the person reads them, the language they were said in, and whether they were heard. */
export function noticeLine(target: string, text: string, unheard?: DispositionState): string {
  return `In ${langTitle(target)}${unheard ? ` (${heardText(unheard)})` : ''}: \u201c${text}\u201d`;
}

/** One row of the transcript for a notice; a later row with the same `seg_id` takes its place. */
export type NoticeRow = { kind: 'notice'; seg_id: string; t_ms: number; start_ms: number; who: string; channel: 'notice'; text: string; target: string; words: string; unheard?: DispositionState };

/** The notices of a call as the transcript keeps them. The voice worker tells each one, and one that was not heard, again to a main
 *  that was away or started anew: what is already written adds nothing. */
export class NoticeLines {
  private readonly rows = new Map<string, NoticeRow>();
  private readonly write: (row: NoticeRow) => void;
  private readonly now: () => number;
  constructor(write: (row: NoticeRow) => void, now: () => number = Date.now) { this.write = write; this.now = now; }
  /** A row an earlier main wrote. */
  restore(row: NoticeRow): void { this.rows.set(row.seg_id, row); }
  tell(event: { [field: string]: unknown }): void {
    const seg_id = journalKeys.final(String(event.admission_id)), known = this.rows.get(seg_id);
    if (typeof event.state === 'string') {
      const unheard = event.state as DispositionState;
      if (known && known.unheard !== unheard) this.keep({ ...known, unheard, text: noticeLine(known.target, known.words, unheard) });
      return;
    }
    if (known) return;
    const t = this.now(), target = String(event.target), words = String(event.text);
    this.keep({ kind: 'notice', seg_id, t_ms: t, start_ms: t, who: 'Mimeet', channel: 'notice', text: noticeLine(target, words), target, words });
  }
  private keep(row: NoticeRow): void { this.rows.set(row.seg_id, row); this.write(row); }
}
