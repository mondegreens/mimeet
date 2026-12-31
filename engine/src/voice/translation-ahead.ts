// Translation of a phrase that is still open: once the speaker pauses or its text stands still, its translation is prepared while the recognizer makes up
// its mind that the phrase is over. Nothing of it is ever spoken by itself. The final decides: the same words take the prepared
// translation over, any other words throw it away. One per lane is prepared at a time.
import type { TranslationJob, TranslationOutcome } from './translator.ts';

type Prepared = { job: TranslationJob; abort: AbortController; outcome: Promise<TranslationOutcome>; parts: string[]; give: ((part: string) => void) | null };
export type AheadOptions = {
  /** how long the text stands still before its translation starts */
  stillMs: () => number;
  /** the job for this open text, or null when the lane would not translate it now */
  jobFor: (text: string, language: string | null) => TranslationJob | null;
  translate: (job: TranslationJob, signal: AbortSignal, give: (part: string) => void) => Promise<TranslationOutcome>;
};

/** The words of a text as they are said: case, spacing and the marks around words aside. A question mark stays, it changes how the
 *  phrase is said, and so does every mark inside a word or a number. */
const said = (text: string): string => text.normalize('NFC').toLowerCase()
  .replace(/[.,;:!…。、，；：！"'«»“”‘’„()]+(?=\s|$)/gu, '').replace(/(^|\s)["'«»“”‘’„()]+/gu, '$1').replace(/\s+/g, ' ').trim();

/** Two texts that say the same. */
export const sameWords = (a: string, b: string): boolean => said(a) === said(b);

export class TranslationAhead {
  private readonly o: AheadOptions;
  private text = '';
  private timer: NodeJS.Timeout | undefined;
  /** the one being prepared for the open phrase, and the one whose phrase has ended and waits to be admitted */
  private open: Prepared | null = null;
  private ended: Prepared | null = null;
  constructor(o: AheadOptions) { this.o = o; }
  /** The open phrase reads this now. */
  note(text: string, language: string | null): void {
    if (text === this.text) return;
    this.text = text;
    clearTimeout(this.timer);
    if (this.open && !sameWords(this.open.job.source_text, text)) this.open = this.drop(this.open);
    if (this.open || !said(text)) return;
    this.timer = setTimeout(() => this.begin(text, language), this.o.stillMs());
    this.timer.unref();
  }
  /** The speaker paused with this text open: its translation starts now. */
  paused(text: string, language: string | null): void {
    this.note(text, language);
    clearTimeout(this.timer);
    if (!this.open && said(text)) this.begin(text, language);
  }
  private begin(text: string, language: string | null): void {
    const job = this.o.jobFor(text, language);
    if (!job) return;
    const p: Prepared = { job, abort: new AbortController(), parts: [], give: null, outcome: Promise.resolve({ ok: false, reason: 'cancelled' }) };
    p.outcome = this.o.translate(job, p.abort.signal, (part) => { if (p.give) p.give(part); else p.parts.push(part); })
      .catch(() => ({ ok: false, reason: 'translation_unresolved' }));
    this.open = p;
  }
  /** The open phrase became this final: what was prepared for other words is of no use any more. */
  final(text: string): void {
    clearTimeout(this.timer); this.text = '';
    const p = this.open; this.open = null;
    if (!p) return;
    if (!sameWords(p.job.source_text, text)) { this.drop(p); return; }
    if (this.ended) this.drop(this.ended);
    this.ended = p;
  }
  /** Hands the prepared translation of exactly this job over, once: the parts written so far, then each further one, and its outcome. */
  take(job: TranslationJob, signal: AbortSignal, give: (part: string) => void): Promise<TranslationOutcome> | null {
    const p = this.ended;
    if (!p || !sameWords(p.job.source_text, job.source_text)) return null;
    this.ended = null;
    const same = p.job.model === job.model && p.job.effort === job.effort && p.job.target.bcp47 === job.target.bcp47
      && p.job.glossary_version === job.glossary_version && (!p.job.source_language || !job.source_language || p.job.source_language === job.source_language);
    if (!same || signal.aborted) { this.drop(p); return null; }
    signal.addEventListener('abort', () => p.abort.abort(), { once: true });
    for (const part of p.parts) give(part);
    p.give = give;
    return p.outcome;
  }
  /** The lane translates nothing now: whatever is being prepared stops. */
  stop(): void {
    clearTimeout(this.timer); this.text = '';
    if (this.open) this.open = this.drop(this.open);
    if (this.ended) this.ended = this.drop(this.ended);
  }
  private drop(p: Prepared): null { p.abort.abort(); return null; }
}
