// The prep CLI: the meeting-prep skill writes a pending meeting only through these commands.
//   copilot prep init --title T --start ISO [--app zoom] [--window 30]      → {slug, dir}
//   copilot prep put brief|contract|cards|facts|glossary|sources --slug S   (content on stdin)
//   copilot prep put stories|requirements|plan --slug S                     (the person's own notes for the meeting)
//   copilot index build --slug S                                            → {state, docs, chunks, skipped, ms}
//   copilot person note (--email E | --name N [--org O]) --text T           → {person_id, created}
//   copilot person resolve --name N [--org O]                               → {candidates}
//   copilot preflight --slug S                                              → preflight.json {items, ok}
//   copilot prep answers --slug S                                           → {written, accepted, refused, spend_usd}
// Each command prints one JSON object and exits 0 when it did what was asked, 1 when it refused something (the refusals
// are listed with the item and the reason, so the agent can fix them), 2 on wrong usage.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { AfterQueue } from '../after/after.ts';
import { extract, MaterialsIndex, pdfHelper } from '../stores/materials.ts';
import { E5Embedder } from '../models/embedder.ts';
import { PeopleStore, fold, nameOrgKey } from '../people/store.ts';
import { LineClient } from '../ipc/client.ts';
import { uuidv7 } from '../clock/host.ts';
import { voiceOutCmd } from '../voice/cli.ts';
import { call, type Req } from '../models/anthropic.ts';
import { SpendLedger } from '../models/spend.ts';
import { readQuestion } from '../recall/question.ts';
import { localDay, localTime } from '../text/local-day.ts';
import { personLocales } from '../text/locale.ts';
import { understand, findMaterials, type Details } from './understand.ts';
import { isQuestion } from '../after/ask.ts';
import { readerFor } from '../answer/readers.ts';
import { answerOverContext, answerOverMeetings } from '../answer/seam.ts';
import { askLibrary, Library, passageChars } from '../recall/library.ts';
import { meetingText } from '../recall/passages.ts';
import { briefFor, owedToOwner } from '../after/recall.ts';
import { exportSetup, importSetup } from '../setup/transfer.ts';
import { capabilities, offText, summaryLines, type Present } from '../keys/capabilities.ts';

const MC = process.env.MC_HOME ?? path.join(os.homedir(), 'Library/Application Support/MeetingCopilot');
// the price table: next to the engine bundle (app) or at the repository root (source)
const PRICES = [path.resolve(import.meta.dirname, '..'), path.resolve(import.meta.dirname, '../..'), path.resolve(import.meta.dirname, '../../..')].map((d) => path.join(d, 'config/prices.json')).find((f) => fs.existsSync(f)) ?? '';
// ElevenLabs realtime keyterms: ≤ 100 terms / 1,000 characters; the others take the same list.
const KEYTERM_MAX = 100, KEYTERM_CHARS = 1000;

type Err = { item: string; reason: string };
const expand = (p: string) => p.replace(/^~(?=\/|$)/, os.homedir());
function meetingsDir(): string {
  let cfg: { paths?: { meetings?: string } } = {};
  try { cfg = JSON.parse(fs.readFileSync(path.join(MC, 'config.json'), 'utf8')); } catch { /* defaults */ }
  return expand(cfg.paths?.meetings ?? '~/meetings');
}
// A slug is one plain folder name under pending/; "..", ".", "", separators and symlinks out are refused
function pendingDir(slug: string): string {
  if (!/^[\p{L}\p{N}][\p{L}\p{N}._-]{0,79}$/u.test(slug) || slug.includes('..')) throw new Error(`bad --slug "${slug}": use letters, digits, dot, dash or underscore`);
  const base = path.join(meetingsDir(), 'pending'); const d = path.join(base, slug);
  if (fs.existsSync(d) && !fs.realpathSync(d).startsWith(fs.realpathSync(base) + path.sep)) throw new Error(`--slug "${slug}" points outside the pending folder`);
  return d;
}
function atomicWrite(file: string, text: string): void { fs.writeFileSync(file + '.tmp', text); fs.renameSync(file + '.tmp', file); }
const words = (s: string) => s.split(/\s+/).filter(Boolean).length;
export function frontMatter(text: string): Record<string, string> {
  const m = text.match(/^---\n([\s\S]*?)\n---/); if (!m) return {};
  return Object.fromEntries(m[1].split('\n').filter((l) => /^\w+:/.test(l)).map((l) => [l.slice(0, l.indexOf(':')).trim(), l.slice(l.indexOf(':') + 1).trim().replace(/^["']|["']$/g, '')]));
}
const slugify = (t: string) => t.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'meeting';

// folders too broad to be a meeting's source (the disk, a whole home, system folders)
const BROAD = () => ['/', os.homedir(), '/Users', '/System', '/Library', '/Volumes', '/private', '/usr', '/etc', '/Applications'].map((x) => path.resolve(x));

// ---- the commands ----
function init(a: (k: string) => string | undefined): [object, number] {
  const title = a('--title'), start = a('--start'), win = a('--window');
  if (!title || !start || Number.isNaN(Date.parse(start))) return [{ error: 'usage: prep init --title T --start ISO [--app A] [--window MIN]' }, 2];
  if (win !== undefined && !/^[1-9]\d{0,5}$/.test(win)) return [{ error: `--window must be a whole number of minutes (1 or more), not "${win}"` }, 2];
  const base = `${new Date(start).toISOString().slice(0, 10)}-${slugify(title)}`;
  fs.mkdirSync(path.join(meetingsDir(), 'pending'), { recursive: true });
  let slug = base; for (let n = 2; fs.existsSync(pendingDir(slug)); n++) slug = `${base}-${n}`;   // never overwrite another meeting
  fs.mkdirSync(pendingDir(slug));
  atomicWrite(path.join(pendingDir(slug), 'prep.json'), JSON.stringify({ title, expected_start: new Date(start).toISOString(), call_app: a('--app') ?? null, window_min: Number(win ?? 30), created_at: new Date().toISOString() }));
  return [{ slug, dir: pendingDir(slug) }, 0];
}


function put(kind: string, slug: string, input: string): [object, number] {
  const dir = pendingDir(slug); if (!fs.existsSync(dir)) return [{ error: `no pending meeting "${slug}"` }, 2];
  const errs: Err[] = [];
  const prep = (() => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'prep.json'), 'utf8')); } catch { return {}; } })();
  switch (kind) {
    case 'brief': {
      let text = input.replace(/\r\n/g, '\n');
      if (!/^---\n[\s\S]*?\n---/.test(text)) return [{ refused: [{ item: 'brief', reason: 'front-matter (--- … ---) is missing' }] }, 1];
      const fm = frontMatter(text);
      // the goal is optional (a meeting must never be blocked by an empty field): without one, answers start from
      // the title and the talk itself; the pre-call check shows it as a note, not a failure
      const start = fm.expected_start ?? prep.expected_start;
      if (!start || Number.isNaN(Date.parse(start))) errs.push({ item: 'brief', reason: 'expected_start is missing or not a date' });
      if (errs.length) return [{ refused: errs }, 1];
      // fields the engine's brief matching reads, filled from `prep init` when the agent left them out; the meeting's type
      // (general when not said) and, for a question-dense type, full answers and the minutes the plan is sized to
      const add = [['slug', slug], ['expected_start', start], ['window_min', String(prep.window_min ?? 30)], ...(prep.call_app ? [['call_app', prep.call_app]] : [])];
      text = text.replace(/^---\n/, `---\n${add.map(([k, v]) => `${k}: ${v}`).join('\n')}${add.length ? '\n' : ''}`);
      atomicWrite(path.join(dir, 'brief.md'), text);
      return [{ written: 'brief.md', added: Object.fromEntries(add) }, 0];
    }
    case 'glossary': {
      const terms = [...new Set(input.split('\n').map((t) => t.trim()).filter(Boolean))];
      const kept: string[] = []; let chars = 0;
      // a term that does not fit is skipped, not a stop: one oversize term never empties the glossary
      const cut: string[] = [];
      for (const t of terms) { if (kept.length >= KEYTERM_MAX || chars + t.length > KEYTERM_CHARS) { cut.push(t); continue; } kept.push(t); chars += t.length; }
      atomicWrite(path.join(dir, 'glossary.txt'), kept.join('\n') + '\n');
      atomicWrite(path.join(dir, 'glossary.cut.json'), JSON.stringify({ limit: `${KEYTERM_MAX} terms / ${KEYTERM_CHARS} characters (ElevenLabs realtime)`, cut }, null, 1));
      return [{ written: 'glossary.txt', terms: kept.length, cut: cut.length }, 0];
    }
    case 'sources': {
      let s: { paths?: { path: string; recursive?: boolean; include_globs?: string[] }[]; artifacts?: string[]; web_allowed?: boolean };
      try { s = JSON.parse(input); } catch (e) { return [{ refused: [{ item: 'sources', reason: `not JSON: ${(e as Error).message}` }] }, 1]; }
      for (const p of s.paths ?? []) if (!fs.existsSync(expand(p.path))) errs.push({ item: `source ${p.path}`, reason: 'does not exist' });
      // owner "them" marks the other side's documents (evidence for the claim check, never facts about the person)
      for (const p of (s.paths ?? []) as { path: string; owner?: unknown }[]) if (p.owner !== undefined && p.owner !== 'them' && p.owner !== 'owner') errs.push({ item: `source ${p.path}`, reason: 'owner must be "them" or "owner"' });
      if (errs.length) return [{ refused: errs }, 1];
      // JSON is valid YAML: the file keeps the name sources.yaml
      atomicWrite(path.join(dir, 'sources.yaml'), JSON.stringify({ paths: s.paths ?? [], artifacts: s.artifacts ?? [], web_allowed: !!s.web_allowed }, null, 1));
      return [{ written: 'sources.yaml', paths: (s.paths ?? []).length }, 0];
    }
    default: return [{ error: `unknown kind "${kind}"` }, 2];
  }
}

const MAX_FILES = 2000, MAX_DEPTH = 8, MAX_LISTED_SKIPS = 200;
type Skip = { file: string; reason: string };
/** Files under one source path. A folder it cannot read, a folder past the depth cap and files past the file cap are returned in `skipped`, never dropped silently. */
function listFiles(p: { path: string; recursive?: boolean; include_globs?: string[] }, out: string[] = [], skipped: Skip[] = []): { files: string[]; skipped: Skip[] } {
  const root = expand(p.path); if (!fs.existsSync(root)) return { files: out, skipped };
  const why = (e: unknown) => String((e as Error).message ?? e).split('\n')[0].slice(0, 120);
  let st: fs.Stats; try { st = fs.statSync(root); } catch (e) { skipped.push({ file: root, reason: why(e) }); return { files: out, skipped }; }
  if (st.isFile()) { if (out.length < MAX_FILES) out.push(root); else skipped.push({ file: root, reason: `over the ${MAX_FILES}-file limit` }); return { files: out, skipped }; }
  const globs = (p.include_globs ?? []).map((g) => new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i'));
  // a source folder is a project folder, not the disk or a whole home: those are refused, and a walk stops at 50,000 entries
  if (BROAD().includes(path.resolve(root))) { skipped.push({ file: root, reason: 'too broad a source: pick the project folder' }); return { files: out, skipped }; }
  let over = 0, seen = 0;
  const walk = (d: string, depth: number) => {
    if (seen > 50_000) return;
    let ents: fs.Dirent[]; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { skipped.push({ file: d, reason: why(e) }); return; }
    for (const e of ents) {
      if (++seen > 50_000) { skipped.push({ file: d, reason: 'stopped after 50,000 entries: pick a smaller folder' }); return; }
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const f = path.join(d, e.name);
      if (e.isSymbolicLink()) { skipped.push({ file: f, reason: 'a link: not followed (point the source at the real folder or file)' }); continue; }
      if (e.isDirectory()) {
        if (p.recursive === false) continue;
        if (depth < MAX_DEPTH) walk(f, depth + 1); else skipped.push({ file: f, reason: `folder deeper than ${MAX_DEPTH} levels: not read` });
      } else if (e.isFile() && (!globs.length || globs.some((g) => g.test(e.name)))) {
        if (out.length < MAX_FILES) out.push(f); else { over++; if (over <= MAX_LISTED_SKIPS) skipped.push({ file: f, reason: `over the ${MAX_FILES}-file limit` }); }
      }
    }
  };
  walk(root, 0);
  if (over > MAX_LISTED_SKIPS) skipped.push({ file: root, reason: `${over - MAX_LISTED_SKIPS} more files over the ${MAX_FILES}-file limit (not listed one by one)` });
  return { files: out, skipped };
}

async function indexBuild(slug: string): Promise<[object, number]> {
  const dir = pendingDir(slug); if (!fs.existsSync(dir)) return [{ error: `no pending meeting "${slug}"` }, 2];
  let src: { paths?: { path: string; recursive?: boolean; include_globs?: string[] }[] } = {};
  try { src = JSON.parse(fs.readFileSync(path.join(dir, 'sources.yaml'), 'utf8')); } catch { return [{ refused: [{ item: 'sources', reason: 'sources.yaml missing: run prep put sources first' }] }, 1]; }
  const t0 = Date.now();
  const walked: string[] = []; const walkSkipped: Skip[] = [];
  const paths = [...(src.paths ?? [])];
  for (const sp of paths) { const r = listFiles(sp, [], walkSkipped); walked.push(...r.files); }
  const files = [...new Set(walked)].slice(0, MAX_FILES);
  const emb = new E5Embedder(); let embedErr: string | null = null;
  try { await emb.load(); } catch (e) { embedErr = String((e as Error).message); }
  fs.rmSync(path.join(dir, 'index.complete'), { force: true });
  const idx = new MaterialsIndex(path.join(dir, 'index.sqlite'), os.homedir(), emb.ready ? emb : undefined);
  const { skipped: buildSkipped } = await idx.build(files);
  const pruned = idx.prune(files);   // the index holds exactly this meeting's current files (removed sources must not linger)
  const skipped = [...walkSkipped, ...buildSkipped];
  const state = embedErr ? 'keywords_only' : 'complete';
  atomicWrite(path.join(dir, 'index.complete'), JSON.stringify({ at: new Date().toISOString(), state, files: files.length, skipped: skipped.length }));
  idx.db.close();
  return [{ state, files: files.length, pruned, docs: idx.counters.docs, chunks: idx.counters.chunks, embedded: idx.counters.embedded, unchanged: idx.counters.skipped_unchanged,
    skipped: skipped.map((s) => ({ file: s.file.replace(os.homedir(), '~'), reason: s.reason })), embedder_error: embedErr, ms: Date.now() - t0 }, 0];
}

/** Ask on Home searches this long at most before it answers from what it found. */
const HOME_SEARCH_MS = 8000;
/** The written answer waits 20 s, plus one second for every 20,000 characters it reads (a full window is read in about two minutes). */
const answerMs = (ps: { text: string }[]) => Math.min(120_000, 20_000 + Math.round(ps.reduce((n, p) => n + p.text.length, 0) / 20));
/** Ask without a call: everything the app holds, searched on this Mac (recall/library.ts: the index the engine keeps, read only
 *  here, and the meetings it has not reached yet by their words), the answer through the one seam (answer/seam.ts). */
async function askAll(q: string, nowLocal: string): Promise<object> {
  const emb = new E5Embedder(); try { await emb.load(); } catch { /* no embedder: words only */ }
  const cfg = (() => { try { return JSON.parse(fs.readFileSync(path.join(MC, 'config.json'), 'utf8')); } catch { return {}; } })();
  let known: string[] = []; try { known = people().everyone().map((p) => p.name); } catch { /* none yet */ }
  const lib = Library.read(path.join(MC, 'library.sqlite'), meetingsDir());
  const key = anthropicKey(), pokee = keyRead('pokee');
  const ledger = PRICES ? new SpendLedger(path.join(meetingsDir(), 'spend.sqlite'), PRICES) : null;
  // the reader the keys name (answer/readers.ts): Isaac reads the matching meetings whole, Claude the found passages
  const reader = readerFor({ anthropic: key, pokee }) ?? 'mac';
  try {
    const queryVec = emb.ready ? (await emb.embed([q], 'query'))[0] ?? null : null;
    // the question's days, person and sort of thing, in any language: read by the cheapest model when Claude is the reader, else from
    // the system's month and day names of the person's languages
    const locales = personLocales(Array.isArray(cfg.speech?.languages) ? cfg.speech.languages : []);
    const reading = reader === 'sonnet' ? await readQuestion(key, q, nowLocal, known, { ledger, languages: locales }) : null;
    return await askLibrary(lib, { q, nowLocal, owner: (cfg.owner?.names ?? []) as string[], known, queryVec, chars: passageChars(reader, 'home'), deadlineMs: HOME_SEARCH_MS, hasKey: !!(key || pokee), reading, locales,
      answer: async (question, passages) => {
        if (reader === 'isaac') {
          // the meetings in the order their best passage ranks; M ids map back to that passage for the window's sources
          const order = [...new Map(passages.map((p) => [p.dir, p])).values()];
          const whole = order.map((p, i) => ({ id: `M${i + 1}`, dir: p.dir, text: meetingText(p.dir) }));
          const a = await answerOverMeetings(question, whole, { key: pokee, ledger, callId: 'library' });
          if ('failed' in a) return a;
          const byId = new Map(order.map((p, i) => [`M${i + 1}`, p.id]));
          return { answer: a.answer, sources: a.sources.map((s) => byId.get(s)).filter((x): x is string => !!x), note: a.notRead ? `${a.notRead} more matching meeting${a.notRead > 1 ? 's were' : ' was'} not read.` : '' };
        }
        let n = 0; const budget = passageChars('sonnet', 'home');
        const within = passages.filter((p) => (n += p.text.length) <= budget);
        return answerOverContext(question, within.length ? within : passages.slice(0, 1), { key, ledger, callId: 'library', totalMs: answerMs(within) });
      } });
  } finally { lib.close(); }
}
function people(): PeopleStore { return new PeopleStore(path.join(meetingsDir(), 'people.sqlite'), path.join(meetingsDir(), 'people')); }
function personNote(a: (k: string) => string | undefined): [object, number] {
  const text = a('--text'), email = a('--email'), name = a('--name'), org = a('--org') ?? '';
  if (!text || (!email && !name)) return [{ error: 'usage: person note (--email E | --name N [--org O]) --text T' }, 2];
  const ps = people();
  let id = (email && ps.findByIdentity(email)) || (name && ps.findByNameOrg(name, org)) || null; const created = !id;
  if (!id) { id = uuidv7(); ps.upsertPerson(id, name ?? email!, org); }
  if (email) ps.addIdentity(id, 'email', email, true); if (name) ps.addIdentity(id, 'name_org', nameOrgKey(name, org), true);
  ps.addNote(id, text, 'dictation'); ps.writeView(id);
  return [{ person_id: id, created }, 0];
}
function personResolve(a: (k: string) => string | undefined): [object, number] {
  const name = a('--name'); if (!name) return [{ error: 'usage: person resolve --name N [--org O]' }, 2];
  const org = a('--org');
  const rows = people().resolve(name, org);
  return [{ candidates: rows }, 0];
}

async function sockCmd(name: string, cmd: string, args: object = {}): Promise<Record<string, unknown> | null> {
  const sock = path.join(MC, 'run', `${name}.sock`); if (!fs.existsSync(sock)) return null;
  const c = new LineClient(sock, 'cli', 'cli'); c.start();
  try { for (let i = 0; i < 15 && !c.connected; i++) await new Promise((r) => setTimeout(r, 100)); if (!c.connected) return null; return await c.cmd(cmd, args, 2000) as Record<string, unknown>; }
  catch { return null; } finally { c.stop(); }
}
const anthropicKey = (): string => keyRead('anthropic');
function keyRead(name: string): string {
  const args = ['find-generic-password', '-s', 'meeting-copilot', '-a', name, '-w']; if (process.env.MC_KEYCHAIN) args.push(process.env.MC_KEYCHAIN);
  try { return execFileSync('security', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim(); } catch { return ''; }
}
/** `copilot capabilities`: what works with the keys this Mac has (keys/capabilities.ts), for Home and the menu bar. */
function capabilitiesNow(): [object, number] {
  const have: Present = { anthropic: !!anthropicKey(), elevenlabs: !!keyRead('elevenlabs'), deepgram: !!keyRead('deepgram'), soniox: !!keyRead('soniox'), pokee: !!keyRead('pokee') };
  const caps = capabilities(have);
  return [{ items: caps.map(({ feature, on, text }) => ({ feature, on, text })), lines: summaryLines(caps) }, 0];
}

// ---- ready answers written by the window's Prepare: the skill's answers step as one command ----
function keyPresent(name: string): boolean {
  const args = ['find-generic-password', '-s', 'meeting-copilot', '-a', name]; if (process.env.MC_KEYCHAIN) args.push(process.env.MC_KEYCHAIN);
  try { execFileSync('security', args, { stdio: 'ignore', timeout: 5000 }); return true; } catch { return false; }
}
async function preflight(slug: string): Promise<[object, number]> {
  const dir = pendingDir(slug); if (!fs.existsSync(dir)) return [{ error: `no pending meeting "${slug}"` }, 2];
  const items: { id: string; state: 'green' | 'amber' | 'red'; detail: string }[] = [];
  const add = (id: string, state: 'green' | 'amber' | 'red', detail: string) => items.push({ id, state, detail });
  const brief = fs.existsSync(path.join(dir, 'brief.md')) ? frontMatter(fs.readFileSync(path.join(dir, 'brief.md'), 'utf8')) : null;
  // red only for what stops a call or its help (a part not running, no setup at all); what the call can do without
  // (no goal, no files, a missing key) is amber, so a meeting is never shown as failed for an optional field
  add('brief', !brief?.expected_start ? 'red' : brief.goal ? 'green' : 'amber', !brief ? 'setup missing: press Prepare' : !brief.expected_start ? 'no start time' : brief.goal ? `goal set, starts ${brief.expected_start}` : 'no goal: answers start from the title and the talk');
  const ic = fs.existsSync(path.join(dir, 'index.complete')) ? JSON.parse(fs.readFileSync(path.join(dir, 'index.complete'), 'utf8')) : null;
  const hasSources = fs.existsSync(path.join(dir, 'sources.yaml'));
  add('documents', ic ? (ic.state === 'complete' ? 'green' : 'amber') : hasSources ? 'amber' : 'green',
    ic ? `${ic.files} files indexed (${ic.state})${ic.skipped ? `, ${ic.skipped} could not be read` : ''}` : hasSources ? 'not read yet: press Prepare' : 'no files added: answers come from the talk');
  // a missing key turns off what needs it; the call still runs (speech falls back to this Mac, answers need the Claude key)
  const keyMiss: Record<string, string> = { anthropic: 'missing: no answers or notes until it is added in Settings › Keys', elevenlabs: 'missing: speech is transcribed on this Mac', deepgram: 'missing: speech is transcribed on this Mac', soniox: 'missing: one fallback less for speech' };
  for (const k of ['anthropic', 'elevenlabs', 'deepgram', 'soniox']) add(`key_${k}`, keyPresent(k) ? 'green' : 'amber', keyPresent(k) ? 'stored' : keyMiss[k]!);
  // optional: without it Claude reads for Ask on Home, so its absence is not a problem
  add('key_pokee', 'green', keyPresent('pokee') ? 'stored' : 'not added (optional): Ask reads with Claude');
  const st = await sockCmd('capture', 'status');
  // recording off means this meeting will not be recorded: the one thing that stops it, said with its fix
  const capState = (st as { state?: string } | null)?.state;
  // with "record calls by themselves" off, the call itself asks "Record this call?": off is then the normal state, not a fault
  const asks = (() => { try { return JSON.parse(fs.readFileSync(path.join(MC, 'config.json'), 'utf8')).capture?.autostart === false; } catch { return false; } })();
  add('capture', !st || (capState === 'off' && !asks) ? 'red' : 'green', !st ? 'not running' : capState === 'off' ? (asks ? 'asks "Record this call?" when the call starts' : 'recording is off: this meeting will not be recorded') : 'ready to record');
  const perm = await sockCmd('capture', 'permissions_status') as { mic?: string; screen?: boolean; system_audio?: string } | null;
  // plain words, not raw macOS states; " denied" is what the window's own
  // 3-minute check looks for, so a denied microphone still opens the window in time
  const micWords: Record<string, string> = { authorized: 'allowed', denied: 'denied: allow it in System Settings › Privacy & Security › Microphone', restricted: 'blocked by this Mac\'s settings', not_determined: 'not asked yet: macOS asks at the first recorded call' };
  if (perm) add('permissions', perm.mic === 'authorized' ? 'green' : 'amber', `microphone ${micWords[perm.mic ?? ''] ?? perm.mic ?? 'unknown'}`);
  add('local_speech', fs.existsSync(path.join(MC, 'run/localspeech.sock')) ? 'green' : 'red', fs.existsSync(path.join(MC, 'run/localspeech.sock')) ? 'running' : 'not running');
  add('engine', fs.existsSync(path.join(MC, 'run/engine.sock')) ? 'green' : 'red', fs.existsSync(path.join(MC, 'run/engine.sock')) ? 'running' : 'not running');
  // PDFs: pdftotext where installed, else macOS's own reader through the app
  let poppler = true; try { execFileSync('pdftotext', ['-v'], { stdio: 'ignore' }); } catch { poppler = false; }
  const pdf = poppler || !!pdfHelper();
  add('pdf_reader', pdf ? 'green' : 'amber', poppler ? 'pdftotext present' : pdf ? "read by macOS's own PDF reader" : 'no PDF reader found: reinstall Mimeet');
  const res = { at: new Date().toISOString(), slug, ok: !items.some((i) => i.state === 'red'), items };
  atomicWrite(path.join(dir, 'preflight.json'), JSON.stringify(res, null, 1));
  return [res, 0];
}

/** `copilot after confirm --call <dir> [--map ref=person_id]…`: applies the after-call people proposals in one
 *  transaction — notes, preferences, open loops and the observed style point, participant link 'confirmed'. Before this
 *  they are only proposals in the call folder. A ref maps to --map's person, else to the person with that name, else to a
 *  new person. */
function afterConfirm(argv: string[], a: (k: string) => string | undefined): [object, number] {
  const dir = a('--call'); if (!dir) return [{ error: 'usage: after confirm --call <meeting dir> [--map ref=person_id]…' }, 2];
  const f = path.join(expand(dir), 'pending_write.json'); if (!fs.existsSync(f)) return [{ error: 'no pending proposals in that meeting' }, 2];
  const mapArgs = argv.flatMap((x, i) => argv[i - 1] === '--map' ? [x] : []);
  if (mapArgs.some((x) => !x.includes('=') || x.startsWith('=') || x.endsWith('='))) return [{ error: 'usage: --map ref=person_id (both parts)' }, 2];
  const maps = new Map(mapArgs.map((x) => [fold(x.slice(0, x.indexOf('='))), x.slice(x.indexOf('=') + 1)] as [string, string]));
  type P = { ref: string; vendor_labels: string[]; style_point: { pace: number; stance: number; confidence: string; n_turns: number; n_words: number } | null;
    prefs: { kind: 'priority' | 'stressor' | 'format'; text: string }[]; notes_proposed: string[]; open_loops: { owner_ref: string; awaiting_ref: string; kind: string; text: string }[] };
  const pw = JSON.parse(fs.readFileSync(f, 'utf8')) as { call_id: string; persons: P[] };
  if (!Array.isArray(pw.persons) || !pw.persons.length) return [{ error: 'nothing to confirm in that meeting (no people proposals)' }, 1];
  const ps = people();
  const unknown = [...maps.entries()].filter(([, id]) => !ps.personExists(id));
  if (unknown.length) return [{ refused: unknown.map(([ref, id]) => ({ item: `--map ${ref}=${id}`, reason: 'no person with that id: nothing was written; use an id from `person resolve` or leave the ref unmapped' })) }, 1];
  const kept: { ref: string; person_id: string; created: boolean; notes: number; prefs: number; loops: number; style: boolean }[] = [];
  // every row written is recorded, so the window's Undo takes back exactly one note (notes save by themselves)
  // (with its global id: the row number differs between the two Macs, the gid does not)
  const applied: { ref: string; person_id: string; kind: 'note' | 'pref' | 'loop'; text: string; table: 'note' | 'pref' | 'open_loop'; rowid: number; gid: string }[] = [];
  ps.tx(() => {
    for (const p of pw.persons ?? []) {
      const mapped = maps.get(fold(p.ref));
      const found = mapped ?? ps.findByName(p.ref);      // indexed lookup on the folded name: linear in the number of proposals
      const hit = found ? { id: found } : undefined;
      const id = hit?.id ?? uuidv7(); if (!hit) { ps.upsertPerson(id, p.ref); ps.addIdentity(id, 'name_org', nameOrgKey(p.ref, ''), true, pw.call_id); }
      for (const n of p.notes_proposed ?? []) applied.push({ ref: p.ref, person_id: id, kind: 'note', text: n, table: 'note', ...ps.addNote(id, n, 'after_call') });
      for (const x of (p.prefs ?? []).filter((y) => y.kind !== 'stressor')) applied.push({ ref: p.ref, person_id: id, kind: 'pref', text: `${x.kind}: ${x.text}`, table: 'pref', ...ps.addPref(id, x.kind, x.text, pw.call_id) });
      for (const l of p.open_loops ?? []) { const text = `${l.owner_ref} → ${l.awaiting_ref}: ${l.text}`; applied.push({ ref: p.ref, person_id: id, kind: 'loop', text, table: 'open_loop', ...ps.addLoop(id, pw.call_id, l.kind, text) }); }
      // no behaviour reading is kept across calls (Usage Policy: no profiles of individuals); the style adapts within a call only
      ps.setParticipant(pw.call_id, id, p.vendor_labels ?? [], 'confirmed');
      kept.push({ ref: p.ref, person_id: id, created: !hit, notes: (p.notes_proposed ?? []).length, prefs: (p.prefs ?? []).length, loops: (p.open_loops ?? []).length, style: false });
    }
  });
  for (const k of kept) ps.writeView(k.person_id);
  fs.writeFileSync(f.replace(/\.json$/, '.confirmed.json'), JSON.stringify({ ...pw, applied, undone: [] }, null, 1)); fs.rmSync(f);
  return [{ kept, applied: applied.length }, 0];
}

function ownerNames(): string[] { try { return (JSON.parse(fs.readFileSync(path.join(MC, 'config.json'), 'utf8')).owner?.names ?? []) as string[]; } catch { return []; } }
/** `copilot brief --slug S`: the briefing before a meeting (it comes to the person), from the person's own record: per person what
 *  the person owes them, what they owe the person, what is open and the person's kept notes; the questions the person's ready answers expect. No model call. */
function meetingBrief(a: (k: string) => string | undefined): [object, number] {
  const dir = pendingDir(String(a('--slug'))); if (!fs.existsSync(dir)) return [{ error: `no pending meeting "${a('--slug')}"` }, 2];
  const setup = (() => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'setup.json'), 'utf8')); } catch { return null; } })();
  const fm = fs.existsSync(path.join(dir, 'brief.md')) ? frontMatter(fs.readFileSync(path.join(dir, 'brief.md'), 'utf8')) : {};
  const names = (setup?.people ?? []).map((p: { name: string }) => String(p.name)).filter(Boolean) as string[];
  let ps: ReturnType<typeof people> | null = null; try { ps = people(); } catch { /* no people yet */ }
  const notesOf = (n: string) => { const id = ps?.findByName(n); return id ? (ps!.db.prepare('SELECT text FROM note WHERE person_id = ? ORDER BY rowid DESC LIMIT 5').all(id) as { text: string }[]).map((x) => x.text) : []; };
  const cards = fs.existsSync(path.join(dir, 'cards.jsonl')) ? fs.readFileSync(path.join(dir, 'cards.jsonl'), 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }) : [];
  return [{ title: setup?.title ?? fm.title ?? '', goal: setup?.goal ?? fm.goal ?? '', people: briefFor(meetingsDir(), names, ownerNames(), notesOf),
    questions: cards.slice(0, 4).map((c: { question?: string; lead?: string }) => ({ question: String(c.question ?? ''), lead: String(c.lead ?? '') })) }, 0];
}

/** `copilot after retry --call <dir>`: notes that failed (out of credit, a refused key, an outage) go back to the queue with new
 *  attempts; the engine writes them within a minute (its queue is drained every minute). Try Again on the meeting's page. */
function afterRetry(a: (k: string) => string | undefined): [object, number] {
  const dir = a('--call'); if (!dir) return [{ error: 'usage: after retry --call <meeting dir>' }, 2];
  const q = new AfterQueue({ mc: MC, key: () => '', log: () => {} });
  const back = q.requeueFailed(expand(dir));
  return back.length ? [{ ok: true, requeued: back }, 0] : [{ refused: [{ item: 'notes', reason: 'no failed notes for that meeting' }] }, 1];
}

/** `copilot after undo --call <dir> --n <k>`: takes back one saved people note (the k-th row `after confirm` recorded), by its
 *  own row id, and rewrites that person's card. Each row can be taken back once. */
function afterUndo(a: (k: string) => string | undefined): [object, number] {
  const dir = a('--call'), k = Number(a('--n')); if (!dir || !Number.isInteger(k) || k < 0) return [{ error: 'usage: after undo --call <meeting dir> --n <index>' }, 2];
  const f = path.join(expand(dir), 'pending_write.confirmed.json'); if (!fs.existsSync(f)) return [{ error: 'nothing saved in that meeting' }, 2];
  const c = JSON.parse(fs.readFileSync(f, 'utf8')) as { applied?: { person_id: string; table: string; rowid: number; gid?: string; text: string }[]; undone?: number[] };
  const it = c.applied?.[k]; if (!it) return [{ error: 'no saved note with that index' }, 2];
  if ((c.undone ?? []).includes(k)) return [{ refused: [{ item: `note ${k}`, reason: 'already taken back' }] }, 1];
  if (!['note', 'pref', 'open_loop'].includes(it.table)) return [{ error: 'unknown table in the saved record' }, 2];
  // by its global id, so the same row goes on both Macs; a note saved before global ids is found by its person and text
  // (its row number may have changed in a rebuild), the row with its old number first
  const ps = people(); const t = it.table as 'note' | 'pref' | 'open_loop';
  const textSql = t === 'pref' ? "kind || ': ' || text" : 'text';
  const gid = it.gid ?? (ps.db.prepare(`SELECT gid FROM ${t} WHERE person_id = ? AND ${textSql} = ? ORDER BY (rowid = ?) DESC LIMIT 1`).get(ps.resolveId(it.person_id), it.text, it.rowid) as { gid: string } | undefined)?.gid;
  if (gid) ps.deleteRow(t, gid); ps.writeView(it.person_id);
  c.undone = [...(c.undone ?? []), k]; fs.writeFileSync(f, JSON.stringify(c, null, 1));
  return [{ undone: k, text: it.text }, 0];
}

/** `prep understand --text T [--tz Zone] [--now ISO]`, the current details as JSON on stdin for a correction: the meeting's
 *  details from one sentence (understand.ts). The Mac reads what it can; Haiku only for the rest; the window then prepares. */
async function prepUnderstand(a: (k: string) => string | undefined, stdin: string): Promise<[object, number]> {
  const text = a('--text'); if (!text?.trim()) return [{ error: 'usage: prep understand --text "<sentence>" [--tz Zone] [--now ISO] [--current - (details JSON on stdin)]' }, 2];
  let current: Details | null = null; if (stdin.trim()) { try { current = JSON.parse(stdin) as Details; } catch { return [{ error: 'the current details on stdin are not JSON' }, 2]; } }
  const tz = a('--tz') ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const now = a('--now') ?? new Date().toISOString();
  let known: { name: string; org: string; role: string }[] = []; try { known = people().everyone(); } catch { /* no people yet */ }
  // dates and times in the person's languages: the speech languages set in config.json and the Mac's own (text/locale.ts)
  const cfg = (() => { try { return JSON.parse(fs.readFileSync(path.join(MC, 'config.json'), 'utf8')); } catch { return {}; } })();
  const locales = personLocales(Array.isArray(cfg.speech?.languages) ? cfg.speech.languages : []);
  const r = await understand(anthropicKey(), text, current, now, tz, call, known, a('--now-local'), locales);
  if (!r.ok) return [{ refused: [{ item: 'understand', reason: r.reason }] }, 1];
  const ledger = PRICES && r.usage ? new SpendLedger(path.join(meetingsDir(), 'spend.sqlite'), PRICES) : null;
  const spend = ledger && r.usage ? ledger.record('prep-understand', 'prep_understand', 'claude-haiku-5-5', 'claude-haiku-5-5', r.usage as never) : 0;
  for (const n of r.u.people_notes) { const p = r.u.details.people.find((x) => x.name === n.name); personNote((k) => (k === '--name' ? n.name : k === '--org' ? (p?.org ?? '') : k === '--text' ? n.text : undefined)); }
  // without the key the sentence is read on this Mac: the window says so in the capabilities' words
  const note = r.model_used ? '' : offText('prep_reading', { anthropic: !!anthropicKey(), elevenlabs: true, deepgram: true, soniox: true, pokee: true });
  return [{ ...r.u, model_used: r.model_used, spend_usd: spend, ...(note ? { note } : {}) }, 0];
}
// ---- the setup carried to another Mac (setup/transfer.ts): `setup export --out F`, `setup import --in F [--no-restart]` ----
/** The passphrase: the first line of stdin when it is not a terminal (the window sends it so), else a hidden prompt (asked
 *  twice for an export, since a typo would lock the file for good). Never echoed, never in arguments. */
async function passphrase(twice: boolean): Promise<string | null> {
  if (!process.stdin.isTTY) return (fs.readFileSync(0, 'utf8').split('\n')[0] ?? '').replace(/\r$/, '');
  const ask = (prompt: string) => new Promise<string>((res) => {
    process.stderr.write(prompt); const inp = process.stdin; inp.setRawMode(true); inp.resume(); inp.setEncoding('utf8'); let s = '';
    const on = (chunk: string) => { for (const c of chunk) {
      if (c === '\r' || c === '\n') { inp.setRawMode(false); inp.pause(); inp.off('data', on); process.stderr.write('\n'); res(s); return; }
      if (c === '\u0003') { inp.setRawMode(false); process.stderr.write('\n'); process.exit(130); }
      s = c === '\u007f' ? s.slice(0, -1) : s + c; } };
    inp.on('data', on);
  });
  const p = await ask('Passphrase: ');
  if (twice && (await ask('The same again: ')) !== p) return null;
  return p;
}
async function setupCmd(sub: string, a: (k: string) => string | undefined, argv: string[]): Promise<[object, number]> {
  if (sub === 'export') {
    const outFile = a('--out'); if (!outFile) return [{ error: 'usage: setup export --out <file.mcsetup>' }, 2];
    const p = await passphrase(true); if (p === null) return [{ error: 'the two passphrases do not match' }, 2];
    return exportSetup(MC, outFile, p);
  }
  if (sub === 'import') {
    const inFile = a('--in'); if (!inFile) return [{ error: 'usage: setup import --in <file.mcsetup> [--no-restart]' }, 2];
    const p = await passphrase(false); if (p === null) return [{ error: 'no passphrase' }, 2];
    const [res, code] = importSetup(MC, inFile, p);
    // the engine reads keys and names only at start: restart the installed one (a call in progress continues), never in tests
    const changed = ((res as { keys?: string[] }).keys?.length ?? 0) + ((res as { settings?: string[] }).settings?.length ?? 0) > 0;
    let restarted = false;
    if (changed && !argv.includes('--no-restart') && !process.env.MC_HOME && !process.env.MC_KEYCHAIN) {
      try { execFileSync('launchctl', ['kickstart', '-k', `gui/${process.getuid?.() ?? 501}/io.meetingcopilot.engine`], { stdio: 'ignore' }); restarted = true; } catch { /* not installed: nothing to restart */ }
    }
    return [{ ...res, restarted }, code];
  }
  return [{ error: 'usage: setup export --out F | setup import --in F' }, 2];
}
/** Every command runCli answers, with its sub-commands: the engine's router (main.ts) forwards exactly these, and its help
 *  lists them, so a command added here is reachable as `copilot <cmd>`. */
export const CLI_COMMANDS: Record<string, string> = {
  prep: 'init|find|understand|put', index: 'build', person: 'note|resolve', preflight: '', after: 'confirm|undo',
  ask: 'past|all', 'is-question': '', brief: '', owed: '', setup: 'export|import',
  'voice-out': 'languages|devices|tone|try|hear|clone', capabilities: '',
};
export const cliUsage = () => Object.entries(CLI_COMMANDS).map(([c, s]) => s ? `${c} ${s}` : c).join(', ');
export async function runCli(argv: string[]): Promise<number> {
  // a flag's value is the next word unless that word is itself a flag ("--title --start …" means an empty title)
  const a = (k: string) => { const i = argv.indexOf(k); const v = i >= 0 ? argv[i + 1] : undefined; return v !== undefined && /^--[a-z]/.test(v) ? undefined : v; };
  let r: [object, number];
  try {
    const [cmd, sub] = argv;
    if (cmd === 'prep' && sub === 'init') r = init(a);
    else if (cmd === 'ask' && sub === 'all') {   // `ask all --q "…" [--now-local …]`: Ask without a call
      const q = String(a('--q') ?? ''); r = q.trim() ? [await askAll(q, a('--now-local') ?? `${localDay(new Date().toISOString())}T${localTime(Date.now()).slice(0, 5)}`), 0] : [{ error: 'usage: ask all --q "<question>"' }, 2]; }
    else if (cmd === 'is-question') r = [{ question: isQuestion(String(a('--text') ?? '')) }, 0];
    else if (cmd === 'prep' && sub === 'find') r = [findMaterials(argv.filter((x, i) => argv[i - 1] === '--desc')), 0];   // files for descriptions, no model
    else if (cmd === 'prep' && sub === 'understand') r = await prepUnderstand(a, a('--current') === '-' ? fs.readFileSync(0, 'utf8') : '');   // a correction: the current details on stdin
    else if (cmd === 'prep' && sub === 'put') r = put(String(argv[2]), String(a('--slug')), fs.readFileSync(0, 'utf8'));
    else if (cmd === 'index' && sub === 'build') r = await indexBuild(String(a('--slug')));
    else if (cmd === 'person' && sub === 'note') r = personNote(a);
    else if (cmd === 'person' && sub === 'resolve') r = personResolve(a);
    else if (cmd === 'preflight') r = await preflight(String(a('--slug')));
    else if (cmd === 'capabilities') r = capabilitiesNow();
    else if (cmd === 'after' && sub === 'confirm') r = afterConfirm(argv, a);
    else if (cmd === 'after' && sub === 'undo') r = afterUndo(a);
    else if (cmd === 'after' && sub === 'retry') r = afterRetry(a);
    else if (cmd === 'brief') r = meetingBrief(a);
    else if (cmd === 'setup') r = await setupCmd(String(sub), a, argv);
    else if (cmd === 'owed') r = [{ owed: owedToOwner(meetingsDir(), ownerNames()) }, 0];
    else if (cmd === 'voice-out') r = await voiceOutCmd(String(sub ?? ''), a, argv, { mc: MC, key: keyRead, meetings: meetingsDir });
    else r = [{ error: `commands: ${cliUsage()}` }, 2];
  } catch (e) { console.error(String((e as Error).stack ?? e)); r = [{ error: String((e as Error).message ?? e).slice(0, 400) }, 1]; }
  await new Promise<void>((res) => process.stdout.write(JSON.stringify(r[0]) + '\n', () => res()));
  return r[1];
}
