// The memory of earlier meetings, brought up without being asked for.
// Three uses, all from the person's own record on this Mac, no model call:
//  - briefFor: before a meeting, per person: how often they met, what the person owes them, what they owe the person, what still is open,
//    what the person knows about them; plus the questions the person's prepared answers expect.
//  - CallMemory: in the call, each line is compared by meaning with what was said, decided and promised in earlier meetings
//    with the same people; a close match comes up by itself ("Last time: …"), once, never more often than every 20 s.
//  - owedToOwner: what other people owe the person (the notes' open loops where someone else owes and the person waits) in calls of the last
//    30 days that is not ticked off, for Home. Only items the person waits for count: listing every action of others would fill
//    "Owed to You" with colleagues' tasks to each other.
import fs from 'node:fs';
import path from 'node:path';
import { localDay } from '../text/local-day.ts';
import { COMMON_MIN, COMMON_SHARE, commonWords as commonStems, nameForm, searchable, stemOf, wordsOf } from '../text/locale.ts';

type Embed = (texts: string[], kind: 'query' | 'passage') => Promise<Float32Array[]>;
export type Memory = { text: string; kind: 'promise' | 'decision' | 'open' | 'said'; who: string; meeting: string; date: string; dir: string; score: number };
/** `loop`: the open loop's index in after.json; `index`: the action that says the same thing (its due date, and Done ticks it too),
 *  null when none does. Done is kept in after-state.json: `loops_done` for loops, `done` for actions. */
export type Owed = { who: string; what: string; when: string | null; meeting: string; date: string; dir: string; index: number | null; loop?: number;
  same?: { dir: string; index: number | null; loop?: number }[] };
export type PersonBrief = { name: string; meetings: number; last: string | null; you_owe: Owed[]; they_owe: Owed[]; open: string[]; notes: string[] };

const rd = (f: string) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const jl = (f: string) => fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }) : [];
const cos = (a: Float32Array, b: Float32Array) => { let s = 0, na = 0, nb = 0; for (let i = 0; i < a.length; i++) { s += a[i]! * b[i]!; na += a[i]! * a[i]!; nb += b[i]! * b[i]!; } return s / (Math.sqrt(na * nb) || 1); };
/** One name in two forms: the same word, or one with another ending (text/locale.ts nameForm), in any language. */
const sameName = (x: string, y: string) => nameForm(x, y) || nameForm(y, x);
/** The same person: first names match (in any of their forms), or one full name contains the other. */
export const samePerson = (a: string, b: string) => {
  const x = a.trim().toLowerCase(), y = b.trim().toLowerCase(); if (!x || !y) return false;
  const fx = x.split(/\s+/)[0]!, fy = y.split(/\s+/)[0]!;
  // two full names with different surnames are two people, whatever their first names (a second "Anna" in another company must not
  // get the first Anna's memory); one name alone still matches the full one by its first name
  const lx = x.split(/\s+/).slice(1).join(' '), ly = y.split(/\s+/).slice(1).join(' ');
  if (lx && ly && !sameName(lx, ly) && !lx.includes(ly) && !ly.includes(lx)) return false;
  // one full name holds the other's words ("Anna Petrova" holds "Petrova"); letters inside a word are no name ("Ганна" holds "анна")
  const wx = x.split(/\s+/), wy = y.split(/\s+/), holds = (a: string[], b: string[]) => b.every((w) => a.includes(w));
  return x === y || sameName(fx, fy) || holds(wx, wy) || holds(wy, wx);
};
// Meaning alone cannot tell small talk from a real reference: this on-device embedder scores "can everyone see my screen"
// closer to a pricing call (0.835) than "you promised twenty percent off the fee" (0.789). So a memory
// must also share a real word with the line (budget, fee, hotfix, QA), compared by stem so endings in any language still match.
// A real word is a rare one, in any language: no stop list. The embedder's own vocabulary says how usual a word is
// (E5Embedder.wordScore); the record and this call add the words they keep repeating. A word's length says nothing: "fee" and "QA"
// carry the meaning, "should" and "writing" do not.
/** A word scored above this is usual ("time", "again", "сейчас" sit near it) and shares nothing; one unit below it counts in full. */
const USUAL_WORD = -11.5;
/** What sharing real words adds to the closeness in meaning, at most. */
const SHARED_WORD_BONUS = 0.04;
/** The least closeness, with the shared words, that brings a memory up. */
const MEMORY_MIN_SCORE = 0.815;
/** The words of a line that can carry content, by stem (text/locale.ts stemOf), in any language: not a number. Which of them
 *  are common is learnt from the record (commonStems), not from a list. */
export function contentStems(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of wordsOf(text)) if (searchable(w) && !/^\p{N}+$/u.test(w)) out.add(stemOf(w));
  return out;
}
export const isOwner = (w: string, owner: string[]) => /^(you|me|i)$/i.test(w.trim()) || owner.some((o) => samePerson(o, w));   // owner: the configured names (owner.ts)

/** The past calls (not pending, not this one) with their notes, people and date, newest first. */
export function pastCalls(meetings: string, exclude: string | null) {
  if (!fs.existsSync(meetings)) return [];
  return fs.readdirSync(meetings).filter((n) => n !== 'pending' && !n.startsWith('.')).sort().reverse().map((name) => path.join(meetings, name))
    .filter((dir) => dir !== exclude).flatMap((dir) => {
      const cj = rd(path.join(dir, 'call.json')); if (!cj?.started_at) return [];
      const setup = rd(path.join(dir, 'setup.json')), aj = rd(path.join(dir, 'after.json'));
      const brief = fs.existsSync(path.join(dir, 'brief.md')) ? fs.readFileSync(path.join(dir, 'brief.md'), 'utf8') : '';
      const people = [...(setup?.people ?? []).map((p: { name: string }) => String(p.name)), ...(brief.match(/name:\s*([^,}\n]+)/g) ?? []).map((x) => x.replace(/name:\s*/, '').trim())].filter(Boolean);
      const meeting = String(setup?.title ?? aj?.title ?? path.basename(dir).replace(/^\d{4}-\d{2}-\d{2}T[\d-]+-[a-z0-9]+-/, '').replace(/-/g, ' '));
      const state = rd(path.join(dir, 'after-state.json'));
      const done = new Set<number>((state?.done ?? []) as number[]), loopsDone = new Set<number>((state?.loops_done ?? []) as number[]);
      return [{ dir, date: localDay(String(cj.started_at)), people, meeting, aj, done, loopsDone }];
    });
}
/** A meeting with any of these people. A first name alone in the notes ("Anna") is the invited person of that name, when there is
 *  one: it is no meeting with another Anna. */
export const withAny = (c: { people: string[]; aj: { actions?: { who?: string }[]; open_loops?: { owner_ref?: string; awaiting_ref?: string }[] } | null }, names: string[]) =>
  names.some((n) => {
    const inNotes = (who?: string) => { const w = String(who ?? ''); return samePerson(c.people.find((p) => samePerson(p, w)) ?? w, n); };
    return c.people.some((p) => samePerson(p, n)) || (c.aj?.actions ?? []).some((a) => inNotes(a.who))
      || (c.aj?.open_loops ?? []).some((l) => inNotes(l.owner_ref) || inNotes(l.awaiting_ref));
  });

type Call = ReturnType<typeof pastCalls>[number];
type Action = { who?: string; what?: string; when?: string | null };
type Loop = { owner_ref?: string; awaiting_ref?: string; kind?: string; text?: string };
/** A promise or a request is owed; an unanswered question is not (it shows as "still open" in the brief before a meeting).
  */
const OWED_KINDS = new Set(['promise', 'request']);
/** Least content words an action shares with a loop to be the same thing (stems, as CallMemory compares them). */
const SAME_THING_STEMS = 2;
/** What someone else owes the person in one call: the open loops they owe and the person waits for, not ticked off; `debtor` narrows to one person. */
/** The common words of the record's actions and open loops (commonStems), for telling whether an action and a loop say the same thing. */
function recordCommon(calls: Call[]): (stem: string) => boolean {
  return commonStems(calls.flatMap((c) => [...((c.aj?.actions ?? []) as Action[]).map((a) => String(a.what ?? '')), ...((c.aj?.open_loops ?? []) as Loop[]).map((l) => String(l.text ?? ''))]).map(contentStems));
}
function owedIn(c: Call, owner: string[], common: (stem: string) => boolean, debtor?: string): Owed[] {
  const actions = (c.aj?.actions ?? []) as Action[];
  return ((c.aj?.open_loops ?? []) as Loop[]).flatMap((l, k) => {
    const by = String(l.owner_ref ?? '').trim(), text = String(l.text ?? '').trim();
    if (!OWED_KINDS.has(String(l.kind)) || !by || !text || isOwner(by, owner) || !isOwner(String(l.awaiting_ref ?? ''), owner) || (debtor && !samePerson(by, debtor))) return [];
    const ls = contentStems(text); let best: number | null = null, most = 0;
    actions.forEach((a, i) => { if (!samePerson(String(a.who ?? ''), by)) return; let ov = 0; for (const st of contentStems(String(a.what ?? ''))) if (ls.has(st) && !common(st)) ov++; if (ov > most) { most = ov; best = i; } });
    const index = most >= SAME_THING_STEMS ? best : null;
    if (c.loopsDone.has(k) || (index !== null && c.done.has(index))) return [];
    return [{ who: by, what: text, when: index !== null ? actions[index]!.when ?? null : null, meeting: c.meeting, date: c.date, dir: c.dir, index, loop: k }];
  });
}

/** Before a meeting: per person, what the record says. `notesOf` reads the people store (kept notes about that person). */
export function briefFor(meetings: string, names: string[], owner: string[], notesOf: (name: string) => string[] = () => [], exclude: string | null = null): PersonBrief[] {
  const calls = pastCalls(meetings, exclude), common = recordCommon(calls);
  return names.filter(Boolean).map((name) => {
    const mine = calls.filter((c) => withAny(c, [name]));
    const youOwe = mine.flatMap((c) => (c.aj?.actions ?? []).map((a: Action, i: number) => ({ a, i, c })))
      .filter(({ a, i, c }) => !c.done.has(i) && isOwner(String(a.who ?? ''), owner))
      .map(({ a, i, c }) => ({ who: String(a.who ?? ''), what: String(a.what ?? ''), when: a.when ?? null, meeting: c.meeting, date: c.date, dir: c.dir, index: i }));
    const open = mine.flatMap((c) => (c.aj?.open_loops ?? []).filter((l: { owner_ref?: string; awaiting_ref?: string }) => samePerson(String(l.owner_ref ?? ''), name) || samePerson(String(l.awaiting_ref ?? ''), name))
      .map((l: { text?: string }) => String(l.text ?? ''))).filter(Boolean).slice(0, 4);
    // "you owe" is about this person's meetings only when the promise names nobody else; a promise to the group counts for each
    return { name, meetings: mine.length, last: mine[0]?.date ?? null, you_owe: youOwe.slice(0, 5), they_owe: mine.flatMap((c) => owedIn(c, owner, common, name)).slice(0, 5), open, notes: notesOf(name).slice(0, 5) };
  });
}

/** What other people owe the person from the last `days` days that the person has not ticked off, newest first (Home's "Owed to You"). */
export function owedToOwner(meetings: string, owner: string[], days = 30, now = Date.now()): Owed[] {
  const since = new Date(now - days * 86_400_000).toISOString().slice(0, 10);
  const calls = pastCalls(meetings, null), common = recordCommon(calls);
  return calls.filter((c) => c.date >= since).flatMap((c) => owedIn(c, owner, common))
    // the same promise repeated in two meetings is one thing owed: the newest stands, and Done ticks every copy
    .reduce((acc: Owed[], o) => { const k = acc.find((x) => samePerson(x.who, o.who) && x.what.trim().toLowerCase() === o.what.trim().toLowerCase());
      if (k) (k.same ??= []).push({ dir: o.dir, index: o.index, loop: o.loop }); else acc.push({ ...o, same: [] }); return acc; }, []);
}

/** Lines of a call whose words are counted (a long call's later lines are compared against the first ones). */
const LINE_DF_MAX = 3000;
/** In the call: what the record says about what was just said. Built once per call from the earlier meetings with these
 *  people (their notes, promises, decisions and what was said), embedded once; each new line costs one query embedding. */
export class CallMemory {
  private cands: Omit<Memory, 'score'>[] = []; private vecs: Float32Array[] = []; private stems: Map<string, number>[] = []; private ready: Promise<void> | null = null;
  private shown = new Set<string>(); private lastAt = 0; private busy = false;
  /** the memory's common words (learnt from its items), and how many of the call's lines hold each word (bounded: LINE_DF_MAX lines) */
  private common: (stem: string) => boolean = () => false; private lineDf = new Map<string, number>(); private lines = 0;
  private o: { meetings: string; currentDir: string; names: string[]; series?: string[]; owner: string[]; embed: Embed; emit: (m: Memory) => void;
    wordScore: (word: string) => number;
    threshold?: number; minGapMs?: number; log?: (e: Record<string, unknown>) => void };
  constructor(o: CallMemory['o']) { this.o = o; }
  get size(): number { return this.cands.length; }
  /** The words of a text that can tie it to another one, by stem: how much each counts, 0 (left out) to 1. */
  private realWords(text: string): Map<string, number> {
    const out = new Map<string, number>();
    for (const w of wordsOf(text)) {
      if (!searchable(w) || /^\p{N}+$/u.test(w)) continue;
      const weight = Math.min(1, USUAL_WORD - this.o.wordScore(w)), stem = stemOf(w);
      if (weight > (out.get(stem) ?? 0)) out.set(stem, weight);
    }
    return out;
  }
  /** A name learned mid-call (the person named a voice): the memory is rebuilt with it, so earlier meetings with them come up. */
  addNames(names: string[]): void {
    const add = names.map((x) => x.trim()).filter((x) => x && !this.o.names.some((y) => samePerson(y, x)));
    if (!add.length) return;
    this.o.names = [...this.o.names, ...add]; this.ready = null; this.cands = []; this.vecs = []; this.stems = [];
    void this.prepare();
  }
  /** Builds the memory (once). Without known people or earlier calls of the same series there is nothing to remember: a first meeting stays quiet. */
  prepare(): Promise<void> {
    if (this.ready) return this.ready;
    this.ready = (async () => {
      if (!this.o.names.length && !this.o.series?.length) return;
      // the people's calls, and the calls of the same series (same goal) when the meeting has no people yet
      for (const c of pastCalls(this.o.meetings, this.o.currentDir).filter((c) => (this.o.names.length && withAny(c, this.o.names)) || this.o.series?.includes(c.dir)).slice(0, 40)) {
        for (const a of c.aj?.actions ?? []) this.cands.push({ text: `${a.what}${a.when ? ` (by ${a.when})` : ''}`, kind: 'promise', who: String(a.who ?? ''), meeting: c.meeting, date: c.date, dir: c.dir });
        for (const d of c.aj?.decisions ?? []) this.cands.push({ text: String(d), kind: 'decision', who: '', meeting: c.meeting, date: c.date, dir: c.dir });
        for (const l of c.aj?.open_loops ?? []) this.cands.push({ text: String(l.text ?? ''), kind: 'open', who: String(l.owner_ref ?? ''), meeting: c.meeting, date: c.date, dir: c.dir });
        for (const t of jl(path.join(c.dir, 'live', 'transcript.jsonl')).filter((x) => x.kind === 'final' && x.used !== false && String(x.text ?? '').split(/\s+/).length >= 5))
          this.cands.push({ text: String(t.text), kind: 'said', who: String(t.who ?? ''), meeting: c.meeting, date: c.date, dir: c.dir });
      }
      this.cands = this.cands.filter((c) => c.text.trim()).slice(0, 1500);
      const texts = this.cands.map((c) => c.text.replace(/\s*\(by [^)]*\)$/, ''));
      this.common = texts.length < COMMON_MIN ? () => false : commonStems(texts.map(contentStems));
      // a batch at a time, so the call is not held up while a long record is read
      for (let i = 0; i < this.cands.length; i += 64) {
        this.stems.push(...texts.slice(i, i + 64).map((t) => this.realWords(t)));
        this.vecs.push(...await this.o.embed(this.cands.slice(i, i + 64).map((c) => c.text.slice(0, 400)), 'passage'));
      }
      this.o.log?.({ event: 'memory_ready', items: this.cands.length });
    })().catch((e) => { this.o.log?.({ event: 'memory_failed', error: String(e).slice(0, 200) }); this.cands = []; this.vecs = []; });
    return this.ready;
  }
  /** One final line of the call. Returns what was shown, if anything (for tests); never throws into the call. */
  async onLine(text: string, now = Date.now()): Promise<Memory | null> {
    // every line counts toward the call's common words, also the ones that are not compared
    const said = contentStems(text);
    if (this.lines < LINE_DF_MAX) { this.lines++; for (const w of said) this.lineDf.set(w, (this.lineDf.get(w) ?? 0) + 1); }
    if (this.busy || text.split(/\s+/).length < 5 || now - this.lastAt < (this.o.minGapMs ?? 20_000)) return null;
    this.busy = true;
    try {
      await this.prepare(); if (!this.cands.length) return null;
      // a word the call keeps saying is no reference either: it counts only while rare in the call so far
      const qs = new Map([...this.realWords(text)].filter(([w]) => !this.common(w) && !(this.lines >= COMMON_MIN && (this.lineDf.get(w) ?? 0) > this.lines * COMMON_SHARE)));
      if (!qs.size) { this.o.log?.({ event: 'memory_query', score: 0, overlap: 0, shown: false }); return null; }
      const [q] = await this.o.embed([text], 'query');
      // only memories that share a real word with the line; among them the closest in meaning
      let best = -1, bi = -1, bo = 0;
      for (let i = 0; i < this.vecs.length; i++) {
        let ov = 0; for (const [st, weight] of this.stems[i]!) if (qs.has(st)) ov += Math.min(weight, qs.get(st)!); if (!ov) continue;
        const s = cos(q!, this.vecs[i]!) + SHARED_WORD_BONUS * Math.min(ov, 1); if (s > best) { best = s; bi = i; bo = ov; }
      }
      const c = bi >= 0 ? this.cands[bi] : undefined; const key = c?.text.toLowerCase().slice(0, 80) ?? '';
      const T = this.o.threshold ?? MEMORY_MIN_SCORE;
      this.o.log?.({ event: 'memory_query', score: Number(best.toFixed(3)), overlap: Number(bo.toFixed(2)), shown: !!c && best >= T && !this.shown.has(key) });
      if (!c || best < T || this.shown.has(key)) return null;
      this.shown.add(key); this.lastAt = now; const m = { ...c, score: best }; this.o.emit(m); return m;
    } catch (e) { this.o.log?.({ event: 'memory_failed', error: String(e).slice(0, 200) }); return null; }
    finally { this.busy = false; }
  }
}
