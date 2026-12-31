// A meeting folder read as passages: the one place that says what Ask can find in a meeting (its notes, what was said, its
// brief and its files). The library (recall/library.ts) derives its index from these; the same reading serves a meeting the
// index has not reached yet. The folder is the source of truth: nothing here writes to it.
import Database from 'better-sqlite3';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { meetingTitle } from '../stores/meeting-title.ts';
import type { PassageKind } from '../answer/seam.ts';
import { fullTextsOf } from '../stores/materials.ts';
import { readRoom, roomParts, spokenLine } from '../people/room.ts';
import { localDay, localTime } from '../text/local-day.ts';

export type RawPassage = { kind: PassageKind; who: string; text: string; file: string; locator: string;
  /** a file chunk's vector as its meeting's index stored it (the same on-device embedder), else null */
  vec: Float32Array | null };
export type MeetingRead = { date: string; title: string; people: string[]; passages: RawPassage[] };

/** What was said, in windows of consecutive lines: enough words to mean something, few enough to name who said it. */
const WINDOW_WORDS = 50, WINDOW_LINES = 4, MIN_WORDS = 4;
/** A brief is split into pieces of about this many words. */
const BRIEF_WORDS = 120;
/** The source files whose size and time make a meeting's fingerprint (an index in WAL mode keeps recent writes in -wal). */
const SOURCES = ['call.json', 'setup.json', 'after.json', 'brief.md', 'voices.json', 'room.json', 'live/transcript.jsonl', 'live/summaries.jsonl', 'live/events.jsonl', 'index.sqlite', 'index.sqlite-wal'];

const rd = (f: string) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const jl = (f: string): Record<string, unknown>[] => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }); } catch { return []; } };
const words = (t: string) => t.split(/\s+/).filter(Boolean).length;

/** A practice or a typed test call is not one of the person's meetings: Ask never quotes it as one (as prep/carryover.ts). */
function isTrial(dir: string): boolean {
  if (/-practice-/.test(path.basename(dir))) return true;
  const c = rd(path.join(dir, 'call.json')); return !!(c?.practice || c?.text_call);
}
/** Every meeting folder: one per call (call.json) and the prepared ones (pending/<slug>), newest first by folder name. */
export function meetingDirs(meetings: string): string[] {
  const list = (d: string) => { try { return fs.readdirSync(d).filter((n) => !n.startsWith('.')).map((n) => path.join(d, n)).filter((p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } }); } catch { return []; } };
  const calls = list(meetings).filter((d) => fs.existsSync(path.join(d, 'call.json')) && !isTrial(d));
  return [...calls.sort().reverse(), ...list(path.join(meetings, 'pending')).sort().reverse()];
}

/** The meeting folders not in `indexed`, newest first: a question looks closer only at names the index has not got, so it does not
 *  read every folder of a large archive. */
export function unindexedDirs(meetings: string, indexed: Set<string>): string[] {
  const names = (d: string) => { try { return fs.readdirSync(d).filter((n) => !n.startsWith('.')).sort().reverse().map((n) => path.join(d, n)); } catch { return []; } };
  const isDir = (p: string) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
  const calls = names(meetings).filter((d) => !indexed.has(d) && path.basename(d) !== 'pending' && isDir(d) && fs.existsSync(path.join(d, 'call.json')) && !isTrial(d));
  return [...calls, ...names(path.join(meetings, 'pending')).filter((d) => !indexed.has(d) && isDir(d))];
}
/** A meeting's fingerprint: changes whenever a source file changes. `version` makes every meeting read again when the reading does. */
export function fingerprint(dir: string, version: string): string {
  return [version, ...SOURCES.map((f) => { try { const s = fs.statSync(path.join(dir, f)); return `${s.size}:${Math.round(s.mtimeMs)}`; } catch { return '-'; } })].join('|');
}

/** A stable id for a passage's content: a meeting read again keeps the vectors of the passages that did not change. */
export function passageHash(p: Pick<RawPassage, 'kind' | 'who' | 'text' | 'file' | 'locator'>): string {
  return crypto.createHash('sha1').update(`${p.kind}\n${p.who}\n${p.file}\n${p.locator}\n${p.text}`).digest('hex');
}

/** A speech service's label for a voice not yet named (speaker_0, p2, voice1, Remote), never shown to the person. "Speaker 2", with a
 *  space, is the window's own name for a row. */
const RAW_VOICE = /^(speaker_?\d+|[ps]?\d+|voice\d+|remote|unconfirmed speaker|someone|el-\d+\|.*)$/i;
export const transcriptRows = (dir: string) => jl(path.join(dir, 'live', 'transcript.jsonl'));
/** The names the call learned for the other side's lines, by line id. A line's voice is the speech service's label: on the line
 *  itself, or on a later metadata row of that line when the service names voices after the words. The call's events tie that label
 *  in its session to a person of the call (speaker_map) and a person to a name (identity, the window's own source). The line an
 *  identity event names is not the voice named: "Anna, what do you think?" names the next speaker, so the tie goes through the
 *  person, never through the line. */
export function learnedNames(dir: string, rows = transcriptRows(dir)): Map<string, string> {
  const person = new Map<string, string>(), name = new Map<string, string>(), label = new Map<string, string>(), out = new Map<string, string>();
  for (const e of jl(path.join(dir, 'live', 'events.jsonl'))) {
    if (e.type === 'speaker_map' && typeof e.raw === 'string' && typeof e.key === 'string') person.set(e.raw, e.key);
    else if (e.type === 'identity' && typeof e.label === 'string' && typeof e.name === 'string' && e.name.trim()) name.set(e.label, e.name.trim());
  }
  for (const l of rows) if (l.kind === 'source_metadata' && typeof l.seg_id === 'string' && typeof l.speaker === 'string') label.set(l.seg_id, l.speaker);
  for (const l of rows) {
    if (l.kind !== 'final' || l.channel === 'mic' || typeof l.seg_id !== 'string') continue;
    const raw = `${l.session_id ?? ''}|${label.get(l.seg_id) ?? l.who ?? ''}`;
    const known = name.get(person.get(raw) ?? '') ?? name.get(`pending:${raw}`);
    if (known) out.set(l.seg_id, known);
  }
  return out;
}
/** The name of each line of the other side in a call whose engine stopped before its end: from the voices it had saved by then
 *  (voices.json) and the voice each line was given. In the order the end of a call uses: the name the person or the call gave the
 *  voice, the name learned for the service's label, the voice's number. */
export function namesByVoice(dir: string, rows = transcriptRows(dir)): Map<string, string> {
  const out = learnedNames(dir, rows), voices = rd(path.join(dir, 'voices.json'))?.persons as { voice: number; joined?: number[]; given?: string | null; name?: string | null }[] | undefined;
  const byNumber = new Map((Array.isArray(voices) ? voices : []).flatMap((v) => [v.voice, ...(v.joined ?? [])].map((n) => [n, v] as const)));
  for (const l of rows) {
    if (l.kind !== 'voice' || typeof l.seg_id !== 'string') continue;
    const v = byNumber.get(Number(l.voice)), name = v?.given ?? out.get(l.seg_id) ?? v?.name;
    if (name) out.set(l.seg_id, name);
  }
  return out;
}
/** Who said a line, as the meeting window shows it: the name its row had when the call ended (voices.json), the name the call
 *  learned for that voice, else "Them", never a speech service's label. */
export function lineNames(dir: string, rows: Record<string, unknown>[]): (l: Record<string, unknown>) => string {
  const shown = (rd(path.join(dir, 'voices.json'))?.lines ?? {}) as Record<string, unknown>, learned = namesByVoice(dir, rows);
  return (l) => {
    const who = String(l.who ?? ''), id = String(l.seg_id ?? '');
    if (l.channel === 'mic') return who;
    const row = shown[id];
    return (typeof row === 'string' && row) || learned.get(id) || (!who || RAW_VOICE.test(who) ? 'Them' : who);
  };
}

/** The used lines of a call in order, each under the name it has: a line of a microphone that several people share is one entry per
 *  change of speaker (people/room.ts). */
export function spokenLines(dir: string, rows: Record<string, unknown>[]): { line: Record<string, unknown>; who: string; text: string }[] {
  const named = lineNames(dir, rows), room = readRoom(dir), parts = room?.on ? roomParts(rows) : null;
  return rows.filter((l) => l.kind === 'final' && l.used !== false && typeof l.text === 'string' && l.text.trim()).flatMap((line) => {
    const text = String(line.text).trim(), who = named(line);
    if (!room || !parts || line.channel !== 'mic') return [{ line, who, text }];
    return spokenLine(room, parts.get(String(line.seg_id ?? '')), text, who).map((part) => ({ line, ...part }));
  });
}

function said(dir: string): RawPassage[] {
  const out: RawPassage[] = []; let buf: { who: string; text: string }[] = [];
  const rows = transcriptRows(dir);
  const flush = () => {
    if (!buf.length) return;
    const who = [...new Set(buf.map((l) => l.who).filter(Boolean))];
    const text = who.length > 1 ? buf.map((l) => `${l.who}: ${l.text}`).join('\n') : buf.map((l) => l.text).join(' ');
    if (words(text) >= MIN_WORDS) out.push({ kind: 'said', who: who.join(', '), text, file: '', locator: '', vec: null });
    buf = [];
  };
  for (const { who, text } of spokenLines(dir, rows)) {
    const line = { who, text };
    if (buf.length && (buf.length >= WINDOW_LINES || words(buf.map((b) => b.text).join(' ')) + words(line.text) > WINDOW_WORDS)) flush();
    buf.push(line);
  }
  flush();
  return out;
}

function notes(dir: string): RawPassage[] {
  const aj = rd(path.join(dir, 'after.json')) as { summary?: unknown; decisions?: unknown[]; actions?: { who?: unknown; what?: unknown; when?: unknown }[]; open_loops?: { text?: unknown; owner_ref?: unknown }[] } | null;
  const p = (kind: PassageKind, text: string, who = ''): RawPassage => ({ kind, who, text, file: '', locator: '', vec: null });
  const out: RawPassage[] = [];
  for (const a of aj?.actions ?? []) if (a?.what) out.push(p('promise', `${a.what}${a.when ? ` (by ${a.when})` : ''}`, String(a.who ?? '')));
  for (const d of aj?.decisions ?? []) if (d) out.push(p('decision', String(d)));
  for (const o of aj?.open_loops ?? []) if (o?.text) out.push(p('open', String(o.text), String(o.owner_ref ?? '')));
  if (aj?.summary) out.push(p('summary', String(aj.summary)));
  // no notes yet (no key, or written later): the summaries made during the call stand in
  else for (const s of jl(path.join(dir, 'live', 'summaries.jsonl'))) if (typeof s.summary === 'string' && s.summary.trim()) out.push(p('summary', s.summary));
  return out;
}

function brief(dir: string): RawPassage[] {
  let body = ''; try { body = fs.readFileSync(path.join(dir, 'brief.md'), 'utf8').replace(/^---\n[\s\S]*?\n---\n?/, '').trim(); } catch { return []; }
  const out: RawPassage[] = []; let cur: string[] = [];
  for (const w of body.split(/\s+/).filter(Boolean)) { cur.push(w); if (cur.length >= BRIEF_WORDS) { out.push({ kind: 'brief', who: '', text: cur.join(' '), file: '', locator: '', vec: null }); cur = []; } }
  if (cur.length >= MIN_WORDS) out.push({ kind: 'brief', who: '', text: cur.join(' '), file: '', locator: '', vec: null });
  return out;
}

/** The meeting's files as its own index holds them (stores/materials.ts), with the vectors that index stored. */
function files(dir: string): RawPassage[] {
  const f = path.join(dir, 'index.sqlite'); if (!fs.existsSync(f)) return [];
  let db: Database.Database; try { db = new Database(f, { readonly: true, fileMustExist: true }); } catch { return []; }
  try {
    const rows = db.prepare('SELECT c.text, c.locator, d.path, v.vec FROM chunks c JOIN docs d ON d.id = c.doc_id LEFT JOIN vecs v ON v.chunk_id = c.id').all() as { text: string; locator: string; path: string; vec: Buffer | null }[];
    return rows.map((r) => ({ kind: 'file' as const, who: '', text: r.text, file: r.path, locator: r.locator ?? '',
      vec: r.vec ? new Float32Array(r.vec.buffer.slice(r.vec.byteOffset, r.vec.byteOffset + r.vec.byteLength)) : null }));
  } catch { return []; } finally { db.close(); }
}

/** Everything Ask can find in one meeting folder. */
export function readMeeting(dir: string): MeetingRead {
  const call = rd(path.join(dir, 'call.json')), setup = rd(path.join(dir, 'setup.json')), aj = rd(path.join(dir, 'after.json'));
  const date = localDay(String(call?.started_at ?? setup?.start ?? ''));
  const s = said(dir);
  const briefNames = (() => { try { return (fs.readFileSync(path.join(dir, 'brief.md'), 'utf8').match(/name:\s*([^,}\n]+)/g) ?? []).map((x) => x.replace(/name:\s*/, '').trim()); } catch { return []; } })();
  const people = [...new Set([...(setup?.people ?? []).map((p: { name?: unknown }) => String(p?.name ?? '')), ...briefNames,
    ...s.flatMap((p) => p.who.split(', ')), ...((aj?.actions ?? []) as { who?: unknown }[]).map((a) => String(a?.who ?? ''))].map((x) => x.trim()).filter(Boolean))];
  return { date, title: meetingTitle(dir), people, passages: [...notes(dir), ...s, ...brief(dir), ...files(dir)] };
}

/** One meeting whole, as a reader reads it (Isaac reads matching meetings whole): its title and date, the notes, what
 *  was said word for word with who said it, the brief and every file whole. */
export function meetingText(dir: string): string {
  const m = readMeeting(dir), aj = rd(path.join(dir, 'after.json')) as { summary?: unknown; decisions?: unknown[]; actions?: { who?: unknown; what?: unknown; when?: unknown }[]; open_loops?: { text?: unknown }[] } | null;
  const out: string[] = [`MEETING ${JSON.stringify(m.title)} on ${m.date || 'an unknown date'}${m.people.length ? `, people: ${m.people.join(', ')}` : ''}`];
  if (aj?.summary) out.push(`NOTES: ${String(aj.summary)}`);
  for (const d of aj?.decisions ?? []) if (d) out.push(`DECISION: ${String(d)}`);
  for (const a of aj?.actions ?? []) if (a?.what) out.push(`PROMISE: ${String(a.who ?? '')}: ${String(a.what)}${a.when ? ` (by ${String(a.when)})` : ''}`);
  for (const o of aj?.open_loops ?? []) if (o?.text) out.push(`OPEN: ${String(o.text)}`);
  const said = spokenLines(dir, transcriptRows(dir));
  if (said.length) out.push('WHAT WAS SAID (word for word):', ...said.map(({ line, who, text }) => `${typeof line.t_ms === 'number' ? localTime(line.t_ms) + ' ' : ''}${who || 'Speaker'}: ${text}`));
  const b = brief(dir).map((x) => x.text).join(' '); if (b) out.push(`BRIEF: ${b}`);
  const f = path.join(dir, 'index.sqlite');
  if (fs.existsSync(f)) {
    let db: Database.Database | null = null;
    try { db = new Database(f, { readonly: true, fileMustExist: true }); for (const x of fullTextsOf(db)) out.push(`FILE ${JSON.stringify(x.doc)} (whole):\n${x.text}`); }
    catch { /* an unreadable index: the meeting is read without its files */ } finally { try { db?.close(); } catch { /* closed */ } }
  }
  return out.join('\n');
}
