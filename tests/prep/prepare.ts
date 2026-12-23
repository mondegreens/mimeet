// Prep bench: drives `copilot prep|index|person|preflight` on a temporary $MC with
// real files (md, txt, docx, pdf from the engine fixtures; xlsx, pptx, numbers from make-office.py). No paid calls.
// Usage: node --experimental-strip-types tests/prep/prepare.ts <out.json>
import '../persona.mts';   // the test owner (tests/persona.mts)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';

const out = process.argv[2] ?? 'prepare.json';
const ROOT = path.resolve(import.meta.dirname, '../..');
const MC = path.join(os.tmpdir(), 'mc-p1'); const MEET = path.join(MC, 'meetings'); const MAT = path.join(MC, 'materials');
fs.rmSync(MC, { recursive: true, force: true }); fs.mkdirSync(MAT, { recursive: true });
fs.symlinkSync(path.join(os.homedir(), 'Library/Application Support/MeetingCopilot/models'), path.join(MC, 'models'));
fs.writeFileSync(path.join(MC, 'config.json'), JSON.stringify({ paths: { meetings: MEET } }));
for (const f of ['finance.txt', 'incident.pdf', 'pricing.docx', 'release-plan.md']) fs.copyFileSync(path.join(ROOT, 'tests/engine/fixtures/materials', f), path.join(MAT, f));
execFileSync('python3', [path.join(ROOT, 'tests/prep/make-office.py'), MAT]);
const env = { ...process.env, MC_HOME: MC, MC_KEYCHAIN: path.join(MC, 'none.keychain') };
const cli = (args: string[], stdin = '') => { const r = spawnSync(process.execPath, ['--experimental-strip-types', path.join(ROOT, 'engine/src/main.ts'), ...args], { env, input: stdin, encoding: 'utf8' });
  let j: Record<string, unknown> = {}; try { j = JSON.parse(r.stdout.trim().split('\n').at(-1) ?? '{}'); } catch { j = { raw: r.stdout, stderr: r.stderr.slice(-400) }; } return { code: r.status, j }; };
const R: { rules: Record<string, unknown>; errors: string[] } = { rules: {}, errors: [] };
const rule = (n: string, pass: boolean, d: object) => { R.rules[n] = { pass, ...d }; console.log(n, pass ? 'PASS' : 'FAIL', JSON.stringify(d).slice(0, 300)); };
const start = new Date(Date.now() + 5 * 60_000).toISOString();

// 1. init
const i1 = cli(['prep', 'init', '--title', 'Grant review with Anna', '--start', start, '--app', 'zoom']);
const i2 = cli(['prep', 'init', '--title', 'Grant review with Anna', '--start', start]);
const slug = String(i1.j.slug);
rule('P1_init', i1.code === 0 && i2.code === 0 && slug.startsWith(start.slice(0, 10)) && i2.j.slug !== slug && fs.existsSync(String(i1.j.dir)), { first: i1.j.slug, second: i2.j.slug });

// 2. brief, and the engine's own brief matching picks it up
const b0 = cli(['prep', 'put', 'brief', '--slug', slug], '---\nrole: presenter\n---\nNo goal here.\n');
const b1 = cli(['prep', 'put', 'brief', '--slug', slug], '---\ngoal: answer Anna\'s budget questions from the files\ncounterparts: [{name: Anna, org: Fund}]\nanswer_depth: full\n---\nAnna runs the fund review.\n');
process.env.MC_NO_MAIN = '1'; process.env.MC_HOME = MC;
const { matchBrief } = await import(path.join(ROOT, 'engine/src/main.ts'));
const matched = matchBrief(MEET, 'us.zoom.xos', Date.now() + 5 * 60_000);
// the goal is optional since a brief without one is written
rule('P1_brief', b0.code === 0 && b1.code === 0 && matched?.slug === slug, { refused: b0.j, added: b1.j.added, engine_matched: matched?.slug ?? null });

// 3. contract
const good = { v: 1, goal: 'budget questions', agenda: [{ id: 'budget', text: 'Budget' }], watch: [{ id: 'sc', kind: 'builtin', event: 'self_commitment' }, { id: 'q', kind: 'predicate', text: 'Does Anna ask about cost?', scope: 'remote' }],
  do: [{ on: 'q', action: 'reply_options' }], show: [{ on: 'sc', class: 'must_warn', place: 'overlay' }] };
const bad = [
  { ...good, watch: [...good.watch, { id: 'x', kind: 'builtin', event: 'mood_swing' }] },
  { ...good, watch: [...good.watch, { id: 'sc', kind: 'builtin', event: 'silence' }] },
  { ...good, watch: Array.from({ length: 13 }, (_, k) => ({ id: `p${k}`, kind: 'predicate', text: 'x?', scope: 'any' })) , do: [], show: [] },
  { ...good, do: [{ on: 'nobody', action: 'note' }] },
].map((c) => cli(['prep', 'put', 'contract', '--slug', slug], JSON.stringify(c)));
const cg = cli(['prep', 'put', 'contract', '--slug', slug], JSON.stringify(good));
rule('P1_contract', bad.every((b) => b.code === 1) && cg.code === 0 && /mood_swing/.test(JSON.stringify(bad[0].j)) && /duplicate/.test(JSON.stringify(bad[1].j)) && /12 predicates/.test(JSON.stringify(bad[2].j)) && /names no rule/.test(JSON.stringify(bad[3].j)),
  { refusals: bad.map((b) => (b.j.refused as Err[] | undefined)?.map((e) => e.reason)), accepted: cg.j });
type Err = { item: string; reason: string };

// 5. glossary (before sources so its order is independent)
const terms = Array.from({ length: 120 }, (_, k) => `term${k}`); terms.unshift('Anna', 'Grant', 'Anna');
const g = cli(['prep', 'put', 'glossary', '--slug', slug], terms.join('\n'));
const cut = JSON.parse(fs.readFileSync(path.join(MEET, 'pending', slug, 'glossary.cut.json'), 'utf8'));
rule('P1_glossary', g.code === 0 && g.j.terms === 100 && cut.cut.length === 22 && fs.readFileSync(path.join(MEET, 'pending', slug, 'glossary.txt'), 'utf8').startsWith('Anna\nGrant\nterm0'), { answer: g.j, cut: cut.cut.length });

// sources, then 4. cards (quotes are checked against the documents)
const s = cli(['prep', 'put', 'sources', '--slug', slug], JSON.stringify({ paths: [{ path: MAT, recursive: true }], web_allowed: false }));
const cards = [
  { id: 'fee', question: 'What does the integration cost?', lead: '12,000 one-off', answer_spoken: 'The integration is a one-off fee of 12,000.', sources: [{ doc: path.join(MAT, 'budget.xlsx'), locator: 'Budget 2027!B2', quote: 'Integration one-off fee' }] },
  { id: 'owner', question: 'Who owns the pipeline?', lead: 'The platform team', answer_spoken: 'The platform team owns the pipeline.', sources: [{ doc: path.join(MAT, 'deck.pptx'), locator: 'slide 1', quote: 'Pipeline owner: the platform team' }] },
  { id: 'long-lead', question: 'q', lead: 'one two three four five six seven eight nine ten eleven twelve thirteen', answer_spoken: 'x', sources: [{ doc: path.join(MAT, 'finance.txt'), locator: 'L1', quote: 'x' }] },
  { id: 'fake-quote', question: 'q', lead: 'Forty thousand', answer_spoken: 'It was forty thousand.', sources: [{ doc: path.join(MAT, 'finance.txt'), locator: 'L1', quote: 'the bill was 99,999 dollars' }] },
  { id: 'no-source', question: 'q', lead: 'Yes', answer_spoken: 'Yes.', sources: [] },
];
const c = cli(['prep', 'put', 'cards', '--slug', slug], cards.map((x) => JSON.stringify(x)).join('\n'));
const reasons = Object.fromEntries(((c.j.refused ?? []) as Err[]).map((e) => [e.item, e.reason]));
rule('P1_cards', s.code === 0 && c.j.accepted === 2 && /12 words/.test(reasons['card long-lead'] ?? '') && /quote not found/.test(reasons['card fake-quote'] ?? '') && /no source/.test(reasons['card no-source'] ?? ''), { accepted: c.j.accepted, refused: reasons });

// 6. index build: a phrase only in each file (txt, pdf, docx, md, xlsx, pptx) finds that file; the .numbers file is skipped and said
const ib = cli(['index', 'build', '--slug', slug]);
const { MaterialsIndex } = await import(path.join(ROOT, 'engine/src/stores/materials.ts'));
const idx = new MaterialsIndex(path.join(MEET, 'pending', slug, 'index.sqlite'), os.homedir()); idx.load();
const hx = await idx.search('vendor lock-in exit cost', 3), hp = await idx.search('export fix ships before QA', 3);
// every format gives its own words (a file whose text comes out empty, with no error, would be silently missing from Ask)
const perFormat: Record<string, [string, RegExp]> = { txt: ['reserved instances on the database tier', /finance\.txt/], pdf: ['expired TLS certificate on the API gateway', /incident\.pdf/],
  docx: ['we extend the pilot instead of a discount', /pricing\.docx/], md: ['payment provider migration is the main risk', /release-plan\.md/] };
const formatHits: Record<string, boolean> = {};
for (const [k, [q, re]] of Object.entries(perFormat)) formatHits[k] = (await idx.search(q, 3)).some((h: { doc: string }) => re.test(h.doc));
const skipped = (ib.j.skipped ?? []) as { file: string; reason: string }[];
rule('P1_index', ib.code === 0 && fs.existsSync(path.join(MEET, 'pending', slug, 'index.complete')) && skipped.length === 1 && /notes\.numbers/.test(skipped[0]?.file ?? '') && /unsupported_type/.test(skipped[0]?.reason ?? '')
  && hx.some((h: { doc: string }) => /budget\.xlsx/.test(h.doc)) && hp.some((h: { doc: string }) => /deck\.pptx/.test(h.doc)) && Object.values(formatHits).every(Boolean),
  { answer: ib.j, xlsx_hit: hx[0]?.locator, pptx_hit: hp[0]?.locator, txt_pdf_docx_md: formatHits });

// 7. people
const pn = cli(['person', 'note', '--name', 'Anna', '--org', 'Fund', '--text', 'Wants dates first']);
const pn2 = cli(['person', 'note', '--name', 'Anna', '--org', 'Fund', '--text', 'Decides on budget']);
const pr = cli(['person', 'resolve', '--name', 'ann']);
rule('P1_person', pn.code === 0 && pn.j.created === true && pn2.j.created === false && pn2.j.person_id === pn.j.person_id && (pr.j.candidates as { id: string; notes: number }[])?.[0]?.id === pn.j.person_id && (pr.j.candidates as { notes: number }[])[0].notes === 2,
  { note: pn.j, again: pn2.j, resolve: pr.j });

// 8. preflight, then an injected fault shows (amber: files not read yet is something the call can run without)
const pf = cli(['preflight', '--slug', slug]);
fs.rmSync(path.join(MEET, 'pending', slug, 'index.complete'));
const pf2 = cli(['preflight', '--slug', slug]);
const st = (j: Record<string, unknown>, id: string) => (j.items as { id: string; state: string }[] | undefined)?.find((x) => x.id === id)?.state;
rule('P1_preflight', pf.code === 0 && fs.existsSync(path.join(MEET, 'pending', slug, 'preflight.json')) && st(pf.j, 'documents') === 'green' && st(pf.j, 'brief') === 'green' && st(pf.j, 'key_anthropic') === 'amber' && st(pf2.j, 'documents') === 'amber',
  { items: (pf.j.items as { id: string; state: string; detail: string }[] | undefined)?.map((x) => `${x.id}:${x.state}`), after_fault_documents: st(pf2.j, 'documents') });

// 10. the skill
const skill = fs.existsSync(path.join(ROOT, 'skills/meeting-prep/SKILL.md')) ? fs.readFileSync(path.join(ROOT, 'skills/meeting-prep/SKILL.md'), 'utf8') : '';
const steps = ['prep init', 'prep put brief', 'prep put contract', 'prep put sources', 'index build', 'prep put cards', 'prep put glossary', 'person note', 'preflight'];
const pos = steps.map((x) => skill.indexOf(x));
rule('P1_skill', !!skill && pos.every((p) => p >= 0) && /at most one question/i.test(skill) && /no path/i.test(skill), { missing: steps.filter((_, k) => pos[k] < 0) });

const all = Object.values(R.rules).every((r) => (r as { pass: boolean }).pass);
fs.writeFileSync(out, JSON.stringify({ ...R, all_pass: all }, null, 1)); console.log('ALL', all);
