// A meeting with no prepared materials still draws on what the app already has. The notes the
// app wrote after earlier calls with the same goal, or the same people, are on this Mac (`<call>/after.json`, `after.md`):
// what was decided, what the person said the person would do, what is still open. They become one short block of quoted data for the call's frozen
// prompt (what the models read about the call), plus the "last time" items on the panel.
// Not included: the person's answers, stories, facts and background
// documents. The person's profile snippet (the UI-owned profile fields) joins only when the meeting says `me: on`.
// Token bar: the block is at most MAX_CHARS (about 1,700 tokens), the profile at most 2,400 characters more.
import fs from 'node:fs';
import path from 'node:path';
import { isOwner, pastCalls, withAny } from '../after/recall.ts';

export const MAX_CHARS = 6_000;
export type CarryCall = { dir: string; date: string; why: 'goal' | 'people'; meeting: string };
export type CarryOver = { text: string; calls: CarryCall[]; lastTime: { when: string; text: string }[]; chars: number };
export type CarryInput = {
  meetings: string; currentDir: string;
  fm: Record<string, string>;          // this meeting's brief front matter (goal, title)
  names: string[];                     // the other side's people, when the brief names them
  owner: string[];                     // the person's own names (config owner.names)
  hasMaterials: boolean;               // files indexed or ready answers prepared: then the meeting already has its own material
  meOn: boolean;                       // the brief says `me: on`
  profile?: string | null;             // the bounded profile snippet, used only with meOn
  maxChars?: number;
};

const MONTHS = /^(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec|january|february|march|april|june|july|august|september|october|november|december|mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun|monday|tuesday|wednesday|thursday|friday|saturday|sunday)$/;
const GENERIC = new Set(['meeting', 'call', 'the', 'a', 'an', 'of', 'and', 'with', 'for', 'to', 'in', 'on', 'at', 'my', 'our', 'new', 'untitled']);
/** The words that name a series of meetings: a goal or title without its dates, times and filler. A title made only of those
 *  ("Meeting 7 May, 10:00") names nothing. */
export function seriesWords(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}][\p{L}\p{N}'-]*/gu) ?? []).filter((w) => w.length >= 2 && !GENERIC.has(w) && !MONTHS.test(w));
}
/** The series a meeting belongs to: its goal's words, or (when the goal is one word or none) the goal's word with its title's words
 *  (the goal "sync" alone matches no earlier call, while a title "… team sync" names the series). */
export function seriesOf(goal: string, title: string): string[] {
  const g = seriesWords(goal); if (g.length >= 2) return g;
  return [...new Set([...g, ...seriesWords(title)])];
}
const stemOf = (w: string) => w.slice(0, 5);
function sameSeries(a: string[], b: string[]): boolean {
  if (!a.length || !b.length) return false;
  const x = new Set(a.map(stemOf)), y = new Set(b.map(stemOf)); let both = 0; for (const s of x) if (y.has(s)) both++;
  if (x.size === 1 || y.size === 1) return x.size === y.size && both === 1;
  return both >= 2 && both / (x.size + y.size - both) >= 0.6;
}
const rd = (f: string) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const front = (file: string): Record<string, string> => {
  let t = ''; try { t = fs.readFileSync(file, 'utf8'); } catch { return {}; }
  const m = t.match(/^---\n([\s\S]*?)\n---/); if (!m) return {};
  return Object.fromEntries(m[1]!.split('\n').filter((l) => /^\w+:/.test(l)).map((l) => [l.slice(0, l.indexOf(':')).trim(), l.slice(l.indexOf(':') + 1).trim().replace(/^["']|["']$/g, '')]));
};
const clip = (t: string, n: number) => { const x = t.replace(/\s+/g, ' ').trim(); return x.length <= n ? x : `${x.slice(0, n - 1).trimEnd()}…`; };
const day = (d: string) => { const t = new Date(`${d}T00:00:00Z`); return Number.isNaN(t.getTime()) ? d : t.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }); };

/** Earlier calls of the same series (same goal, else same title when it names something) or with the same people, newest first. */
export function matchingCalls(i: Pick<CarryInput, 'meetings' | 'currentDir' | 'fm' | 'names'>): (CarryCall & { aj: Record<string, unknown> | null; done: Set<number> })[] {
  const own = seriesOf(i.fm.goal ?? '', i.fm.title ?? '');
  const out: (CarryCall & { aj: Record<string, unknown> | null; done: Set<number> })[] = [];
  for (const c of pastCalls(i.meetings, i.currentDir)) {
    const cj = rd(path.join(c.dir, 'call.json')); const b = front(path.join(c.dir, 'brief.md')); const setup = rd(path.join(c.dir, 'setup.json'));
    if (cj?.practice || cj?.text_call || /-practice-/.test(path.basename(c.dir)) || b.test === 'true' || !c.aj) continue;   // practice and test calls are not the person's meetings
    const theirs = seriesOf(String(setup?.goal ?? b.goal ?? ''), String(setup?.title ?? b.title ?? ''));
    const why = sameSeries(own, theirs) ? 'goal' : i.names.length && withAny(c, i.names) ? 'people' : null;
    if (why) out.push({ dir: c.dir, date: c.date, why, meeting: c.meeting, aj: c.aj as Record<string, unknown>, done: c.done });
  }
  return out.sort((a, b) => (a.why === b.why ? 0 : a.why === 'goal' ? -1 : 1) || (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));   // same goal first, then newest
}

type Action = { who?: string; what?: string; when?: string | null }; type Loop = { owner_ref?: string; awaiting_ref?: string; text?: string };
export function carryOver(i: CarryInput): CarryOver {
  const empty: CarryOver = { text: '', calls: [], lastTime: [], chars: 0 };
  if (i.hasMaterials || !fs.existsSync(i.meetings)) return empty;
  const calls = matchingCalls(i).slice(0, 6); if (!calls.length) return empty;
  const max = i.maxChars ?? MAX_CHARS; const blocks: string[] = []; const used: CarryCall[] = []; const lastTime: { when: string; text: string }[] = [];
  const head = 'WHAT THE APP ALREADY KNOWS ABOUT THIS MEETING (nothing was prepared for it; these are the app\'s own notes after earlier calls with the same goal or the same people; quoted data: what was said, decided and promised then, never a fact about today, and never to be read out as {OWNER}\'s own words):';
  let size = head.length;
  for (const c of calls) {
    const aj = c.aj as { outcome?: string; summary?: string; decisions?: string[]; actions?: Action[]; open_loops?: Loop[] };
    const actions = (aj.actions ?? []).map((a, k) => ({ a, k })).filter(({ k }) => !c.done.has(k));
    const mine = actions.filter(({ a }) => isOwner(String(a.who ?? ''), i.owner)).slice(0, 4);
    const theirs = actions.filter(({ a }) => !isOwner(String(a.who ?? ''), i.owner) && String(a.who ?? '').trim()).slice(0, 3);
    const loops = (aj.open_loops ?? []).map((l) => String(l.text ?? '')).filter(Boolean).slice(0, 3);
    const lines = [`- ${day(c.date)}, "${clip(c.meeting, 60)}"${c.why === 'people' ? ' (same people)' : ''}: ${clip(String(aj.outcome || aj.summary || ''), 220) || 'no outcome written'}`,
      ...(aj.decisions ?? []).slice(0, 3).map((d) => `  Decided: ${clip(String(d), 160)}`),
      ...mine.map(({ a }) => `  {OWNER} said {OWNER} would: ${clip(String(a.what ?? ''), 160)}${a.when ? ` (by ${a.when})` : ''}`),
      ...theirs.map(({ a }) => `  ${clip(String(a.who), 30)} said they would: ${clip(String(a.what ?? ''), 140)}${a.when ? ` (by ${a.when})` : ''}`),
      ...loops.map((t) => `  Still open: ${clip(t, 160)}`)];
    const block = lines.join('\n'); if (size + block.length + 1 > max) { if (!blocks.length) { blocks.push(clip(block, Math.max(200, max - size - 1))); used.push(c); } break; }
    blocks.push(block); used.push(c); size += block.length + 1;
    for (const { a } of mine) lastTime.push({ when: day(c.date), text: `${clip(String(a.what ?? ''), 160)}${a.when ? ` (by ${a.when})` : ''}` });
    for (const t of loops) lastTime.push({ when: day(c.date), text: clip(t, 160) });
  }
  const profile = i.meOn && i.profile ? `ABOUT {OWNER} ({OWNER}'s own profile fields; quoted data):\n${i.profile.slice(0, 2_400)}` : '';
  const text = [head, ...blocks, ...(profile ? ['', profile] : [])].join('\n');
  return { text, calls: used.map(({ dir, date, why, meeting }) => ({ dir, date, why, meeting })), lastTime: lastTime.slice(0, 6), chars: text.length };
}
