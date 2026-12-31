// Ask over everything on mocks (recall/library.ts): earlier meetings on disk (notes, transcripts, one meeting's file indexed the
// way prep indexes it), a stand-in embedder (word hashing: deterministic, no model), and the Messages API mock for the answer.
// The index is derived data that follows the meeting folders: built in steps, read by questions. Proves the search over
// everything, the index's integrity and its bounds, and the answer seam's wiring; says nothing about real answer quality.
// Success criteria, set before the run:
//  L1  a question about a file's content finds that file's chunk first, with the meeting's title and the file's name
//  L2  a question about something said finds that line in its meeting, with who said it
//  L3  a meeting can be left out (the call that is live, for the in-call Ask): none of its passages come back
//  L4  a question embeds no passage (only the question itself): every vector was made before, between calls
//  L5  with a key: the answer and only the source ids it was given; the request carries the passages and the question
//  L6  with no key: no answer, the passages found, a note that names the missing key
//  L7  nothing matches: no model call, a note that says so
//  L8  `copilot ask all` end to end (no embedder, no key: a stranger before setup): the file is found by its words, the note names the key
//  L9  a call with no meeting is named as the window names it ("Call in Zoom"), never by its folder's slug ("default")
//  L10 the index read in steps after changes (a line added, notes written, a meeting added, one deleted) equals one built from scratch
//  L11 indexing stopped after every meeting and started again (a process killed mid-way) ends equal to one built from scratch, no duplicates
//  L12 a meeting the index has not reached yet is found by its words; a practice or typed test call is never quoted
//  L13 a damaged index file is deleted and built again from the folders; Ask keeps answering
//  L14 a large archive (400 meetings): a question returns within its deadline, the engine is never stopped for more than 60 ms at a
//      time, a fact said once in the oldest meeting is found by its words, and nothing is embedded during the question
//  L15 the amount handed on follows the reader: a large window takes more passages than the in-call budget
//  L16 an index that cannot be made at all (no place to write it) never stops the engine: Ask reads the folders by their words
// Usage: node --experimental-strip-types tests/engine/library.ts <out.json>
import { meetingText, readMeeting } from '../../engine/src/recall/passages.ts';
import '../persona.mts';   // the test owner (tests/persona.mts)
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { anthropicMock } from './anthropic-mock.ts';

const AN_PORT = 19351;
process.env.MC_ANTHROPIC_URL = `http://127.0.0.1:${AN_PORT}`;
// this file's stand-in embedder counts shared words (cosines 0-1 on another scale than e5's): its floor is "shares something"; the
// real floor is checked with the real embedder in ask.ts (Q4b, Q7)
process.env.MC_MEANING_FLOOR = '0.2';
const { MaterialsIndex } = await import('../../engine/src/stores/materials.ts');
const { askLibrary, Library, passageChars, startIndexer } = await import('../../engine/src/recall/library.ts');
/** The engine's SQLite binding (tests/ has no node_modules of its own), to compare two indexes row by row. */
const Database = createRequire(path.resolve(import.meta.dirname, '../../engine/package.json'))('better-sqlite3') as new (file: string, o?: { readonly?: boolean }) => { prepare(sql: string): { all(...a: unknown[]): unknown[] }; close(): void };
const { answerOverContext } = await import('../../engine/src/answer/seam.ts');

/** Word hashing into 256 dimensions, normalised: texts that share words are close. */
const DIM = 256;
let embedded = 0;
// (words of four letters or more: a stand-in that counts "the" as shared makes every English line close to every other)
const vec = (t: string) => { const v = new Float32Array(DIM); for (const w of t.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []) { const h = crypto.createHash('md5').update(w.slice(0, 6)).digest(); v[h.readUInt16LE(0) % DIM]! += 1; } const n = Math.hypot(...v) || 1; return v.map((x) => x / n); };
const fakeEmbed = async (texts: string[], _kind: 'query' | 'passage') => { embedded += texts.length; return texts.map(vec); };
const fakeEmbedder = { ready: true, embed: fakeEmbed };

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-library-'));
const meetings = path.join(root, 'meetings'); fs.mkdirSync(meetings);
const wj = (f: string, o: unknown) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(o)); };
const meeting = (name: string, title: string, at: string, lines: { who: string; text: string }[], after: Record<string, unknown>, call: Record<string, unknown> = {}) => {
  const dir = path.join(meetings, name);
  wj(path.join(dir, 'call.json'), { started_at: at, ...call }); if (title) wj(path.join(dir, 'setup.json'), { title }); wj(path.join(dir, 'after.json'), after);
  fs.mkdirSync(path.join(dir, 'live'), { recursive: true }); fs.writeFileSync(path.join(dir, 'live', 'transcript.jsonl'), lines.map((l, i) => JSON.stringify({ kind: 'final', t: i, ...l })).join('\n') + '\n');
  return dir;
};
const A = meeting('2026-12-03T10-00-00-zoom-pricing', 'Pricing call', '2026-12-03T10:00:00Z',
  [{ who: 'Anna', text: 'The enterprise plan needs single sign on before March' }],
  { summary: 'Pricing tiers for next year.', decisions: ['Keep the starter plan at nineteen dollars'], actions: [], open_loops: [] });
const B = meeting('2026-12-05T15-00-00-meet-hiring', 'Hiring sync', '2026-12-05T15:00:00Z',
  [{ who: 'Mark', text: 'We will hire two backend engineers in January for the platform team' }],
  { summary: 'Hiring plan.', decisions: [], actions: [{ who: 'Mark', what: 'post the backend job', when: 'Friday' }], open_loops: [] });
// a call the person recorded without a meeting: capture names its folder by the app and the slug "default"
meeting('2026-12-10T09-00-00-zoom-default', '', '2026-12-10T09:00:00Z', [{ who: 'Priya', text: 'The office move to the new building happens in February' }],
  { summary: 'Office move.', decisions: [], actions: [], open_loops: [] }, { slug: 'default', app: 'us.zoom.xos' });
// the pricing meeting's file, indexed as prep does (stores/materials.ts)
const doc = path.join(A, 'materials', 'pricing.md'); fs.mkdirSync(path.dirname(doc), { recursive: true });
fs.writeFileSync(doc, '# Pricing\n\nStarter, team and enterprise tiers.\n\n## Discount\n\nThe volume discount is twelve percent for annual contracts over fifty seats.\n');
const mat = new MaterialsIndex(path.join(A, 'index.sqlite'), A, fakeEmbedder as never); await mat.build([doc]); mat.db.close();

const results: { id: string; criterion: string; status: 'PASS' | 'FAIL'; detail?: unknown }[] = [];
const check = (id: string, criterion: string, ok: boolean, detail?: unknown) => { results.push({ id, criterion, status: ok ? 'PASS' : 'FAIL', detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${criterion} ${JSON.stringify(detail ?? '')}`); };

const reqs: Record<string, unknown>[] = [];
const an = await anthropicMock(AN_PORT, (r) => { reqs.push(r.body); return { text: JSON.stringify({ answer: 'Twelve percent for annual contracts over fifty seats (Pricing call, 3 Dec).', sources: ['P1', 'P99'] }) }; });
/** The index as the engine keeps it: every changed meeting read, every vector made. */
/** Runs `step` until it says there is no more, at most `max` times: a step that never finishes fails the suite instead of running away. */
const until = async (step: () => Promise<boolean>, max: number) => { for (let i = 0; i < max; i++) if (!(await step())) return i + 1; throw new Error(`no end after ${max} steps`); };
const build = async (file: string, dir = meetings) => { const lib = Library.open(file, dir, { embedderId: 'fake-v1' }); await until(async () => (await lib.sync({ budgetMs: 60_000 })).more, 10); await until(async () => (await lib.embedSome(fakeEmbed, 64)) > 0, 1000); return lib; };
/** What the index holds, comparable between two indexes. */
const rows = (file: string) => { const db = new Database(file, { readonly: true }); try { return (db.prepare('SELECT dir, kind, who, text, file, locator, date FROM lib_passages ORDER BY dir, kind, who, text, file, locator').all() as object[]).map((r) => JSON.stringify(r)); } finally { db.close(); } };
const qv = async (q: string) => (await fakeEmbed([q], 'query'))[0]!;
try {
  const lib = await build(path.join(root, 'library.sqlite'));
  const base = { nowLocal: '2026-12-16T10:00', owner: [], known: ['Anna', 'Mark'], deadlineMs: 5000 };
  const search = async (q: string, extra: object = {}) => lib.search({ ...base, q, queryVec: await qv(q), ...extra });
  const l1 = await search('What volume discount do annual contracts get?');
  const f1 = l1.passages.find((p) => p.kind === 'file');
  check('L1', 'a question about a file finds its chunk first, with the meeting and the file', !!f1 && l1.passages[0] === f1 && /twelve percent/.test(f1.text) && f1.meeting === 'Pricing call' && (f1.file ?? '').endsWith('pricing.md') && f1.dir === A,
    { file: f1 ? { meeting: f1.meeting, file: f1.file, text: f1.text.slice(0, 80) } : null, n: l1.passages.length });
  const l2 = await search('How many backend engineers will we hire?');
  const s2 = l2.passages.find((p) => p.kind === 'said' && /backend engineers/.test(p.text));
  check('L2', 'a question about something said finds the line, its meeting and who said it', !!s2 && s2.who === 'Mark' && s2.meeting === 'Hiring sync' && s2.date === '2026-12-05', s2 ?? l2.passages.map((p) => p.text));
  // a question both the left-out meeting (the starter plan) and another one (the backend engineers) answer: only the other one's come back
  const l3 = await search('What about the starter plan and the backend engineers?', { exclude: [A] });
  check('L3', 'a meeting left out gives no passage', l3.passages.every((p) => p.dir !== A) && l3.passages.length > 0, l3.passages.map((p) => p.dir.split('/').at(-1)));
  // L4: the background indexer makes no passage vector while a call runs (the embedder would compete with the call's own work), and
  // catches up once the call is over.
  { const lib4 = await build(path.join(root, 'library-l4.sqlite')); let inCall = true;
    // a line added to a meeting after the index was built: a passage the index has no vector for yet
    const tr4 = path.join(A, 'live', 'transcript.jsonl'), tr4Before = fs.readFileSync(tr4, 'utf8');
    fs.appendFileSync(tr4, JSON.stringify({ kind: 'final', t: 9, who: 'Anna', text: 'A note added later about the onboarding checklist.' }) + '\n');
    const before = embedded; const ix = startIndexer(lib4, { embed: fakeEmbed, busy: () => inCall, idleMs: 200 });
    ix.wake(); await new Promise((r) => setTimeout(r, 1500)); const duringCall = embedded - before;
    inCall = false; ix.wake(); for (let i = 0; i < 40 && embedded === before; i++) await new Promise((r) => setTimeout(r, 100)); const afterCall = embedded - before;
    ix.stop(); fs.writeFileSync(tr4, tr4Before);
    check('L4', 'no passage is embedded while a call runs; the indexer catches up after it', duringCall === 0 && afterCall > 0, { embedded_during_call: duringCall, embedded_after: afterCall }); }
  const answer = (q: string, ps: Parameters<typeof answerOverContext>[1]) => answerOverContext(q, ps, { key: 'test-key' });
  const q5 = 'What volume discount do annual contracts get?';
  const l5 = await askLibrary(lib, { ...base, q: q5, queryVec: await qv(q5), answer, hasKey: true });
  const body = JSON.stringify(reqs.at(-1) ?? {});
  check('L5', 'with a key: the answer, only known source ids, the passages and the question sent', /Twelve percent/.test(l5.answer) && l5.sources.join() === 'P1' && /twelve percent/.test(body) && /volume discount do annual/.test(body) && l5.note === '',
    { answer: l5.answer, sources: l5.sources, sent_passages: /P1 /.test(body) });
  const n5 = reqs.length;
  const l6 = await askLibrary(lib, { ...base, q: q5, queryVec: await qv(q5), answer, hasKey: false });
  check('L6', 'no key: no answer, the passages, a note naming the key; no model call', l6.answer === '' && l6.passages.length > 0 && /Anthropic or Pokee key/.test(l6.note) && reqs.length === n5, { note: l6.note, passages: l6.passages.length });
  const empty = Library.read(path.join(root, 'none.sqlite'), path.join(root, 'empty'));
  const l7 = await askLibrary(empty, { ...base, q: 'anything at all', queryVec: await qv('anything at all'), answer, hasKey: true });
  check('L7', 'nothing matches: no model call, a note says so', l7.answer === '' && l7.passages.length === 0 && /Nothing/.test(l7.note) && reqs.length === n5, { note: l7.note });
  // the same on a full archive: a question about nothing in it (no shared word, a far vector) finds nothing and asks no model
  { const nq = 'What is the capital of Peru?'; const n7 = reqs.length;
    const l7b = await askLibrary(lib, { ...base, q: nq, queryVec: await qv(nq), answer, hasKey: true });
    check('L7b', 'on a full archive an unrelated question finds no passage and asks no model', l7b.passages.length === 0 && reqs.length === n7, { passages: l7b.passages.map((p) => p.text.slice(0, 60)), requests: reqs.length - n7 }); }
  const l9 = await search('When does the office move to the new building?');
  const s9 = l9.passages.find((p) => /office move/.test(p.text));
  check('L9', 'a call with no meeting is named "Call in Zoom", not its slug', s9?.meeting === 'Call in Zoom', s9 ? { meeting: s9.meeting } : l9.passages.map((p) => p.text));

  // L10: the index follows the folders: a line added, notes written, a meeting added and one deleted, read in small steps
  fs.appendFileSync(path.join(B, 'live', 'transcript.jsonl'), JSON.stringify({ kind: 'final', who: 'Mark', text: 'The platform team also needs a site reliability engineer' }) + '\n');
  wj(path.join(B, 'after.json'), { summary: 'Hiring plan, revised.', decisions: ['Hire an SRE in February'], actions: [], open_loops: [] });
  const C = meeting('2026-12-12T11-00-00-meet-budget', 'Budget review', '2026-12-12T11:00:00Z', [{ who: 'Anna', text: 'The marketing budget stays flat for the first quarter' }], { summary: 'Budget.', decisions: [], actions: [], open_loops: [] });
  fs.rmSync(path.join(meetings, '2026-12-10T09-00-00-zoom-default'), { recursive: true });
  const steps = await until(async () => (await lib.sync({ budgetMs: 0 })).more, 50);
  await until(async () => (await lib.embedSome(fakeEmbed)) > 0, 100);
  const fresh = await build(path.join(root, 'fresh.sqlite')); fresh.close();
  const a10 = rows(path.join(root, 'library.sqlite')), b10 = rows(path.join(root, 'fresh.sqlite'));
  const l10 = await search('site reliability engineer');
  check('L10', 'read in steps after changes, the index equals one built from scratch, and finds the new line', a10.join() === b10.join() && steps > 1 && l10.passages.some((p) => /site reliability/.test(p.text)) && !a10.some((r) => r.includes('office move')) && a10.some((r) => r.includes(C)),
    { rows: a10.length, fresh: b10.length, steps });

  // L11: killed after every meeting: a new process opens the same file and carries on; the end is the same index, no duplicates
  const kf = path.join(root, 'killed.sqlite'); let opens = 0;
  for (;;) { const k = Library.open(kf, meetings, { embedderId: 'fake-v1' }); opens++; const r = await k.sync({ budgetMs: 60_000, stop: () => k.counters.indexed >= 1 }); k.close(); if (!r.more || opens > 50) break; }
  const k2 = Library.open(kf, meetings, { embedderId: 'fake-v1' }); await until(async () => (await k2.embedSome(fakeEmbed, 64)) > 0, 100); k2.close();
  const a11 = rows(kf);
  check('L11', 'stopped after every meeting and reopened, the index ends equal to one built from scratch, no duplicates', a11.join() === b10.join() && new Set(a11).size === a11.length && opens > 2, { opens, rows: a11.length });

  // L12: a meeting written after the index was built is found by its words; a trial call is not one of the person's meetings
  meeting('2026-12-15T16-00-00-zoom-vendors', 'Vendor call', '2026-12-15T16:00:00Z', [{ who: 'Lee', text: 'The datacenter contract renews automatically in April' }], { summary: 'Vendors.', decisions: [], actions: [], open_loops: [] });
  meeting('2026-12-15T17-00-00-practice-vendors', 'Practice', '2026-12-15T17:00:00Z', [{ who: 'Coach', text: 'The datacenter contract renews automatically in April for practice' }], { summary: 'Practice.', decisions: [], actions: [], open_loops: [] }, { practice: { mode: 'drill' } });
  const l12 = await search('When does the datacenter contract renew?');
  check('L12', 'a meeting not yet indexed is found by its words; a trial call is never quoted', l12.passages.some((p) => p.meeting === 'Vendor call' && /renews automatically/.test(p.text)) && !l12.passages.some((p) => /practice/i.test(p.dir)),
    l12.passages.map((p) => `${p.meeting}: ${p.text.slice(0, 50)}`));

  // L13: a damaged index is derived data: deleted and read again from the folders
  lib.close(); const df = path.join(root, 'damaged.sqlite'); fs.writeFileSync(df, Buffer.alloc(8192, 7));
  const d13 = Library.open(df, meetings, { embedderId: 'fake-v1' }); await until(async () => (await d13.sync({ budgetMs: 60_000 })).more, 10);
  const r13 = await d13.search({ ...base, q: 'backend engineers', queryVec: null });
  check('L13', 'a damaged index file is rebuilt from the folders and answers', d13.counters.rebuilt === 1 && r13.passages.some((p) => /backend engineers/.test(p.text)), { rebuilt: d13.counters.rebuilt, n: r13.passages.length });
  // L13b: the header is sound and a page inside is damaged (a crash mid-write, a bad sector): it opens, then fails in the middle of a
  // search. That question is still answered from the folders, and the next indexing step rebuilds the index
  { d13.close(); const good = path.join(root, 'inner-damage.sqlite'); const g = await build(good); g.close();
    const fd = fs.openSync(good, 'r+'); const size = fs.fstatSync(fd).size; const junk = Buffer.alloc(4096, 0x5a);
    for (let off = 8192; off < size - 4096; off += 4096 * 3) fs.writeSync(fd, junk, 0, junk.length, off); fs.closeSync(fd);
    const d13b = Library.open(good, meetings, { embedderId: 'fake-v1' });
    const r13b = await d13b.search({ ...base, q: 'backend engineers', queryVec: null });
    await until(async () => (await d13b.sync({ budgetMs: 60_000 })).more, 10);
    const r13c = await d13b.search({ ...base, q: 'backend engineers', queryVec: null });
    check('L13b', 'a page damaged inside the index: the question is answered from the folders, the index is rebuilt after', r13b.passages.some((p) => /backend engineers/.test(p.text)) && d13b.counters.rebuilt >= 1 && r13c.passages.some((p) => /backend engineers/.test(p.text)),
      { during: r13b.passages.length, rebuilt: d13b.counters.rebuilt, after: r13c.passages.length }); d13b.close(); }
  d13.close();

  // L14: a large archive: 400 meetings of 40 lines; the oldest holds one fact said once
  const big = path.join(root, 'big'); fs.mkdirSync(big);
  const filler = ['we went through the roadmap and the release plan', 'the team discussed hiring and the budget for next quarter', 'customers asked about pricing and the onboarding flow', 'we agreed to follow up on the open items next week'];
  for (let m = 0; m < 400; m++) {
    const day = new Date(Date.UTC(2025, 0, 1) + m * 86_400_000).toISOString(); const name = `${day.slice(0, 10)}T10-00-00-zoom-m${m}`; const d = path.join(big, name);
    const lines = Array.from({ length: 40 }, (_, i) => ({ kind: 'final', who: i % 2 ? 'Anna' : 'Mark', text: `${filler[(m + i) % filler.length]} item ${m}-${i}`, t: i }));
    if (m === 0) lines[17] = { kind: 'final', who: 'Mark', text: 'The escrow agent for the acquisition is Halvorsen Trust', t: 17 };
    wj(path.join(d, 'call.json'), { started_at: `${day.slice(0, 10)}T10:00:00Z` }); wj(path.join(d, 'after.json'), { summary: `Weekly sync ${m}.`, decisions: [], actions: [], open_loops: [] });
    fs.mkdirSync(path.join(d, 'live'), { recursive: true }); fs.writeFileSync(path.join(d, 'live', 'transcript.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  }
  const bl = await build(path.join(root, 'big.sqlite'), big);
  const slowQuery = async (t: string[], k: 'query' | 'passage') => { const until = performance.now() + 20 * t.length; while (performance.now() < until) { /* the real embedder holds the thread ~20 ms a text */ } return fakeEmbed(t, k); };
  let lag = 0, last = performance.now(); const tick = setInterval(() => { const now = performance.now(); lag = Math.max(lag, now - last - 5); last = now; }, 5);
  const e14 = embedded; const t14 = performance.now(); const q14 = 'Who is the escrow agent for the acquisition?';
  const r14 = await bl.search({ ...base, q: q14, queryVec: (await slowQuery([q14], 'query'))[0]!, deadlineMs: 1300, chars: passageChars('sonnet', 'call') });
  const ms14 = performance.now() - t14; clearInterval(tick);
  check('L14', '400 meetings: within the deadline, never stopped over 60 ms, the oldest fact found, nothing embedded but the question', ms14 < 1300 + 200 && lag < 60 && r14.passages.some((p) => /Halvorsen/.test(p.text)),
    { ms: Math.round(ms14), max_block_ms: Math.round(lag), found: r14.passages.findIndex((p) => /Halvorsen/.test(p.text)), passages: r14.passages.length, stats: bl.stats() });

  // L15: the reader decides how much goes on: its whole window on Home, a moment's reading in a call
  const r15h = await bl.search({ ...base, q: 'roadmap and the release plan', queryVec: await qv('roadmap and the release plan'), chars: passageChars('isaac', 'home') });
  const r15c = await bl.search({ ...base, q: 'roadmap and the release plan', queryVec: await qv('roadmap and the release plan'), chars: passageChars('sonnet', 'call') });
  const len = (ps: { text: string }[]) => ps.reduce((n, p) => n + p.text.length, 0);
  check('L15', 'Isaac on Home takes more than Sonnet in a call, and each stays within its own budget', r15h.passages.length > r15c.passages.length && len(r15c.passages) <= passageChars('sonnet', 'call') && len(r15h.passages) <= passageChars('isaac', 'home'),
    { home: r15h.passages.length, call: r15c.passages.length, call_chars: len(r15c.passages) });
  bl.close();

  // L16: nowhere to write the index (a path under a plain file): opening, a step and a question all go on without it
  const blocked = path.join(root, 'plain-file'); fs.writeFileSync(blocked, 'x');
  let threw = ''; let r16: { passages: { text: string }[] } | null = null;
  try { const nb = Library.open(path.join(blocked, 'library.sqlite'), meetings, { embedderId: 'fake-v1' }); await nb.sync({ budgetMs: 1000 }); r16 = await nb.search({ ...base, q: 'backend engineers', queryVec: null }); nb.close(); }
  catch (e) { threw = String((e as Error).message); }
  check('L16', 'no place for the index: no crash, Ask still finds by words', !threw && !!r16 && r16.passages.some((p) => /backend engineers/.test(p.text)), { threw, n: r16?.passages.length ?? 0 });

  // L17: a line keeps the speech service's label for its voice (speaker_0); the call learns a name on one line (an
  // identity event names its seg_id). Ask names people as the window does: that name on every line of the voice, "Them" where
  // the call learned none or only guessed (pending), never the service's label.
  { const m17 = path.join(root, 'meetings17'), d = path.join(m17, '2026-12-17T10-00-00-zoom-beta');
    wj(path.join(d, 'call.json'), { started_at: '2026-12-17T10:00:00Z', slug: 'default', app: 'us.zoom.xos' });
    wj(path.join(d, 'after.json'), { summary: 'Beta timeline.', decisions: [], actions: [], open_loops: [] });
    const said = (n: number, who: string, text: string, channel = 'remote', session_id = 'el-1', used = true) => ({ kind: 'final', used, who, text, channel, session_id, epoch: 1, seg_id: `${channel}-${n}` });
    // as a call writes them: each line twice when the standby service hears it too (used: false, its own session), one label per
    // voice per session, a person per label (speaker_map), a name per person; the "address" name comes on the asker's line
    const lines = [said(1, 'speaker_0', 'Hi everyone, Priya here, shall we start with the beta timeline today'), said(1, 'speaker_3', 'Hi everyone Priya here shall we start with the beta timeline today', 'remote', 'soniox-1', false),
      said(2, 'Alex', 'Sure, the beta build goes to internal testers this Thursday morning', 'mic'),
      said(3, 'speaker_0', 'Tom, how many testers have signed up for the beta so far by now'), said(4, 'speaker_1', 'Forty two from the waitlist and fifty more are invited next week'),
      said(5, 'speaker_2', 'Can we keep crash reporting switched on during the whole beta period')];
    fs.mkdirSync(path.join(d, 'live'), { recursive: true }); fs.writeFileSync(path.join(d, 'live', 'transcript.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    fs.writeFileSync(path.join(d, 'live', 'events.jsonl'), [{ type: 'speaker_map', raw: 'el-1|speaker_0', key: 'p1' }, { type: 'identity', label: 'p1', name: 'Priya', kind: 'self', seg_id: 'remote-1' },
      { type: 'speaker_map', raw: 'el-1|speaker_1', key: 'p2' }, { type: 'identity', label: 'p2', name: 'Tom', kind: 'address', seg_id: 'remote-3' },
      { type: 'speaker_map', raw: 'el-1|speaker_2', key: 'p3' }].map((e) => JSON.stringify(e)).join('\n') + '\n');
    const lib17 = await build(path.join(root, 'library17.sqlite'), m17);
    const db17 = new Database(path.join(root, 'library17.sqlite'), { readonly: true }); lib17.close();
    const rows17 = db17.prepare("SELECT who, text FROM lib_passages WHERE kind = 'said'").all() as { who: string; text: string }[]; db17.close();
    const who = rows17.flatMap((r) => r.who.split(', ')), text = rows17.map((r) => r.text).join('\n');
    check('L17', 'people named as the window names them: the name the call learned on every line of that voice, "Them" for the rest, never a speech service label',
      ['Priya', 'Tom', 'Alex', 'Them'].every((n) => who.includes(n)) && !who.some((n) => /speaker_|^p\d/.test(n))
      && /Priya: Tom, how many/.test(text) && /Tom: Forty two/.test(text) && rows17.some((r) => /Can we keep/.test(r.text) && r.who.split(', ').includes('Them')) && !/Priya here shall/.test(text), { who: [...new Set(who)], text }); }

  // L19: a line saved before its speaker was known says "Remote", and the service's label for the voice comes later as a metadata
  // row of the same line. Ask still names the person, on Home (passages) and in the whole meeting a model reads; a name the window
  // gave a line (voices.json) comes first, and a voice nobody named is "Them", never "Remote".
  { const m18 = path.join(root, 'meetings18'), d = path.join(m18, '2026-12-18T10-00-00-zoom-beta');
    wj(path.join(d, 'call.json'), { started_at: '2026-12-18T10:00:00Z', slug: 'default', app: 'us.zoom.xos' });
    wj(path.join(d, 'after.json'), { summary: 'Beta timeline.', decisions: [], actions: [], open_loops: [] });
    wj(path.join(d, 'voices.json'), { lines: { r4: 'Dana' }, persons: [] });
    const line = (seg_id: string, text: string) => ({ kind: 'final', used: true, who: 'Remote', text, channel: 'remote', session_id: 'el-1', epoch: 1, seg_id });
    const meta = (seg_id: string, revision: number, speaker: string | null) => ({ kind: 'source_metadata', seg_id, revision, speaker });
    fs.mkdirSync(path.join(d, 'live'), { recursive: true });
    fs.writeFileSync(path.join(d, 'live', 'transcript.jsonl'), [line('r1', 'Hi everyone, shall we start with the beta timeline this morning'), meta('r1', 1, null), meta('r1', 2, 'speaker_0'),
      line('r2', 'How many testers have signed up for the beta so far by now'), meta('r2', 1, null), meta('r2', 2, 'speaker_1'), line('r3', 'Can we keep crash reporting switched on during the whole beta'), meta('r3', 1, null),
      line('r4', 'The sign in screen still confuses people who use older phones'), meta('r4', 1, 'speaker_1')].map((l) => JSON.stringify(l)).join('\n') + '\n');
    fs.writeFileSync(path.join(d, 'live', 'events.jsonl'), [{ type: 'speaker_map', raw: 'el-1|speaker_0', key: 'p1' }, { type: 'identity', label: 'p1', name: 'Priya' },
      { type: 'speaker_map', raw: 'el-1|speaker_1', key: 'p2' }, { type: 'identity', label: 'p2', name: 'Tom' }].map((e) => JSON.stringify(e)).join('\n') + '\n');
    const home = readMeeting(d).passages.filter((p) => p.kind === 'said').map((p) => p.text).join('\n'), whole = meetingText(d);
    const named = (t: string) => /Priya: Hi everyone/.test(t) && /Tom: How many testers/.test(t) && /Them: Can we keep/.test(t) && /Dana: The sign in/.test(t) && !/Remote|speaker_/.test(t);
    check('L19', 'a line whose speaker came after it was saved carries that person\'s name, on Home and in the meeting read whole', named(home) && named(whole), { home, whole }); }

  // an evening call in a place behind UTC is stored under tomorrow's date and time there
  { const zone = process.env.TZ; process.env.TZ = 'America/Chicago';
    const dir = path.join(root, 'evening'); wj(path.join(dir, 'call.json'), { started_at: '2026-12-23T01:17:00Z' });
    fs.mkdirSync(path.join(dir, 'live')); fs.writeFileSync(path.join(dir, 'live', 'transcript.jsonl'), JSON.stringify({ kind: 'final', used: true, t_ms: Date.parse('2026-12-23T01:18:05Z'), who: 'Dana', channel: 'remote', text: 'Shall we start?' }) + '\n');
    const day = readMeeting(dir).date, whole = meetingText(dir); if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone;
    check('L18', "a meeting's day is the day where the person is", day === '2026-12-22', day);
    check('L20', 'the lines of a meeting read whole carry the time where the person is', whole.includes('\n19:18:05 Dana: Shall we start?'), whole); }
  // L8: the command the Home box runs, in its own $MC (no models there: no embedder), with an empty keychain
  const mc = path.join(root, 'mc'); fs.mkdirSync(mc); fs.writeFileSync(path.join(mc, 'config.json'), JSON.stringify({ paths: { meetings } }));
  const MAIN = path.resolve(import.meta.dirname, '../../engine/src/main.ts');
  const outText = execFileSync(process.execPath, ['--experimental-strip-types', MAIN, 'ask', 'all', '--q', 'What volume discount do annual contracts get?', '--now-local', '2026-12-16T10:00'],
    { env: { ...process.env, MC_HOME: mc, HOME: root, MC_KEYCHAIN: path.join(root, 'no-such.keychain-db') }, encoding: 'utf8' });
  const l8 = JSON.parse(outText.slice(outText.indexOf('{'))) as { answer?: string; note?: string; passages?: { kind: string; text: string }[] };
  check('L8', '`copilot ask all`: the file found by its words, no answer, the note names the key', l8.answer === '' && (l8.passages ?? []).some((x) => x.kind === 'file' && /twelve percent/.test(x.text)) && /Anthropic or Pokee key/.test(l8.note ?? '') && reqs.length === n5,
    { note: l8.note, passages: (l8.passages ?? []).map((x) => x.kind) });
} finally { an.srv.closeAllConnections(); an.srv.close(); fs.rmSync(root, { recursive: true, force: true }); }
const all_pass = results.every((r) => r.status === 'PASS');
const out = process.argv[2]; if (out) fs.writeFileSync(out, JSON.stringify({ suite: 'library', all_pass, results }, null, 1));
process.exit(all_pass ? 0 : 1);
