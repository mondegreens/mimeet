// Echo guard: the mic hears the other side through the Mac's speakers, so their
// words would come back as the person's lines and every feature that asks "did the person say it" would go wrong: warnings on their words,
// answers to their questions to each other, notes giving their work to the person.
// The text decides, beside the sound-level echo canceller: a mic word is an echo when the
// other side said the same word at the same moment (by word timestamps on a common wall clock), or, while their final is not
// in yet, when it is in what they are saying now (their partial). Echoed runs are cut from the mic line; a line left with
// fewer than two words is dropped. A mic line is held only while the other side was speaking during it, at most holdMs.
/** `approx`: the time was spread over the line's sound, not given by the speech service (this Mac's own speech writes no word times) */
export type TWord = { w: string; t0: number; t1: number; approx?: boolean };   // wall-clock ms
/** How long after a mic line's last word the other side's speech around it is surely seen (their window ends 0.7 s after it, and a
 *  partial reaches the engine within 0.8 s): a line that comes later than this needs no quiet wait. */
const QUIET_TAIL_MS = 1500;
/** How long a live mic word heard while the other side talks waits for their text before it is taken as the person's: their service
 *  writes a word up to ~2 s after the mic's does (doc profile, measured service delays); only while they talk, so a quiet call waits for nothing. */
const LIVE_WAIT_MS = 2000;
export type EchoInfo = { words: number; echo: number; held_ms: number; by: 'clean' | 'final' | 'partial' | 'timeout' };
type Pending = { id: string; words: TWord[]; text: string; a: number; b: number; at: number; quiet?: boolean; release: (kept: string | null, info: EchoInfo) => void };

// words too short to tell whose they are, in any language (the same rule for every language)
const isStop = (w: string) => [...w].length <= 2;
export const norm = (w: string) => w.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^\p{L}\p{N}]/gu, '');
const content = (ws: string[]) => ws.filter((w) => w && !isStop(w)).length;

export class EchoGuard {
  private remote: TWord[] = [];                       // the other side's final words, last 2 minutes
  private partials: { at: number; words: Set<string> }[] = [];
  private busy: [number, number][] = [];              // when the other side was speaking (VAD, partials, final words)
  private playedWin: [number, number][] = [];         // when a Listen-as translation was playing on this Mac
  private vadOpen: number | null = null;
  private pending: Pending[] = [];
  readonly holdMs: number; readonly tolMs: number; readonly quietMs: number;
  counters = { mic_lines: 0, held: 0, clean: 0, echo_lines: 0, echo_partly: 0, echo_words: 0, mic_words: 0, timeouts: 0, speak_dropped_words: 0, speak_held_words: 0 };
  constructor(o: { holdMs?: number; tolMs?: number; quietMs?: number } = {}) { this.holdMs = o.holdMs ?? 4000; this.tolMs = o.tolMs ?? 1200; this.quietMs = o.quietMs ?? 800; }

  private prune(now: number): void {
    this.remote = this.remote.filter((w) => now - w.t1 < 120_000);
    this.partials = this.partials.filter((p) => now - p.at < 30_000);
    this.busy = this.busy.filter(([, b]) => now - b < 120_000);
    this.playedWin = this.playedWin.filter(([, b]) => now - b < 120_000);
  }
  remoteFinal(words: TWord[], now: number): void {
    const ws = (Array.isArray(words) ? words : []).filter((w) => w && typeof w.w === 'string' && norm(w.w)
      && Number.isFinite(w.t0) && Number.isFinite(w.t1) && w.t1 >= w.t0); if (!ws.length) return;
    this.remote.push(...ws.map((w) => ({ ...w, w: norm(w.w) }))); this.busy.push([ws[0]!.t0, ws.at(-1)!.t1]);
    this.prune(now); this.recheck(now, 'final');
  }
  /** The Listen-as translation played on this Mac, t0..t1 (wall ms). The translation in the listener's
   *  headphones can reach the built-in mic and come back as the person's lines. Its words count as the
   *  other side's (times spread evenly over the piece, inside the timing tolerance), and its window is kept for Speak as. */
  played(text: string, t0: number, t1: number, now: number): void {
    if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 < t0) return;
    this.playedWin.push([t0, t1]);
    const ws = (typeof text === 'string' ? text : '').split(/\s+/).map(norm).filter(Boolean);
    if (ws.length) {
      const step = (t1 - t0) / ws.length;
      this.remote.push(...ws.map((w, i) => ({ w, t0: Math.round(t0 + i * step), t1: Math.round(t0 + (i + 1) * step) }))); this.busy.push([t0, t1]);
    }
    this.prune(now); this.recheck(now, 'final');
  }
  /** Speak as: which mic words may be translated to the other side, at once (no hold). A word is dropped when it was heard while a
   *  Listen-as translation played (whatever its language: the mic's speech service may not write the played language),
   *  or when the other side said the same word at the same moment (their own
   *  voice reaching this mic, which happens with headphones too). */
  liveKeep(words: TWord[], now: number, forSpeakAs = false): boolean[] {
    const bag = new Set<string>(); for (const x of this.partials) if (now - x.at <= 8000) for (const w of x.words) bag.add(w);
    // a word heard while the other side was talking, that their text does not hold yet, waits (at most LIVE_WAIT_MS after it was said):
    // the mic's service can write their words before their own service does.
    // It and every word after it are held back this time; the next partial asks again.
    let held = words.length;
    const keep = words.map((w, i) => {
      if (this.playedWin.some(([a, b]) => a - 200 <= w.t1 && w.t0 <= b + 600)) return false;
      const n = norm(w.w); if (!n || isStop(n)) return true;
      if (this.remote.some((r) => r.w === n && Math.abs(r.t0 - w.t0) <= this.tolMs)) return false;
      const busy = this.remoteBusy(w.t0 - 300, w.t1 + 300);
      if (busy && !bag.has(n) && now - w.t1 < LIVE_WAIT_MS) { held = Math.min(held, i); return true; }
      return !(bag.has(n) && busy);
    }).map((k, i) => k && i < held);
    if (forSpeakAs) this.counters.speak_dropped_words += keep.filter((k, i) => !k && i < held).length;   // what Speak as did not say, in the call's counters
    if (forSpeakAs && held < words.length) this.counters.speak_held_words += words.length - held;
    return keep;
  }
  remotePartial(text: string, now: number): void {
    const ws = text.split(/\s+/).map(norm).filter(Boolean); if (!ws.length) return;
    this.partials.push({ at: now, words: new Set(ws) }); this.busy.push([now - 1500, now]);
    this.recheck(now, 'partial');
  }
  remoteVad(kind: 'start' | 'end', now: number): void {
    if (kind === 'start') { this.vadOpen ??= now; return; }
    this.busy.push([this.vadOpen ?? now - 500, now]); this.vadOpen = null;
  }
  /** A mic final. `release` is called once: with the text to use (all of it, or what is left after the echo), or null to drop it. */
  mic(id: string, words: TWord[], text: string, now: number, release: Pending['release']): void {
    this.counters.mic_lines++;
    const safeText = typeof text === 'string' ? text : '';
    const validWords = (Array.isArray(words) ? words : []).filter((w) => w && typeof w.w === 'string' && w.w.trim()
      && Number.isFinite(w.t0) && Number.isFinite(w.t1) && w.t1 >= w.t0);
    const ws = validWords.length ? validWords : safeText.split(/\s+/).filter(Boolean).map((w) => ({ w, t0: now - 1000, t1: now }));
    if (!ws.length) {
      this.counters.clean++;
      release(null, { words: 0, echo: 0, held_ms: 0, by: 'clean' });
      return;
    }
    const p: Pending = { id, words: ws, text: safeText, a: ws[0]!.t0, b: ws.at(-1)!.t1, at: now, release };
    this.counters.mic_words += ws.length;
    // nothing from them yet: still wait a moment, since their final (and its words) can land a little after the person's mic final;
    // but not when this final itself came late: their speech around these words would already show (the mic service closes
    // most turns by its 3 s timeout, so waiting would add 0.8 s to every line for nothing)
    if (!this.remoteBusy(p.a - 700, p.b + 700)) {
      if (now >= this.quietUntil(p)) { this.counters.clean++; release(p.text, { words: p.words.length, echo: 0, held_ms: 0, by: 'clean' }); return; }
      p.quiet = true; this.pending.push(p); return;
    }
    if (this.decide(p, now, 'final', false)) return;
    this.counters.held++; this.pending.push(p);
  }
  tick(now: number): void {
    for (const p of [...this.pending]) {
      if (p.quiet && !this.remoteBusy(p.a - 700, p.b + 700)) { if (now >= this.quietUntil(p)) { this.pending = this.pending.filter((x) => x !== p); this.counters.clean++; p.release(p.text, { words: p.words.length, echo: 0, held_ms: now - p.at, by: 'clean' }); } continue; }
      if (p.quiet) { p.quiet = false; this.counters.held++; }
      if (now - p.at >= this.holdMs) { this.counters.timeouts++; this.decide(p, now, 'timeout', true); }
    }
  }
  /** When a quiet line is clean: `quietMs` after it came, or sooner once its last word is TAIL_MS old (their partials for anything they
   *  said up to 0.7 s after it would be in by then); never later than before. */
  private quietUntil(p: Pending): number { return Math.min(p.at + this.quietMs, Math.max(p.at, p.b + QUIET_TAIL_MS)); }
  private remoteBusy(a: number, b: number): boolean {
    if (this.vadOpen !== null && this.vadOpen <= b) return true;
    return this.busy.some(([x, y]) => x <= b && a <= y);
  }
  private recheck(now: number, by: 'final' | 'partial'): void { for (const p of [...this.pending]) { if (p.quiet && !this.remoteBusy(p.a - 700, p.b + 700)) continue; if (p.quiet) { p.quiet = false; this.counters.held++; } this.decide(p, now, by, false); } }

  /** Marks each mic word as echo or not; returns true when it released the line. */
  private decide(p: Pending, now: number, by: EchoInfo['by'], force: boolean): boolean {
    const mw = p.words.map((w) => norm(w.w));
    const bag = new Set<string>(); for (const x of this.partials) if (x.at >= p.a - 1000 && x.at <= p.b + 8000) for (const w of x.words) bag.add(w);
    const timed = mw.map((w, i) => !!w && this.remote.some((r) => r.w === w && Math.abs(r.t0 - p.words[i]!.t0) <= this.tolMs));
    // what they are saying now counts only for mic words said while they were speaking (the person repeating their words after them is the person's)
    const inBag = mw.map((w, i) => !!w && bag.has(w) && this.remoteBusy(p.words[i]!.t0 - 300, p.words[i]!.t1 + 300));
    let echo = mw.map((_, i) => timed[i]! || inBag[i]!);
    // a word the two transcripts heard differently, between echoed words, is echo too (at most 2 in a row)
    for (let i = 0; i < echo.length; i++) if (!echo[i]) { let j = i; while (j < echo.length && !echo[j]) j++; if (j - i <= 2 && i > 0 && j < echo.length) for (let k = i; k < j; k++) echo[k] = true; i = j; }
    // only runs of 2+ echoed words count (one common word said by both is not an echo), unless the whole line is that word; 3+ when the
    // words' times are only spread over the line's sound: then two words both sides happen to say nearby look like an echo
    // (real echoes run to 5+ words)
    const runs: [number, number][] = []; for (let i = 0; i < echo.length;) { if (!echo[i]) { i++; continue; } let j = i; while (j < echo.length && echo[j]) j++; runs.push([i, j]); i = j; }
    const minRun = p.words.some((w) => w.approx) ? 3 : 2;
    echo = mw.map(() => false); for (const [i, j] of runs) if (j - i >= minRun || mw.length <= 2) for (let k = i; k < j; k++) echo[k] = true;
    // the edges of an echoed stretch that the two transcripts split differently ("…the speed at which you're | fixing things."):
    // up to 3 words next to an echoed run, said while they were still speaking, are theirs too
    const busyWord = (i: number) => this.remoteBusy(p.words[i]!.t0 - 300, p.words[i]!.t1 + 300);
    for (let i = 0; i < echo.length;) {
      if (echo[i]) { i++; continue; } let j = i; while (j < echo.length && !echo[j]) j++;
      const nextToEcho = (i > 0 && echo[i - 1]) || (j < echo.length && echo[j]);
      if (nextToEcho && j - i <= 3 && [...Array(j - i).keys()].every((d) => busyWord(i + d))) for (let k = i; k < j; k++) echo[k] = true;
      i = j;
    }
    const n = echo.filter(Boolean).length;
    // covered: their final words reach the end of this mic line, so nothing more will come; or most of the line already matched
    const covered = this.remote.some((r) => r.t1 >= p.b - 300) || n / Math.max(1, mw.length) >= 0.6;
    if (!covered && !force) return false;
    this.pending = this.pending.filter((x) => x !== p);
    const info: EchoInfo = { words: mw.length, echo: n, held_ms: now - p.at, by };
    if (!n) { this.counters.clean++; p.release(p.text, info); return true; }
    this.counters.echo_words += n;
    const kept = p.words.filter((_, i) => !echo[i]).map((w) => w.w);
    if (content(kept.map(norm)) < 2 || kept.length < 2) { this.counters.echo_lines++; p.release(null, info); return true; }
    this.counters.echo_partly++; p.release(kept.join(' '), info); return true;
  }
}
