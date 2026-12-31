// The phrase still being said, translated clause by clause. The recognizer tells each clause as it is finished; its words no longer
// change, so they are translated at once and given to the voice as a piece of their own, while the person goes on. The final of the
// phrase holds exactly these words, so what is left to say is counted by characters, and nothing is lost or said twice. A clause that
// makes no sense yet in the order of the other language, whose translation did not come, or holds another number, stays with the
// words after it, at the longest until the phrase ends; one whose name may be wrong is said, and its line marked. The next clause may
// take seconds to finish while its words are already being recognized, so a clause that was kept is asked about again with those words
// to judge by: it is said once they settle its meaning, and they themselves are not said before they are finished. When the recognizer
// was replaced in the middle of a phrase and hears it anew, nothing more is said early, and its final is compared word by word
// (interpreting.ts).
import { beginsSentence, clauseRefusal, clauseRequest, clauseSoFar, endsSentence, finishedRequest, letters, parseClause, tokens, whereSaidEnds, wrongNumber, type ClauseAnswer } from './interpreting.ts';
import type { Req } from '../models/anthropic.ts';
import { literalDoubt, wordSeparator } from './literals.ts';
import type { SourceClause } from './source-owner.ts';
import type { SampleRange, SourceRef } from './interfaces.ts';
import type { TranslationDoubt, TranslationJob } from './translator.ts';

/** An answer that leaves something out, or none at all, is asked for this many times. */
const TRIES = 2;
/** How often words not said yet may be kept for the next ones: every wait is heard as silence, and the voice stays behind by it. */
const WAITS = 1;
/** Words kept back are asked about again with every so many words that follow them, and so many times at most. */
const COMING_WORDS = 3, COMING_ASKS = 3;

/** One word that ends no sentence ("still"): alone it could be anything, and its translation would be a sentence nobody said. */
function loneWord(words: string): boolean {
  const { list, perWord } = tokens(words);
  return list.length <= perWord && !endsSentence(words);
}
/** A sentence of so few words may be an answer ("Yes.") or only the start of what follows ("And."): said alone, each "and" and "so" of a
 *  person who thinks aloud is a sentence of its own. The translator tells which, and what cannot stand alone goes with the next words. */
const FEW_WORDS = 2;
function fewWords(words: string): boolean {
  const { list, perWord } = tokens(words);
  return list.length <= FEW_WORDS * perWord && endsSentence(words);
}

/** One piece on its way to the voice. */
export type Piece = { source: string; translation: string; doubt: TranslationDoubt | null; language: string | null; ref: SourceRef; range: SampleRange; settledMs: number };
/** `U` is the voice's own record of a piece. */
export type ClauseOptions<U> = {
  /** whether these words are for the listener now, and no other voice already speaks of this phrase */
  allowed: (clause: SourceClause) => boolean;
  /** whether a new piece may take its place behind everything said before it */
  ready: () => boolean;
  jobFor: (text: string, language: string | null) => TranslationJob | null;
  /** the text of a reply, complete or as far as it is `enough`, or null */
  ask: (job: TranslationJob, request: Req, signal: AbortSignal, enough: (written: string) => boolean) => Promise<string | null>;
  /** the translation of a job as a phrase of its own, or null */
  whole: (job: TranslationJob, signal: AbortSignal) => Promise<string | null>;
  say: (piece: Piece) => U | null;
  failed: (error: unknown) => void;
};
export type ClausePhrase<U> = {
  session: string; first: SampleRange;
  /** the finished words so far, and how many characters of them are with the voice */
  text: string; taken: number;
  /** what the listener hears for them */
  spoken: string;
  clauses: (SourceClause & { atMs: number })[];
  units: U[];
  /** nothing more is said before the phrase has ended */
  waits: boolean; over: boolean;
  /** how far the words went when a request gave nothing to say: asked again only with more words */
  tried: number;
  /** how often the words not said yet were kept for the next ones */
  waited: number;
  /** a translation that is ready and waits for its turn */
  answer: { to: number; translation: string; doubt: TranslationDoubt | null } | null;
  /** the translation written for words that were then kept for the next ones: it is said when none come */
  kept: { to: number; answer: ClauseAnswer } | null;
  /** the words after the finished ones as they are recognized now: they may still change, so they are judged by and never said */
  coming: string;
  /** how many of them the last question about the words kept back had, and how many such questions there were */
  comingAsked: number; comingAsks: number;
  /** stops such a question once the next clause or the end of the phrase answers it */
  look: AbortController | null;
  work: Promise<void> | null; wake: (() => void) | null; abort: AbortController;
};

/** The language most of the words are in: a phrase may begin with a word of another one. */
function mostSpoken(clauses: readonly SourceClause[]): string | null {
  const share = new Map<string | null, number>();
  for (const c of clauses) share.set(c.language, (share.get(c.language) ?? 0) + c.text.length);
  return [...share].reduce<[string | null, number]>((most, one) => (one[1] > most[1] ? one : most), [null, 0])[0];
}

export class ClauseInterpreter<U> {
  private readonly o: ClauseOptions<U>;
  private phrase: ClausePhrase<U> | null = null;
  private before: ClausePhrase<U> | null = null;
  constructor(o: ClauseOptions<U>) { this.o = o; }
  /** The open phrase is said only once it has ended, so its whole translation may be prepared meanwhile. */
  get waits(): boolean { return this.phrase?.waits ?? false; }
  /** Something of the open phrase is with the voice: nothing else speaks of it. */
  get speaking(): boolean { return !!this.phrase?.units.length; }
  /** What the listener was given of the open phrase and of the one before it, which may not be finished yet. */
  get spoken(): string { return `${this.before?.spoken ?? ''} ${this.phrase?.spoken ?? ''}`.trim(); }
  clause(c: SourceClause): void {
    const p = this.phrase ??= { session: c.provider_session, first: c.range, text: '', taken: 0, spoken: '', clauses: [], units: [], waits: false, over: false, tried: 0, waited: 0,
      answer: null, kept: null, coming: '', comingAsked: 0, comingAsks: 0, look: null, work: null, wake: null, abort: new AbortController() };
    if (p.waits) return;
    if (c.provider_session !== p.session || c.from !== p.text.length || !this.o.allowed(c)) { p.waits = true; p.look?.abort(); p.wake?.(); return; }
    p.text += c.text; p.clauses.push({ ...c, atMs: Date.now() });
    p.coming = ''; p.look?.abort();
    this.kick(p);
  }
  /** The open phrase reads this now, finished clauses and the words after them. */
  note(text: string): void {
    const p = this.phrase;
    if (!p) return;
    p.coming = text.startsWith(p.text) ? text.slice(p.text.length) : '';
    if (this.comingFor(p)) this.kick(p);
  }
  /** The place of what waited may be free now. */
  freed(): void { this.phrase?.wake?.(); }
  /** The open phrase became this final: the phrase, when something of it was said or is being translated. */
  final(session: string, range: SampleRange | null): ClausePhrase<U> | null {
    const p = this.phrase;
    // the last words of a session that was replaced: what the new one is telling is a later phrase
    if (!p || (session !== p.session && range && range.end_exclusive <= p.first.first)) return null;
    this.phrase = null;
    if (p.spoken) this.before = p;
    p.over = true; p.look?.abort(); p.wake?.();
    if (p.units.length || (!p.waits && (p.work || p.answer || p.kept))) return p;
    p.abort.abort();
    return null;
  }
  /** Nothing more is said of the open phrase before it has ended; what was said of it is kept, for its final to be compared with. */
  wait(): void { if (this.phrase) { this.phrase.waits = true; this.phrase.look?.abort(); this.phrase.wake?.(); } }
  /** Nothing more is said of the open phrase. */
  stop(): void {
    const p = this.phrase;
    this.phrase = null;
    if (p) { p.over = true; p.abort.abort(); p.wake?.(); }
  }
  /** The words of this final that no piece holds; null when it does not begin with those that were said. */
  left(p: ClausePhrase<U>, final: string): string | null {
    const text = final.trimStart(), said = p.text.slice(0, p.taken).trimStart();
    if (text.startsWith(said)) return text.slice(said.length).trim();
    const words = tokens(text).list, at = whereSaidEnds(tokens(said).list.map((t) => t.key), words.map((t) => t.key));
    return at === null ? null : at < words.length ? text.slice(words[at]!.at) : '';
  }
  /** Says the words left of a phrase that is over; null when nothing answered for them. */
  async rest(p: ClausePhrase<U>, left: string, job: TranslationJob, say: (text: string) => void, signal: AbortSignal): Promise<{ doubt: TranslationDoubt | null } | null> {
    signal.addEventListener('abort', () => p.abort.abort(), { once: true });
    if (p.work) await p.work;
    let words = left, doubt: TranslationDoubt | null = null;
    const ready = p.answer, of = ready && p.text.slice(p.taken, ready.to).trim();
    if (ready && of && left.startsWith(of)) { say(ready.translation); this.heard(p, ready.to, ready.translation, job); doubt = ready.doubt; words = left.slice(of.length).trim(); }
    p.answer = null;
    if (!letters(words)) return { doubt };
    // with nothing said yet the whole phrase is still free to be translated as any other
    const last = this.keptFor(p, words, job) ?? await this.translate(p, job, p.text.slice(0, p.taken), words, true, signal);
    const answer = last ? last.translation : words === left ? null : await this.o.whole({ ...job, source_text: words }, signal);
    if (answer === null || signal.aborted) return null;
    if (!letters(answer)) return { doubt };
    say(words === left ? answer : wordSeparator(job.target.bcp47) + answer);
    p.spoken = this.joined(p.spoken, answer, job);
    return { doubt: literalDoubt(words, answer, job.glossary.map((g) => g.term)) ?? doubt };
  }

  /** One request at a time: clauses finished meanwhile go together into the next one, so a lane that is behind catches up. */
  private kick(p: ClausePhrase<U>): void {
    p.work ??= this.run(p).catch((e) => { p.abort.abort(); this.o.failed(e); }).finally(() => { p.work = null; if (this.more(p) || this.comingFor(p)) this.kick(p); });
  }
  private goesOn(p: ClausePhrase<U>): boolean { return !p.over && !p.waits && !p.abort.signal.aborted; }
  private more(p: ClausePhrase<U>): boolean { return this.goesOn(p) && p.text.length > Math.max(p.taken, p.tried); }
  /** The words by which the ones kept back can be judged again, or null while there are not enough new ones. The last one may be half said. */
  private comingFor(p: ClausePhrase<U>): { words: string; count: number } | null {
    if (!this.goesOn(p) || !p.kept || p.kept.to !== p.text.length || p.taken >= p.kept.to || p.comingAsks >= COMING_ASKS) return null;
    if (fewWords(p.text.slice(p.taken))) return null;
    const { list, perWord } = tokens(p.coming), whole = list.slice(0, -perWord), count = whole.length / perWord;
    return count >= p.comingAsked + COMING_WORDS ? { words: p.coming.slice(0, whole.at(-1)!.end).trim(), count } : null;
  }
  private async run(p: ClausePhrase<U>): Promise<void> {
    for (;;) {
      const coming = this.more(p) ? null : this.comingFor(p);
      if (!coming && !this.more(p)) return;
      const to = p.text.length, words = p.text.slice(p.taken, to).trim(), of = p.clauses.slice(), language = mostSpoken(of);
      p.tried = to;
      if (coming) { p.comingAsked = coming.count; p.comingAsks++; }
      if (loneWord(words)) return;
      const job = letters(words) ? this.o.jobFor(words, language) : null;
      if (!job) return;
      const answer = coming ? await this.lookAhead(p, job, words, coming.words) : await this.translate(p, job, p.text.slice(0, p.taken), words, false, p.abort.signal);
      if (answer?.wait) {
        if (!coming) { p.waited++; p.comingAsked = p.comingAsks = 0; }
        p.kept = { to, answer: { ...answer, wait: false } };
        continue;
      }
      if (!answer || p.abort.signal.aborted || !letters(answer.translation)) continue;
      const { translation } = answer;
      if (wrongNumber({ pairs: [{ source: words, translation }], left: '' })) continue;
      const doubt = literalDoubt(words, translation, job.glossary.map((g) => g.term));
      p.answer = { to, translation, doubt };
      while (!p.over && !p.waits && !this.o.ready()) await new Promise<void>((resolve) => { p.wake = resolve; });
      p.wake = null;
      if (p.over || p.waits) return;
      const unit = this.o.say({ source: words, translation, doubt, language, settledMs: of[0]!.atMs, ref: of[0]!.source_ref, range: { first: of[0]!.range.first, end_exclusive: of.at(-1)!.range.end_exclusive } });
      if (!unit) { p.waits = true; return; }
      p.units.push(unit); p.clauses.splice(0, of.length); p.answer = null;
      this.heard(p, to, translation, job);
    }
  }
  /** The words kept back, asked about again with the words that follow them. Null when the next clause or the end came first. */
  private async lookAhead(p: ClausePhrase<U>, job: TranslationJob, words: string, coming: string): Promise<ClauseAnswer | null> {
    const look = p.look = new AbortController();
    const answer = await this.translate(p, job, p.text.slice(0, p.taken), words, false, AbortSignal.any([p.abort.signal, look.signal]), coming);
    p.look = null;
    return look.signal.aborted ? null : answer;
  }
  /** The words that waited turned out to be the last ones: their translation is written already, and asking again would be heard as
   *  silence. Null when others followed them, or when what was written does not pass as the end of a phrase. */
  private keptFor(p: ClausePhrase<U>, words: string, job: TranslationJob): ClauseAnswer | null {
    const kept = p.kept;
    if (!kept || kept.to <= p.taken || p.text.slice(p.taken, kept.to).trim() !== words || !letters(kept.answer.translation)) return null;
    const said = { source: p.text.slice(0, p.taken).trim(), spoken: p.spoken, sentenceOver: !!p.spoken && beginsSentence(p.text.slice(0, p.taken), words) };
    if (wrongNumber({ pairs: [{ source: words, translation: kept.answer.translation }], left: '' })) return null;
    return clauseRefusal(said, words, kept.answer, true, job.glossary.map((g) => g.term)) ? null : kept.answer;
  }
  private heard(p: ClausePhrase<U>, to: number, translation: string, job: TranslationJob): void { p.taken = to; p.waited = 0; p.spoken = this.joined(p.spoken, translation, job); }
  private joined(before: string, text: string, job: TranslationJob): string { return before ? before + wordSeparator(job.target.bcp47) + text : text; }
  /** Finished words as one natural sentence that goes on from what was said, or that they wait; `ended` when nothing follows, `coming` the
   *  unfinished words after them to judge by. Null when no answer holds all of them. */
  private async translate(p: ClausePhrase<U>, job: TranslationJob, source: string, words: string, ended: boolean, signal: AbortSignal, coming = ''): Promise<ClauseAnswer | null> {
    const said = { source: source.trim(), spoken: p.spoken, sentenceOver: !!p.spoken && beginsSentence(source, words) }, terms = job.glossary.map((g) => g.term), few = !ended && fewWords(words), mayWait = !ended && (!!coming || few || p.waited < WAITS);
    // a finished sentence that goes on from nothing the listener heard has nothing to wait for: the shorter request is answered sooner
    const alone = endsSentence(words) && !few && (!said.spoken || said.sentenceOver);
    let refused: string | undefined;
    for (let n = 1; n <= TRIES && !signal.aborted; n++) {
      const short = alone && n === 1, waits = mayWait && !short;
      const reply = await this.o.ask(job, short ? finishedRequest(job, said, words) : clauseRequest(job, said, words, ended, mayWait, refused, coming), signal, (written) => clauseSoFar(written, waits) !== null);
      if (reply === null) return null;
      const answer = clauseSoFar(reply, waits) ?? parseClause(reply);
      // the words have waited: what was written for them is said, whatever is thought of it
      if (answer && !ended && !mayWait) answer.wait = false;
      const problem = answer ? clauseRefusal(said, words, answer, ended, terms) : { why: 'not the asked form' };
      if (answer && (!problem || (problem.doubt && n === TRIES))) return answer;
      refused = problem?.why;
    }
    return null;
  }
}
