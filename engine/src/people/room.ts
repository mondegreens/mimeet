// People in one room who share the person's microphone. The speech service says which voice each word is; this file says what a line of
// the microphone reads like then. The call keeps the state in room.json and each line's voices in its transcript (rows of kind `room`),
// so the window, Ask and the notes read one thing, during the call, after a restart and after the end.
// Only a recording started by hand with nobody on the other side can be a room. A line whose voice is not known is "Someone", never the
// person: a promise somebody else gave must not become theirs.
import fs from 'node:fs';
import path from 'node:path';
import type { Word } from '../speech/types.ts';

export type RoomPart = { voice: string; text: string; samples: number };
export type RoomState = {
  /** several voices were heard, so the microphone's lines are read by voice */
  on: boolean;
  /** the person said which voice is theirs, or named one */
  settled: boolean;
  /** not a room: the other side spoke first, a call app joined, or the person said it is only them */
  over: boolean;
  /** voices heard enough to have a number, in the order they got it; '' is a number no longer in use */
  voices: string[];
  owner: string[];
  names: Record<string, string>;
  /** the voice each label of a speech session stands for */
  labels: Record<string, string>;
};
export type RoomPick = { voice: string; choice: 'me' | 'not_me' } | { voice: string; name: string } | { choice: 'only_me' };
export type Spoken = { who: string; text: string };

export const SOMEONE = 'Someone';
const FILE = 'room.json', NUMBERED_NOTES = 'room-notes.json', NOTES = ['after.json', 'after.md'] as const;
export const emptyRoom = (): RoomState => ({ on: false, settled: false, over: false, voices: [], owner: [], names: {}, labels: {} });

const texts = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const textMap = (v: unknown): Record<string, string> => Object.fromEntries(Object.entries(v && typeof v === 'object' ? v : {}).filter((e): e is [string, string] => typeof e[1] === 'string'));
export function readRoom(dir: string): RoomState | null {
  let raw: Record<string, unknown>;
  try { raw = JSON.parse(fs.readFileSync(path.join(dir, FILE), 'utf8')) as Record<string, unknown>; } catch { return null; }
  return { on: raw.on === true, settled: raw.settled === true, over: raw.over === true, voices: texts(raw.voices), owner: texts(raw.owner), names: textMap(raw.names), labels: textMap(raw.labels) };
}
export function writeRoom(dir: string, state: RoomState): void {
  replaceFile(path.join(dir, FILE), JSON.stringify(state));
}
function replaceFile(target: string, text: string): void {
  fs.writeFileSync(`${target}.tmp`, text, { mode: 0o600 }); fs.renameSync(`${target}.tmp`, target);
}

/** A label told before its voice was known ("pending:session|label") is the voice it was linked to later. */
const voiceOf = (state: RoomState, voice: string): string => (voice.startsWith('pending:') ? state.labels[voice.slice('pending:'.length)] ?? voice : voice);
/** The number a voice is shown by until it has a name. */
export function speakerNumber(state: RoomState, voice: string): string | null {
  const at = state.voices.indexOf(voice);
  return at < 0 ? null : `Speaker ${at + 1}`;
}
function nameOf(state: RoomState, raw: string, ownerName: string): string {
  const voice = voiceOf(state, raw);
  if (state.owner.includes(voice)) return ownerName;
  return state.names[voice] ?? speakerNumber(state, voice) ?? SOMEONE;
}
/** A line of the microphone as the room reads it: one piece per change of speaker. */
export function spokenLine(state: RoomState, parts: readonly Pick<RoomPart, 'voice' | 'text'>[] | undefined, text: string, ownerName: string): Spoken[] {
  if (!parts?.length) return [{ who: SOMEONE, text }];
  const out: Spoken[] = [];
  for (const part of parts) {
    const who = nameOf(state, part.voice, ownerName), last = out.at(-1);
    if (last?.who === who) last.text += ` ${part.text}`; else out.push({ who, text: part.text });
  }
  return out;
}

type Run = { label: string; words: Word[] };
/** The words by speaker. One word given to somebody else in the middle of a sentence is a slip of the service and stays with the sentence. */
function runsOf(words: readonly Word[]): Run[] {
  const runs: Run[] = [];
  for (const word of words) {
    const last = runs.at(-1);
    if (last && (word.speaker === undefined || word.speaker === last.label)) last.words.push(word);
    else if (word.speaker !== undefined) runs.push({ label: word.speaker, words: [word] });
  }
  const out: Run[] = [];
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i]!, before = out.at(-1), after = runs[i + 1];
    const inside = before && after && before.label === after.label && run.words.length === 1 && !/\p{P}$/u.test(before.words.at(-1)!.w);
    if (inside || before?.label === run.label) before!.words.push(...run.words); else out.push({ label: run.label, words: [...run.words] });
  }
  return out;
}
export type LineRun = { label: string; text: string; first_sample: number; last_sample: number };
/** A line cut where the speaker changes, in its own letters. Words that cannot be found in it leave it whole, with the one who said most. */
export function lineRuns(text: string, words: readonly Word[]): LineRun[] {
  const runs = runsOf(words); if (!runs.length) return [];
  const span = (of: Word[]) => ({ first_sample: Math.min(...of.map((w) => w.s0)), last_sample: Math.max(...of.map((w) => w.s1)) });
  const starts: number[] = []; let from = 0;
  for (const run of runs) for (const [i, word] of run.words.entries()) {
    const at = text.indexOf(word.w, from);
    if (at < 0) {
      const most = runs.reduce((a, b) => (b.words.length > a.words.length ? b : a));
      return [{ label: most.label, text, ...span(most.words) }];
    }
    if (i === 0) starts.push(at);
    from = at + word.w.length;
  }
  return runs.map((run, i) => ({ label: run.label, text: text.slice(i ? starts[i] : 0, starts[i + 1] ?? text.length).trim(), ...span(run.words) }));
}

/** What the person said about a voice. False: the voice is not one of the room's, or the name is empty. */
export function applyPick(state: RoomState, pick: RoomPick, isOwner: (name: string) => boolean): boolean {
  if (!('voice' in pick)) { state.on = false; state.over = true; state.settled = true; return true; }
  const { voice } = pick;
  if (!state.on || !voice || !state.voices.includes(voice)) return false;
  const name = 'name' in pick ? pick.name.trim() : '';
  if ('name' in pick && !name) return false;
  state.owner = state.owner.filter((v) => v !== voice);
  if ('name' in pick ? isOwner(name) : pick.choice === 'me') { state.owner.push(voice); delete state.names[voice]; }
  else if (name) state.names[voice] = name;
  state.settled = true;
  return true;
}

/** Every line's voices from the transcript's rows; the last row of a line stands. */
export function roomParts(rows: readonly Record<string, unknown>[]): Map<string, RoomPart[]> {
  const out = new Map<string, RoomPart[]>();
  for (const row of rows) if (row.kind === 'room' && typeof row.seg_id === 'string' && Array.isArray(row.parts)) {
    out.set(row.seg_id, (row.parts as Partial<RoomPart>[]).flatMap((p) => (typeof p?.voice === 'string' && typeof p.text === 'string' ? [{ voice: p.voice, text: p.text, samples: Number(p.samples) || 0 }] : [])));
  }
  return out;
}

/** The numbers of the room as names, for notes written before the person said who is who. */
function givenNames(state: RoomState, ownerName: string): Map<string, string> {
  return new Map(state.voices.flatMap((voice, i) => {
    const number = `Speaker ${i + 1}`, name = state.on ? nameOf(state, voice, ownerName) : ownerName;
    return name === number ? [] : [[number, name] as const];
  }));
}
/** Every "Speaker 2" in a text, or in the texts of a record, under the name it has now. */
function withNames(value: unknown, names: Map<string, string>): unknown {
  return typeof value === 'string' ? value.replace(/\bSpeaker \d+\b/g, (n) => names.get(n) ?? n)
    : Array.isArray(value) ? value.map((x) => withNames(x, names))
      : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, x]) => [k, withNames(x, names)])) : value;
}
/** The notes as they were written, with the room's numbers: a name given or corrected later always takes the place of a number. */
export function keepNumberedNotes(dir: string): void {
  replaceFile(path.join(dir, NUMBERED_NOTES), JSON.stringify(Object.fromEntries(NOTES.map((name) => [name, fs.readFileSync(path.join(dir, name), 'utf8')]))));
}
/** The written notes under the names the voices have now; nothing to do while there are none. */
export function nameNotes(dir: string, state: RoomState, ownerName: string): void {
  let kept: Partial<Record<(typeof NOTES)[number], string>>;
  try { kept = JSON.parse(fs.readFileSync(path.join(dir, NUMBERED_NOTES), 'utf8')) as typeof kept; } catch { return; }
  const names = givenNames(state, ownerName);
  for (const name of NOTES) {
    const text = kept[name]; if (typeof text !== 'string') continue;
    replaceFile(path.join(dir, name), name.endsWith('.json') ? JSON.stringify(withNames(JSON.parse(text), names), null, 1) : String(withNames(text, names)));
  }
}
