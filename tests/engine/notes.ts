// The notes written after a call, on the model mock. Usage: node --experimental-strip-types <this file> <out.json>
import '../persona.mts';   // the test owner (tests/persona.mts)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
process.env.MC_ANTHROPIC_URL = 'http://127.0.0.1:18997';
const { anthropicMock } = await import('./anthropic-mock.ts');
const { AfterQueue } = await import('../../engine/src/after/after.ts');
const { SpendLedger } = await import('../../engine/src/models/spend.ts');
const out = process.argv[2] ?? 'after.json';
const R: Record<string, unknown> = {}; const rule = (n: string, pass: boolean, d: object) => { R[n] = { pass, ...d }; console.log(n, pass ? 'PASS' : 'FAIL', JSON.stringify(d).slice(0, 300)); };
const MC = path.join(os.tmpdir(), 'mc-e4after'); fs.rmSync(MC, { recursive: true, force: true });
const MEET = path.join(MC, 'meetings'); const CALL = path.join(MEET, '2026-11-27T15-00-00-xos-grant'); fs.mkdirSync(path.join(CALL, 'live'), { recursive: true });
fs.writeFileSync(path.join(MC, 'config.json'), JSON.stringify({ assist: { live: true }, paths: { meetings: MEET } }));
const jl = (f: string, rows: object[]) => fs.writeFileSync(path.join(CALL, 'live', f), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
const T = Date.parse('2026-11-27T15:00:00Z');
jl('summaries.jsonl', [{ from_t: T, to_t: T + 600_000, lines: 40, summary: 'Anna reviewed the budget; the fee is 12,000.', open_questions: ['Who signs off?'], commitments: ['Alex: report by Friday'] }]);
jl('transcript.jsonl', [
  { kind: 'final', used: true, t_ms: T + 300_000, who: 'Anna', channel: 'remote', text: 'OLD covered line' },
  { kind: 'final', used: true, t_ms: T + 700_000, who: 'Anna', channel: 'remote', text: 'Can Mark fix the export by Tuesday?' },
  { kind: 'final', used: false, t_ms: T + 700_100, who: 'Anna', channel: 'remote', text: 'STANDBY duplicate line' },
  { kind: 'final', used: true, t_ms: T + 710_000, who: 'Alex', channel: 'mic', text: 'Yes, Mark will do it by Tuesday.' },
  { kind: 'final', used: true, t_ms: T + 720_000, who: 'speaker_0', channel: 'remote', text: 'Can you share the roadmap too?' }]);
jl('spine.jsonl', [{ seg_id: 'm1', commitment: { by: 'owner', what: 'report by Friday', date_text: 'Friday' } }]);
jl('health.jsonl', [{ event: 'gap', seconds: 3 }, { event: 'speech.reconnect', outcome: 'resumed' }, { event: 'speech.failover', outcome: 'standby' }]);
jl('hints.jsonl', [{ event: 'card_show', tier: 'T0' }, { event: 'card_update', field: 'lead', value: 'x' }, { event: 'card_update', field: 'lead', value: 'y' }, { event: 'deeper' }, { event: 'card_state', state: 'failed', reason: 'timeout' }]);
fs.writeFileSync(path.join(CALL, 'brief.md'), '---\ngoal: grant review\n---\n');
const ledger = new SpendLedger(path.join(MEET, 'spend.sqlite'), path.resolve(import.meta.dirname, '../../config/prices.json'));
const NOTES = { summary: 'Budget agreed; export fix owed by Mark.', decisions: ['Keep the 12,000 fee'], actions: [{ who: 'Mark', what: 'fix the export', when: 'Tuesday' }, { who: 'Alex', what: 'send the report', when: 'Friday' }],
  open_loops: [{ owner_ref: 'Alex', awaiting_ref: 'Anna', kind: 'question', text: 'Who signs off?' }],
  people: [{ ref: 'Anna', prefs: [{ kind: 'priority', text: 'dates first' }], notes_proposed: ['Wants dates first'] }, { ref: 'Mark', prefs: [], notes_proposed: ['Owns the export fix'] }] };
fs.writeFileSync(path.join(CALL, 'live', 'people_observed.json'), JSON.stringify([{ ref: 'Anna', label: 'speaker_0', person_name: 'Anna', style: { pace: 0.4, stance: 0.6, confidence: 'low', n_turns: 12, n_words: 300, label: null } }]));
const reqs: Record<string, unknown>[] = []; let failFirst = true, creditOut = false;
await anthropicMock(18997, (r) => { reqs.push(r.body); if (creditOut) return { status: 400, error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } }; if (failFirst) { failFirst = false; return { status: 529, error: { type: 'overloaded_error', message: 'busy' } }; } return { text: JSON.stringify(NOTES) }; });
const states: [number, string | null][] = []; const logs: Record<string, unknown>[] = [];
const q1 = new AfterQueue({ mc: MC, key: () => 'k', ledger, log: (e) => logs.push(e), onState: (n, r) => states.push([n, r]), backoffMs: [500] });
q1.enqueue('call-1', CALL); for (let i = 0; i < 30 && !logs.length; i++) await new Promise((r) => setTimeout(r, 100));
const job = q1.pending()[0];
const failedKept = !!job && job.attempts === 1 && /overloaded/.test(String(job.last_error)) && job.next_at > Date.now() - 1000 && !fs.existsSync(path.join(CALL, 'after.md'));
await new Promise((r) => setTimeout(r, 700));
const q2 = new AfterQueue({ mc: MC, key: () => 'k', ledger, log: (e) => logs.push(e), onState: (n, r) => states.push([n, r]) });   // an engine restart
await q2.drain();
rule('A3_durable_queue', failedKept && q2.pending().length === 0 && fs.existsSync(path.join(CALL, 'after.md')) && states.some(([n, r]) => n === 1 && /overloaded/.test(String(r))) && states.at(-1)![0] === 0,
  { first_attempt: job && { attempts: job.attempts, last_error: job.last_error }, states, log: logs.map((l) => l.outcome) });
const md = fs.readFileSync(path.join(CALL, 'after.md'), 'utf8');
// the same notes as data for the meeting window (after.json): every section, the promises it can tick off, the people proposals
const aj = (() => { try { return JSON.parse(fs.readFileSync(path.join(CALL, 'after.json'), 'utf8')); } catch { return null; } })();
rule('A1_after_json', !!aj && aj.v === 1 && aj.summary === NOTES.summary && JSON.stringify(aj.decisions) === JSON.stringify(NOTES.decisions) && JSON.stringify(aj.actions) === JSON.stringify(NOTES.actions)
  && JSON.stringify(aj.open_loops) === JSON.stringify(NOTES.open_loops) && Array.isArray(aj.people) && aj.people.length === 2 && Array.isArray(aj.marked) && !Number.isNaN(Date.parse(aj.written_at)), { after_json_keys: aj ? Object.keys(aj) : null });
rule('A1_after_md', ['## Summary', '## Decisions', '## Actions', '## Open loops', '## People', '## Health'].every((h) => md.includes(h)) && md.includes('**Mark**: fix the export (by Tuesday)') && md.includes('Alex → Anna (question): Who signs off?') && md.includes('**Anna**: Wants dates first; priority: dates first')
  && /gaps 1 \(3s\) · reconnects 1\/0 · failovers 1 · hints T0\/T1\/T2 1\/2\/1 · errors \{"timeout":1\} · spend \$/.test(md), { health: md.split('## Health\n')[1]?.trim() });
const b = reqs.at(-1) as { model: string; output_config: { effort: string }; messages: { role: string; content: string }[] };
const user = b.messages[0]!.content;
rule('A2_request', b.model === 'claude-opus-5-5' && b.output_config.effort === 'medium' && b.messages[1]!.role === 'system' && /Write the notes/.test(b.messages[1]!.content)
  && user.includes('Mark will do it') && !user.includes('STANDBY duplicate'), { roles: b.messages.map((m) => m.role) });
// A9: notes missed what was agreed early in a call: of the part a summary covers the model saw 100 words per 10 minutes, on real
// calls 8 to 47 % of what was said. The whole call goes in word for word; only a call too long for one request has its start as summaries.
rule('A9_the_whole_call_is_read', user.includes('OLD covered line') && !user.includes('SUMMARY 1'), { early_line: user.includes('OLD covered line'), summaries: user.includes('SUMMARY 1') });
// A7: a voice nobody named reaches the notes as "Them", never as the speech service's label ("speaker_0")
rule('A7_unnamed_voice_is_them_not_a_label', !user.includes('speaker_0') && user.includes('{"who":"Them","text":"Can you share the roadmap too?"}'), { label_sent: user.includes('speaker_0') });
// A4: proposals only, until confirm
const pw = JSON.parse(fs.readFileSync(path.join(CALL, 'pending_write.json'), 'utf8'));
const before = fs.existsSync(path.join(MEET, 'people.sqlite'));   // checked before any person command runs
const env = { ...process.env, MC_HOME: MC };
// Mark is already known under another display name: --map attaches the proposals to the person
const pre = spawnSync(process.execPath, ['--experimental-strip-types', path.resolve(import.meta.dirname, '../../engine/src/main.ts'), 'person', 'note', '--name', 'Mark Lee', '--org', 'Fund', '--text', 'Met in October'], { env, encoding: 'utf8' });
const markId = JSON.parse(pre.stdout.trim().split('\n').at(-1) ?? '{}').person_id;
const c = spawnSync(process.execPath, ['--experimental-strip-types', path.resolve(import.meta.dirname, '../../engine/src/main.ts'), 'after', 'confirm', '--call', CALL, '--map', `Mark=${markId}`], { env, encoding: 'utf8' });
const ans = JSON.parse(c.stdout.trim().split('\n').at(-1) ?? '{}');
const Database = (await import(path.resolve(import.meta.dirname, '../../engine/node_modules/better-sqlite3/lib/index.js'))).default;
const db = new Database(path.join(MEET, 'people.sqlite'), { readonly: true });
const notes = db.prepare("SELECT p.display_name AS name, n.text, n.source FROM note n JOIN person p ON p.id = n.person_id WHERE n.source = 'after_call' ORDER BY name").all();
const prefs = db.prepare('SELECT kind, text FROM pref').all(); const loops = db.prepare('SELECT kind, text FROM open_loop').all();
const styles = db.prepare('SELECT person_id, n_turns FROM style_point').all() as { person_id: string; n_turns: number }[]; const parts = db.prepare('SELECT person_id, link FROM participant').all() as { person_id: string; link: string }[];
const markNotes = db.prepare('SELECT text FROM note WHERE person_id = ?').all(markId) as { text: string }[];
rule('A4_people_only_after_confirm', pw.persons.length === 2 && !before && c.status === 0 && ans.kept?.length === 2 && notes.length === 2 && prefs.length === 1 && loops.length === 1 && styles.length === 0   // no behaviour reading kept across calls
  && parts.length === 2 && parts.every((x) => x.link === 'confirmed') && markNotes.map((x) => x.text).join('|') === 'Met in October|Owns the export fix'
  && fs.existsSync(path.join(CALL, 'pending_write.confirmed.json')) && !fs.existsSync(path.join(CALL, 'pending_write.json')),
  { store_existed_before_confirm: before, notes, prefs, loops, styles: styles.length, participants: parts, mark_mapped: markNotes.map((x) => x.text) });
// A5 (journey): a call whose notes waited for the Claude key is written as soon as a key exists, not at its next retry
const CALL2 = path.join(MEET, 'c2'); fs.mkdirSync(path.join(CALL2, 'live'), { recursive: true }); fs.cpSync(path.join(CALL, 'live'), path.join(CALL2, 'live'), { recursive: true });
const q3 = new AfterQueue({ mc: MC, key: () => '', ledger, log: (e) => logs.push(e) }); q3.enqueue('call-2', CALL2); await new Promise((r) => setTimeout(r, 300)); await q3.drain();
const waiting = q3.pending().find((j) => j.call_id === 'call-2');
const q4 = new AfterQueue({ mc: MC, key: () => 'k', ledger, log: (e) => logs.push(e) }); await q4.drain();
rule('A5_notes_waiting_for_the_key_run_once_it_exists', !!waiting && /no Claude key/.test(String(waiting.last_error)) && waiting.next_at > Date.now() && fs.existsSync(path.join(CALL2, 'after.md')) && !q4.pending().some((j) => j.call_id === 'call-2'),
  { waited: waiting && { error: waiting.last_error, retry_in_s: Math.round((waiting.next_at - Date.now()) / 1000) }, written: fs.existsSync(path.join(CALL2, 'after.md')) });
// A6 (save with Undo): Undo takes back exactly the one saved row, once
const conf = JSON.parse(fs.readFileSync(path.join(CALL, 'pending_write.confirmed.json'), 'utf8')) as { applied: { ref: string; kind: string; text: string }[] };
const k = conf.applied.findIndex((x) => x.text === 'Owns the export fix');
const cli = (args: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', path.resolve(import.meta.dirname, '../../engine/src/main.ts'), ...args], { env, encoding: 'utf8' });
const u1 = cli(['after', 'undo', '--call', CALL, '--n', String(k)]), u2 = cli(['after', 'undo', '--call', CALL, '--n', String(k)]);
const db2 = new Database(path.join(MEET, 'people.sqlite'), { readonly: true }); const markAfter = (db2.prepare('SELECT text FROM note WHERE person_id = ?').all(markId) as { text: string }[]).map((x) => x.text);
const annaAfter = (db2.prepare("SELECT n.text FROM note n JOIN person p ON p.id = n.person_id WHERE p.display_name = 'Anna'").all() as { text: string }[]).map((x) => x.text); db2.close();
rule('A6_undo_takes_back_one_note_once', k >= 0 && u1.status === 0 && u2.status === 1 && markAfter.join('|') === 'Met in October' && annaAfter.join('|') === 'Wants dates first'
  && (JSON.parse(fs.readFileSync(path.join(CALL, 'pending_write.confirmed.json'), 'utf8')).undone ?? []).includes(k), { index: k, first: u1.status, again: u2.status, mark: markAfter, anna: annaAfter });
// A8: notes Anthropic refused (out of credit) must not be dropped for good after repeated attempts. The same
// key after an engine restart spends nothing; Try Again (copilot after retry) brings them back with that key after credit is added;
// another key brings them back by itself at the engine's start.
const failedOf = (id: string) => path.join(MC, 'run', 'after-queue-failed', `${id}.json`);
async function failForCredit(id: string, dir: string): Promise<boolean> {
  fs.mkdirSync(path.join(dir, 'live'), { recursive: true }); fs.cpSync(path.join(CALL, 'live'), path.join(dir, 'live'), { recursive: true });
  const q = new AfterQueue({ mc: MC, key: () => 'k-old', ledger, log: (e) => logs.push(e), backoffMs: [30, 30, 30] }); q.enqueue(id, dir);
  for (let i = 0; i < 60 && !fs.existsSync(failedOf(id)); i++) { await new Promise((r) => setTimeout(r, 50)); await q.drain(); }
  return fs.existsSync(failedOf(id)) && !fs.existsSync(path.join(dir, 'after.md'));
}
creditOut = true;
const CALL3 = path.join(MEET, 'c3'), CALL4 = path.join(MEET, 'c4');
const failed3 = await failForCredit('call-3', CALL3), failed4 = await failForCredit('call-4', CALL4);
creditOut = false; const reqsAtRestart = reqs.length;
const qSame = new AfterQueue({ mc: MC, key: () => 'k-old', ledger, log: (e) => logs.push(e) });
const sameKeyBack = qSame.requeueFailed(); await qSame.drain();
const restartSpent = reqs.length - reqsAtRestart;
const retry = cli(['after', 'retry', '--call', CALL3]); await qSame.drain();
const qNew = new AfterQueue({ mc: MC, key: () => 'k-new', ledger, log: (e) => logs.push(e) });
const newKeyBack = qNew.requeueFailed(); await qNew.drain();
rule('A8_refused_notes_come_back', failed3 && failed4 && sameKeyBack.length === 0 && restartSpent === 0 && retry.status === 0 && fs.existsSync(path.join(CALL3, 'after.md'))
  && JSON.stringify(newKeyBack) === '["call-4"]' && fs.existsSync(path.join(CALL4, 'after.md')) && !fs.existsSync(failedOf('call-3')) && !fs.existsSync(failedOf('call-4')),
  { failed: [failed3, failed4], same_key_requeued: sameKeyBack, restart_requests: restartSpent, try_again: retry.status, try_again_out: retry.stdout.trim().slice(0, 120),
    new_key_requeued: newKeyBack, written: [fs.existsSync(path.join(CALL3, 'after.md')), fs.existsSync(path.join(CALL4, 'after.md'))] });
// The next four are what a person met in the notes of real calls. One queue, one mock model that answers what the check needs.
const ask = async (id: string, files: { transcript?: object[]; events?: object[]; health?: object[]; summaries?: object[]; voices?: object; started_at?: string }) => {
  const dir = path.join(MEET, id), live = path.join(dir, 'live'); fs.mkdirSync(live, { recursive: true });
  for (const f of ['transcript', 'events', 'health', 'summaries'] as const) fs.writeFileSync(path.join(live, `${f}.jsonl`), (files[f] ?? []).map((r) => JSON.stringify(r)).join('\n'));
  if (files.voices) fs.writeFileSync(path.join(dir, 'voices.json'), JSON.stringify(files.voices));
  fs.writeFileSync(path.join(dir, 'call.json'), JSON.stringify({ call_id: id, started_at: files.started_at ?? '2026-12-22T15:00:00' }));
  const n = reqs.length, q = new AfterQueue({ mc: MC, key: () => 'k', ledger, log: (e) => logs.push(e), backoffMs: [10] }); q.enqueue(id, dir);
  for (let i = 0; i < 80 && !fs.existsSync(path.join(dir, 'after.md')); i++) { await new Promise((r) => setTimeout(r, 25)); await q.drain(); }
  const read = (f: string) => { try { return fs.readFileSync(path.join(dir, f), 'utf8'); } catch { return ''; } };
  const sent = reqs.slice(n) as { max_tokens: number; messages: { content: string }[] }[];
  return { sent, record: sent.at(-1)?.messages[0]!.content ?? '', md: read('after.md'), json: JSON.parse(read('after.json') || '{}') as Record<string, any> };
};
const line = (seg: string, text: string, x: object = {}) => ({ kind: 'final', used: true, t_ms: T, seg_id: seg, who: 'speaker_0', channel: 'remote', session_id: 's1', text, ...x });
// A10: the engine stopped before the call ended, so nobody wrote each line's name: "Them" promised everything
{
  const r = await ask('c10', { transcript: [line('r1', 'I will send the contract.'), { kind: 'voice', seg_id: 'r1', voice: 2 }, line('r2', 'And I will sign it.', { who: 'speaker_1' }), { kind: 'voice', seg_id: 'r2', voice: 3 }],
    voices: { lines: {}, persons: [{ voice: 1, joined: [2], given: 'Dana', labels: ['p1'], name: 'Dana' }, { voice: 3, joined: [], given: null, labels: [], name: 'Speaker 2' }] } });
  rule('A10_names_survive_an_engine_that_stopped', r.record.includes('{"who":"Dana","text":"I will send the contract."}') && r.record.includes('{"who":"Speaker 2","text":"And I will sign it."}'), { record: r.record.slice(-260) });
}
// A11: a call the services could not hear was noted as "Nothing was said in this call."
{
  const deaf = await ask('c11', { transcript: [{ kind: 'source_event', used: false, event_kind: 'gap', reason: 'recognizer_down' }] }), quiet = await ask('c12', {});
  rule('A11_an_unheard_call_is_not_called_silent', /speech recognition did not work/.test(deaf.json.summary) && /heard no speech/.test(quiet.json.summary) && !/Nothing was said/.test(deaf.md + quiet.md) && deaf.sent.length + quiet.sent.length === 0,
    { deaf: deaf.json.summary, quiet: quiet.json.summary });
}
// A12: "by Friday" was counted from the day of the click, a week later; the notes now carry the day itself, and only a real one
{
  const was = NOTES.actions; (NOTES as any).actions = [{ who: 'Alex', what: 'send the report', when: 'by Friday', due: '2026-12-25' }, { who: 'Alex', what: 'call back', when: 'soon', due: 'soon' }];
  const r = await ask('c13', { transcript: [line('m1', 'I will send it by Friday.', { who: 'Alex', channel: 'mic' })] }); NOTES.actions = was;
  rule('A12_a_promise_carries_its_day', r.record.includes('CALL DATE: 2026-12-22 (Tuesday)') && r.json.actions[0].due === '2026-12-25' && !('due' in r.json.actions[1]) && r.json.actions[1].when === 'soon', { actions: r.json.actions });
}
// A13: a call of more than five hours: its end word for word, its start as summaries, within one request
{
  const words = 'We go through the plan one more time. '.repeat(6);
  const transcript = Array.from({ length: 2000 }, (_, i) => line(`l${i}`, `${i} ${words}`, { t_ms: T + i * 10_000, who: 'Alex', channel: 'mic' }));
  const summaries = [0, 1, 2, 3, 4].map((i) => ({ from_t: T + i * 4_000_000, to_t: T + (i + 1) * 4_000_000 - 1, summary: `part ${i}` }));
  const r = await ask('c14', { transcript, summaries });
  rule('A13_a_very_long_call_fits_and_nothing_is_missing', r.record.length < 260_000 && r.record.includes(`"1999 ${words.trim().slice(0, 20)}`) && !r.record.includes('"text":"0 We') && r.record.includes('part 0') && !r.record.includes('part 4'), { chars: r.record.length });
}
const all = Object.values(R).every((r) => (r as { pass: boolean }).pass);
fs.writeFileSync(out, JSON.stringify({ rules: R, all_pass: all }, null, 1)); console.log('ALL', all); process.exit(0);
