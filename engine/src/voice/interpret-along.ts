// The phrase still being said, interpreted as it goes. Its settled words are translated a few at a time and given to the voice while
// the person speaks; the final then decides what is left to say. What was said cannot be taken back, so words are given only
// once the recognizer has left them unchanged for a while, and code accounts for every one of them (interpreting.ts): a word is said,
// waits for the next piece, or is said with the rest at the end. A phrase of which nothing was said goes whole, as one translation.
import { alongRequest, beginsSentence, correctionRequest, finishedRequest, keepOrder, lastSentenceEnd, letters, parseAlong, parseCorrection, parseOne, refusal, tokens, whereSaidEnds, wrongNumber,
  type Interpreted, type Piece, type SaidSoFar, type Token } from './interpreting.ts';
import type { Req } from '../models/anthropic.ts';
import { wordSeparator } from './literals.ts';
import { sameWords } from './translation-ahead.ts';
import type { TranslationJob } from './translator.ts';

/** Settled words that go along with a piece so that its last words are understood; they are not translated yet. */
const CONTEXT_WORDS = 2;
/** An answer that does not account for its words is asked for this many times. */
const TRIES = 2;
/** These marks follow a word without a space. */
const CLOSING = /^[,.;:!?…、。，；：！？)\]}»”]/u;

/** `U` is the voice's own record of the phrase. */
export type AlongOptions<U> = {
  /** new settled words that make a piece; 0: nothing is said before the phrase has ended */
  words: () => number;
  /** how long words must have stood unchanged before they are said */
  settledMs: () => number;
  /** how long the text stands still before the rest of the phrase is prepared */
  stillMs: () => number;
  /** the job for this open text, or null when the lane would not translate it now */
  jobFor: (text: string, language: string | null) => TranslationJob | null;
  /** the text of a complete reply, or null */
  ask: (job: TranslationJob, request: Req, signal: AbortSignal) => Promise<string | null>;
  /** the translation of a job as a phrase of its own, or null */
  whole: (job: TranslationJob, signal: AbortSignal) => Promise<string | null>;
  /** whether this phrase may have a voice now: every word of it is for the listener, and no earlier phrase still has to come first */
  ready: () => boolean;
  /** gives the phrase a voice; null when it is not ready after all */
  open: (job: TranslationJob) => U | null;
  /** whether more can be said in that voice */
  alive: (unit: U) => boolean;
  say: (unit: U, text: string) => void;
  failed: (error: unknown) => void;
};
export type OpenPhrase<U> = {
  draft: string; list: Token[]; perWord: number; language: string | null;
  /** when each word last changed */
  since: number[];
  /** the words said so far, how many words were sent, and what the listener heard */
  said: string[]; sent: number; source: string; spoken: string;
  /** a sentence of this phrase had to wait for its order: it and those after it wait to their ends */
  waits: boolean;
  unit: U | null; job: TranslationJob | null;
  still: boolean; over: boolean; stillTimer: NodeJS.Timeout | undefined;
  /** the rest of the phrase, prepared while the recognizer decides that it is over */
  rest: { of: string; spoken: string; text: string } | null;
  abort: AbortController; restAbort: AbortController | null;
  due: boolean; work: Promise<void> | null; wake: (() => void) | null;
};

export class InterpretAlong<U> {
  private readonly o: AlongOptions<U>;
  private phrase: OpenPhrase<U> | null = null;
  constructor(o: AlongOptions<U>) { this.o = o; }
  /** The open phrase already has a voice: nothing else prepares its translation. */
  get speaking(): boolean { return !!this.phrase?.unit; }
  /** The open phrase reads this now. */
  note(text: string, language: string | null): void {
    if (this.o.words() <= 0) return;
    const p = this.phrase ??= { draft: '', list: [], perWord: 1, language, since: [], said: [], sent: 0, source: '', spoken: '', waits: false, unit: null, job: null, still: false, over: false,
      stillTimer: undefined, rest: null, abort: new AbortController(), restAbort: null, due: false, work: null, wake: null };
    if (language) p.language = language;
    if (text === p.draft) return;
    this.read(p, text);
    p.still = false;
    clearTimeout(p.stillTimer);
    p.stillTimer = setTimeout(() => { p.still = true; this.kick(p); }, this.o.stillMs());
    p.stillTimer.unref();
    this.kick(p);
  }
  /** The speaker paused with this text open: probably the whole phrase. */
  paused(text: string, language: string | null): void {
    this.note(text, language);
    const p = this.phrase;
    if (!p) return;
    clearTimeout(p.stillTimer); p.still = true;
    this.kick(p);
  }
  /** The open phrase became this final. The phrase, when something of it was said: `rest` then says what is left. */
  final(text: string): OpenPhrase<U> | null {
    const p = this.phrase;
    this.phrase = null;
    if (!p) return null;
    clearTimeout(p.stillTimer);
    p.over = true;
    if (!p.unit) { this.halt(p); return null; }
    this.read(p, text);
    return p;
  }
  /** Nothing more is said of the open phrase; its voice, when it has one. */
  stop(): U | null {
    const p = this.phrase;
    this.phrase = null;
    if (!p) return null;
    clearTimeout(p.stillTimer);
    p.over = true; this.halt(p);
    return p.unit;
  }
  /** Whether this final goes on from what was said of the phrase. */
  goesOn(p: OpenPhrase<U>): boolean { return !!p.unit && this.o.alive(p.unit) && whereSaidEnds(p.said, keys(p)) !== null; }
  /** What is left to say of a phrase that is over, or null when no request answered. `unchanged`: it needs no translation. */
  async rest(p: OpenPhrase<U>, job: TranslationJob, unchanged: boolean, signal: AbortSignal): Promise<string | null> {
    signal.addEventListener('abort', () => this.halt(p), { once: true });
    if (p.work) await p.work;
    const words = this.unsaid(p);
    if (words === null) return null;
    let text: string | null;
    if (unchanged) text = this.continued(p, job, words);
    else if (p.rest && p.rest.spoken === p.spoken && sameWords(p.rest.of, p.draft)) text = p.rest.text;
    else text = await this.translateRest(p, job, words, signal);
    if (text !== null) p.spoken += text;
    return text;
  }
  /** The words an interpreter would add because what was said is wrong; empty when nothing is, null when no request answered. */
  async correction(p: OpenPhrase<U>, job: TranslationJob, signal: AbortSignal): Promise<{ text: string; refused?: string } | null> {
    const reply = await this.o.ask(job, correctionRequest(job, p.draft, p.spoken), signal);
    const answer = reply === null ? null : parseCorrection(reply, p.draft, p.spoken);
    return answer?.text ? { text: this.continued(p, job, answer.text) } : answer;
  }

  private read(p: OpenPhrase<U>, text: string): void {
    const { list, perWord } = tokens(text), now = Date.now();
    const same = list.findIndex((t, i) => t.key !== p.list[i]?.key), kept = same < 0 ? list.length : same;
    p.since = list.map((_, i) => (i < kept ? p.since[i]! : now));
    p.draft = text; p.list = list; p.perWord = perWord;
    if (p.restAbort && !sameWords(p.rest?.of ?? '', text)) p.restAbort.abort();
    p.wake?.();
  }
  private halt(p: OpenPhrase<U>): void { p.abort.abort(); p.restAbort?.abort(); p.wake?.(); }
  /** One step at a time: a piece, or the rest once the text stands still. */
  private kick(p: OpenPhrase<U>): void {
    p.due = true;
    p.work ??= this.run(p).catch((e) => { p.abort.abort(); this.o.failed(e); }).finally(() => { p.work = null; if (p.due && this.goingOn(p)) this.kick(p); });
  }
  private goingOn(p: OpenPhrase<U>): boolean { return !p.over && !p.abort.signal.aborted && (!p.unit || this.o.alive(p.unit)); }
  private async run(p: OpenPhrase<U>): Promise<void> {
    while (p.due) {
      p.due = false;
      while (this.goingOn(p) && await (p.still && p.unit ? this.prepareRest(p) : this.piece(p)));
    }
  }

  /** The next settled words, asked for, checked and said; false when there is nothing to do until the text changes. */
  private async piece(p: OpenPhrase<U>): Promise<boolean> {
    const from = p.said.length, to = p.list.length - CONTEXT_WORDS * p.perWord;
    if (to - p.sent < this.o.words() * p.perWord || !startsWith(p, p.said)) return false;
    const job = p.unit || this.o.ready() ? this.o.jobFor(p.draft, p.language) : null;
    if (!job) return false;
    const list = p.list, sending = list.slice(0, to).map((t) => t.key);
    const words = p.draft.slice(list[from]!.at, list[to - 1]!.end), after = p.draft.slice(list[to]!.at);
    p.job = job; p.sent = to;
    const answer = await this.interpret(p, job, heardUpTo(p, list[from]!.at), { words, after, ended: false }, p.abort.signal);
    if (p.abort.signal.aborted) return false;
    if (!answer?.pairs.length || wrongNumber(answer)) return true;
    const taken = wordsTaken(list.slice(from, to), letters(answer.pairs.map((x) => x.source).join('')).length);
    if (!taken) return true;
    if (!await this.settled(p, sending)) { p.sent = p.said.length; return !p.over; }
    const text = this.continued(p, job, ...answer.pairs.map((x) => x.translation));
    if (letters(text)) {
      p.unit ??= p.over ? null : this.o.open(job);
      if (!p.unit || !this.o.alive(p.unit)) { p.sent = p.said.length; return false; }
      this.o.say(p.unit, text);
    } else if (!p.unit) return true;
    p.said = sending.slice(0, from + taken);
    p.source += (p.source ? wordSeparator(job.source_language ?? '') : '') + words.slice(0, list[from + taken - 1]!.end - list[from]!.at);
    p.spoken += text;
    return true;
  }
  /** Waits until these words have stood unchanged long enough, or the phrase is over with them; false once they change. */
  private async settled(p: OpenPhrase<U>, sending: readonly string[]): Promise<boolean> {
    for (;;) {
      if (p.abort.signal.aborted || !startsWith(p, sending)) return false;
      const left = Math.max(...p.since.slice(0, sending.length)) + this.o.settledMs() - Date.now();
      if (p.over || left <= 0) return true;
      await new Promise<void>((resolve) => { const timer = setTimeout(resolve, left); p.wake = () => { clearTimeout(timer); resolve(); }; });
      p.wake = null;
    }
  }
  private async prepareRest(p: OpenPhrase<U>): Promise<boolean> {
    const of = p.draft, spoken = p.spoken, words = this.unsaid(p), job = this.o.jobFor(of, p.language);
    if (words === null || !job || p.rest && p.rest.spoken === spoken && sameWords(p.rest.of, of)) return false;
    const abort = p.restAbort = new AbortController();
    p.rest = { of, spoken, text: '' };
    const text = await this.translateRest(p, job, words, AbortSignal.any([p.abort.signal, abort.signal]));
    p.restAbort = null;
    const wanted = text !== null && !abort.signal.aborted;
    p.rest = wanted ? { of, spoken, text } : null;
    return !wanted && abort.signal.aborted;
  }
  /** The words of the phrase as it reads now that the listener has not heard; null when it does not begin with those they have. */
  private unsaid(p: OpenPhrase<U>): string | null {
    const at = whereSaidEnds(p.said, keys(p));
    return at === null ? null : at < p.list.length ? p.draft.slice(p.list[at]!.at) : '';
  }
  private async translateRest(p: OpenPhrase<U>, job: TranslationJob, words: string, signal: AbortSignal): Promise<string | null> {
    if (!letters(words)) return '';
    const said = heardUpTo(p, p.draft.length - words.length);
    const answer = await this.interpret(p, job, said, { words, after: '', ended: true }, signal) ?? await this.finished(job, said, words, signal);
    if (answer) return this.continued(p, job, ...answer.pairs.map((x) => x.translation));
    // the end of a sentence said on its own is awkward; an end that nobody hears is lost
    const whole = signal.aborted ? null : await this.o.whole({ ...job, source_text: words }, signal);
    return whole && this.continued(p, job, whole);
  }
  /** What is said now of these words and what waits; null when no answer accounted for all of them. */
  private async interpret(p: OpenPhrase<U>, job: TranslationJob, said: SaidSoFar, piece: Piece, signal: AbortSignal): Promise<Interpreted | null> {
    const ends = piece.ended ? piece.words.length : lastSentenceEnd(piece.words);
    if (p.waits && ends > 0) {
      const one = await this.finished(job, said, piece.words.slice(0, ends).trim(), signal);
      if (one) return { pairs: one.pairs, left: piece.words.slice(ends).trim() };
    }
    let refused: string | undefined;
    for (let n = 1; n <= TRIES && !signal.aborted; n++) {
      const reply = await this.o.ask(job, alongRequest(job, said, piece, refused), signal);
      if (reply === null) return null;
      const answer = parseAlong(reply), problem = answer ? refusal(piece.words, answer, p.spoken, piece.ended) : { why: 'not the asked form' };
      if (!answer || problem && !(problem.doubt && n === TRIES)) { refused = problem?.why; continue; }
      if (piece.ended) return answer;
      p.waits ||= answer.order === 'differs';
      return keepOrder(piece.words, p.waits ? { ...answer, order: 'differs' } : answer);
    }
    return null;
  }
  private async finished(job: TranslationJob, said: SaidSoFar, words: string, signal: AbortSignal): Promise<Interpreted | null> {
    const reply = signal.aborted ? null : await this.o.ask(job, finishedRequest(job, said, words), signal);
    const translation = reply === null ? null : parseOne(reply, 'translation');
    if (translation === null) return null;
    const answer = { pairs: [{ source: words, translation }], left: '' };
    return refusal(words, answer, said.spoken, true) ? null : answer;
  }
  /** These texts as they go on from what was said, with the target script's spaces. */
  private continued(p: OpenPhrase<U>, job: TranslationJob, ...texts: string[]): string {
    const space = wordSeparator(job.target.bcp47);
    let out = '';
    for (const text of texts.map((t) => t.trim())) if (text) out += (p.spoken || out) && !CLOSING.test(text) ? space + text : text;
    return out;
  }
}

const keys = (p: { list: Token[] }): string[] => p.list.map((t) => t.key);
/** What the listener has heard, for words that go on from this place of the draft. */
const heardUpTo = (p: { draft: string } & SaidSoFar, at: number): SaidSoFar =>
  ({ source: p.source, spoken: p.spoken, sentenceOver: !!p.spoken && beginsSentence(p.draft.slice(0, at), p.draft.slice(at)) });
const startsWith = (p: { list: Token[] }, words: readonly string[]): boolean => words.every((w, i) => p.list[i]?.key === w);
/** How many whole words hold this many letters; 0 when the count ends inside a word. Marks standing alone go with the word before. */
function wordsTaken(list: readonly Token[], count: number): number {
  let n = 0, seen = 0;
  while (n < list.length && (seen < count || !list[n]!.key)) seen += list[n++]!.key.length;
  return seen === count ? n : 0;
}
