// Ask routing across readers, on mocks (the Messages API mock and a Pokee mock).
// The failures a user would see, and the check that catches each (for example: "Ask answers from summaries and misses what was said",
// "Ask has no written answer although a model key exists", "Ask on Home costs dollars a question", "an answer states a number
// nobody said"):
//  R1  in a call, Claude reads the call word for word: the first line of a call that fits the budget is in the request, no summary
//  R2  a long call: one request reads it whole, from its first line, and the card gets one answer, never one replaced by another
//  R3  Pokee as the only model key answers in a call: thinking off, the stop sequence, no Claude request
//  R4  with a Pokee key only Pokee is asked, in a call too: not reached or busy, it is asked once more; failing twice, the reason in words
//  R5  an answer that asks for an earlier meeting whole gets it read first, and the card gets only the answer over it
//  R6  a number that is in nothing read is removed from the answer
//  R7  Isaac going on after its answer: the stop ends it and the first answer is the one shown
//  R8  Ask on Home with Pokee: matching meetings read whole, packed within the proven size, at most 4 at a time, parts joined
//  home-both-keys  Ask on Home with both keys (`copilot ask all`): Isaac reads and answers; nothing at all goes to Claude
//  R13 Ask on Home with both keys when Pokee fails: nothing goes to Claude; what was found is shown with the reason
//  R10 keys: Pokee alone turns Ask on in a call and on Home; with no model key the note names either key
//  R11 the Pokee client: no key sends nothing, 402 is a credit refusal, an error after 200 is a failure, a request costs a credit
//  R12 a file read whole is rebuilt from its index without the overlap the chunks carry
//  R14 Ask on Home with Pokee only: the answer is only in a file attached to one meeting; Isaac gets that file whole and answers
//  R15 Ask on Home with Pokee only, a question about some meetings ("in November"): Isaac reads those, the others never leave the Mac
//  R16 Ask in a call with Pokee only: the answer is only in the call's file; Isaac's request carries it
//  R17 an answer keeps its paragraphs, lists and bold
//  R18 the card says which file the answer comes from, and says so when an attached file was not used
// Mocks return answers we wrote: this proves the plumbing, budgets and order, not the readers' real answers.
// Usage: node --experimental-strip-types tests/engine/ask-readers.ts <out.json>
import '../persona.mts';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { anthropicMock } from './anthropic-mock.ts';
import { pokeeMock } from './pokee-mock.ts';

const AN_PORT = 19361, PK_PORT = 19362;
process.env.MC_ANTHROPIC_URL = `http://127.0.0.1:${AN_PORT}`;
process.env.MC_POKEE_URL = `http://127.0.0.1:${PK_PORT}/v1`;
const ROOT = path.resolve(import.meta.dirname, '../..');
const { AskEngine, parseReply } = await import('../../engine/src/tiers/ask.ts');
const { answerOverMeetings } = await import('../../engine/src/answer/seam.ts');
const { charsFor, budgetTokens, fullReadTokens } = await import('../../engine/src/answer/readers.ts');
const { callIsaac } = await import('../../engine/src/models/pokee.ts');
const { SpendLedger } = await import('../../engine/src/models/spend.ts');
const { capabilities, offText } = await import('../../engine/src/keys/capabilities.ts');
const { MaterialsIndex } = await import('../../engine/src/stores/materials.ts');
const { passageChars } = await import('../../engine/src/recall/library.ts');

const results: { id: string; criterion: string; status: string; detail?: unknown }[] = [];
const check = (id: string, criterion: string, ok: boolean, detail?: unknown) => { results.push({ id, criterion, status: ok ? 'PASS' : 'FAIL', detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${criterion} ${JSON.stringify(detail ?? '')}`); };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-ask-readers-'));
const ledger = new SpendLedger(path.join(tmp, 'spend.sqlite'), path.join(ROOT, 'config', 'prices.json'));

// what each mock answers next (a queue per test); the requests each saw
let anReplies: ({ text?: string; status?: number; error?: { type: string; message: string } })[] = [], pkReplies: ({ text?: string; status?: number; errorAfter200?: boolean; ignoreStop?: boolean })[] = [];
const an = await anthropicMock(AN_PORT, () => anReplies.shift() ?? { text: '{"answer":"from Claude"}' });
const pk = await pokeeMock(PK_PORT, () => pkReplies.shift() ?? { text: '{"answer":"from Isaac"}' });
const bodyText = (b: unknown) => JSON.stringify(b) ?? '';
const reset = () => { an.log.length = 0; pk.log.length = 0; anReplies = []; pkReplies = []; };

type Line = { t: number; who: string; text: string };
const t0 = Date.parse('2026-12-17T10:00:00Z');
const callOf = (n: number, chars = 90): Line[] => Array.from({ length: n }, (_, i) => ({ t: t0 + i * 4000, who: i % 2 ? 'Dana' : 'Alex', text: `${i === 0 ? 'FIRSTLINE the onboarding plan starts with a pilot' : `line ${i} we talked about the roadmap and the next steps`}`.padEnd(chars, ' x') }));
function engine(o: { lines: Line[]; keys: { anthropic: string; pokee: string }; earlier?: { dir: string; text: string; meeting: string }[]; readMeeting?: (d: string) => string; files?: { doc: string; text: string }[] }) {
  const cards: Record<string, unknown>[] = [];
  const e = new AskEngine({ keys: o.keys, ledger, callId: 'ask-readers', frozenSystem: 'No brief.', lines: () => o.lines, files: () => o.files ?? [],
    snippets: async () => [], earlier: async () => ({ passages: (o.earlier ?? []).map((x, i) => ({ id: `P${i + 1}`, text: x.text, kind: 'said' as const, who: 'Dana', meeting: x.meeting, date: '2026-12-01', dir: x.dir })), complete: true }),
    readMeeting: o.readMeeting, emit: (_n, a) => { cards.push(a); } });
  return { e, cards };
}

try {
  // R1
  reset();
  { const { e, cards } = engine({ lines: callOf(120), keys: { anthropic: 'k', pokee: '' } });
    const r = await e.explain('a1', 'How does the onboarding plan start?');
    const sent = an.log.map((x) => bodyText(x.body)).join('');
    check('R1', 'Claude reads the call word for word: its first line is in the request, no summaries', r.ok && sent.includes('FIRSTLINE') && !sent.includes('SUMMARY ') && cards.at(-1)?.value === 'from Claude' && pk.log.length === 0,
      { ok: r.ok, first_line_sent: sent.includes('FIRSTLINE'), claude: an.log.length, isaac: pk.log.length, answer: cards.at(-1)?.value }); }

  // R2
  for (const [id, keys] of [['R2', { anthropic: 'k', pokee: '' }], ['R2b', { anthropic: 'k', pokee: 'p' }]] as const) {
    reset();
    const lines = callOf(3000, 120), { e, cards } = engine({ lines, keys });
    const r = await e.explain('a2', 'How does the onboarding plan start?');
    const log = id === 'R2' ? an.log : pk.log, other = id === 'R2' ? pk.log : an.log, sent = bodyText(log[0]?.body);
    check(id, `a long call, ${id === 'R2' ? 'Claude' : 'both keys'}: one request with the whole call, one answer on the card`,
      r.ok && log.length === 1 && other.length === 0 && sent.includes('FIRSTLINE') && sent.includes('line 2999 ') && cards.filter((c) => c.field === 'answer').length === 1,
      { requests: log.length, other_reader: other.length, chars: sent.length, first_line_sent: sent.includes('FIRSTLINE'), cards: cards.map((c) => c.value) });
  }

  // R3
  reset();
  { const { e, cards } = engine({ lines: callOf(30), keys: { anthropic: '', pokee: 'p' } });
    const r = await e.explain('a3', 'What did Dana say about the roadmap?');
    const b = pk.log[0]?.body;
    check('R3', 'Pokee alone answers in a call: thinking off, the stop sequence, no Claude request', r.ok && r.reader === 'isaac' && an.log.length === 0 && b?.chat_template_kwargs?.enable_thinking === false
      && (b?.stop ?? []).includes('\nQ2:') && cards.at(-1)?.value === 'from Isaac', { reader: r.ok ? r.reader : r.why, claude: an.log.length, thinking: b?.chat_template_kwargs, stop: b?.stop }); }

  // R4
  { const ask = async (keys: { anthropic: string; pokee: string }) => { const x = engine({ lines: callOf(30), keys }), r = await x.e.explain('a4', 'What did Dana say?'); return { why: r.ok ? '' : r.why, card: x.cards.at(-1)?.value, claude: an.log.length, isaac: pk.log.length }; };
    const both = { anthropic: 'k', pokee: 'p' };
    reset(); pkReplies = [{ status: 503 }]; const busyOnce = await ask(both);
    reset(); pkReplies = [{ status: 500 }, { status: 500 }]; const down = await ask(both);
    reset(); pkReplies = [{ status: 402 }]; const credit = await ask(both);
    // the reason reaches the card in the person's words, never a code
    reset(); anReplies = [{ status: 400, error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } }]; const claude = await ask({ anthropic: 'k', pokee: '' });
    check('R4', 'with a Pokee key only Pokee is asked: once more when busy, then the reason in words; a refusal is not repeated; never Claude',
      busyOnce.card === 'from Isaac' && busyOnce.isaac === 2 && /Pokee is busy/.test(down.why) && down.isaac === 2 && !down.card && /out of credit/.test(credit.why) && credit.isaac === 1
        && busyOnce.claude + down.claude + credit.claude === 0 && /Anthropic says the account is out of credit/.test(claude.why) && claude.isaac === 0 && !/_|\(/.test(down.why + credit.why + claude.why),
      { busyOnce, down, credit, claude }); }
  { // nothing listens on this port: the connection itself fails
    reset(); const { createServer } = await import('node:net');
    const srv = createServer((s) => s.destroy()); await new Promise<void>((done) => srv.listen(19363, '127.0.0.1', done));
    let tries = 0; srv.on('connection', () => { tries++; });
    const script = `const { askIsaac } = await import(${JSON.stringify(path.join(ROOT, 'engine/src/models/pokee.ts'))}); const r = await askIsaac('p', { system: 's', user: ['u'], max_tokens: 10 }, { totalMs: 8000 }); console.log(r.ok ? 'ok' : r.cls);`;
    const out = (await promisify(execFile)(process.execPath, ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', script], { env: { ...process.env, MC_POKEE_URL: 'http://127.0.0.1:19363/v1' }, encoding: 'utf8', timeout: 20_000 }).catch((e) => ({ stdout: String((e as Error).message) }))).stdout.trim();
    srv.close();
    check('R4b', 'a connection that breaks before anything came is tried once more, and named as not reached', out === 'network' && tries === 2, { out, tries }); }

  // R5
  reset();
  { const dir = path.join(tmp, 'm-earlier'); let readDir = '';
    const { e, cards } = engine({ lines: callOf(20), keys: { anthropic: 'k', pokee: 'p' }, earlier: [{ dir, text: 'we talked about the escrow', meeting: 'Vendor call' }], readMeeting: (d) => { readDir = d; return 'MEETING "Vendor call" WHAT WAS SAID: the escrow agent is Halvorsen Trust'; } });
    pkReplies = [{ text: '{"answer":"An escrow came up in the vendor call.","read":["E1"]}' }, { text: '{"answer":"Halvorsen Trust is the escrow agent (Vendor call, 1 Dec)."}' }];
    const r = await e.explain('a5', 'Who was the escrow agent last time?');
    check('R5', 'an answer that asks for an earlier meeting whole gets it read first; the card gets one answer', r.ok && readDir === dir && bodyText(pk.log[1]?.body).includes('EARLIER MEETING') && an.log.length === 0 && cards.length === 1 && /Halvorsen/.test(String(cards[0]?.value)),
      { read: readDir === dir, cards: cards.map((c) => c.value) }); }

  // R6
  reset();
  { const { e, cards } = engine({ lines: callOf(20), keys: { anthropic: 'k', pokee: '' } });
    anReplies = [{ text: '{"answer":"The pilot costs $987,654."}' }];
    await e.explain('a6', 'What does the pilot cost?');
    check('R6', 'a number in nothing read is removed', !String(cards.at(-1)?.value).includes('987'), { answer: cards.at(-1)?.value }); }

  // R7
  reset();
  { const { e, cards } = engine({ lines: callOf(20), keys: { anthropic: '', pokee: 'p' } });
    // the stop string is not applied this time (the mock lets the model run on): what the app itself reads must still be the first
    // answer (R3 already shows the request carries the stop)
    pkReplies = [{ text: '{"answer":"the first answer"}\nQ2: What else was said?\n{"answer":"an answer to a question nobody asked"}', ignoreStop: true }];
    await e.explain('a7', 'What was said first?');
    const two = parseReply('{"answer":"one"} and then {"answer":"two"}');
    check('R7', 'Isaac going on after its answer with no stop applied: the app shows the first answer only', cards.at(-1)?.value === 'the first answer' && two?.answer === 'one', { answer: cards.at(-1)?.value, parsed: two?.answer }); }

  // R8
  reset();
  { const room = charsFor('isaac', fullReadTokens('isaac')), big = 'w '.repeat(Math.floor(room * 0.45 / 2));
    const meetings = Array.from({ length: 12 }, (_, i) => ({ id: `M${i + 1}`, dir: `/m/${i + 1}`, text: `MEETING ${i + 1} ${big}` }));
    pkReplies = [{ text: '{"answer":"part one","sources":["M1"]}' }, { text: '{"answer":"part two","sources":["M3"]}' }, { text: '{"answer":"part three","sources":["M5"]}' }, { text: '{"answer":"part four has 12","sources":["M7"],"in_words":[{"number":"12","source":"w w"}]}' }, { text: '{"answer":"joined, 12","sources":["M1","M3","M5","M7"]}' }];
    const a = await answerOverMeetings('What did we decide this quarter?', meetings, { key: 'p', ledger, callId: 'ask-readers' });
    const reads = pk.log.slice(0, 4).map((x) => (x.body.messages ?? []).reduce((n, m) => n + m.content.length, 0));
    // which meetings left the Mac: the first eight (best first) in the four reads, M9-M12 never; each meeting read once, in one piece
    const readTexts = pk.log.slice(0, 4).map((x) => (x.body.messages ?? []).map((m) => m.content).join('\n'));
    const sentIds = readTexts.map((t) => [...t.matchAll(/MEETING (\d+) /g)].map((m) => Number(m[1])));
    const flat = sentIds.flat();
    check('R8', 'Home with Pokee: whole meetings packed within the proven size, 4 requests at most, then one join, which keeps a number a part quoted in words; the meetings past the room never leave the Mac',
      'answer' in a && pk.log.length === 5 && reads.every((n) => n <= room + 5000) && a.answer === 'joined, 12' && a.notRead === 4
        && flat.length === 8 && new Set(flat).size === 8 && flat.every((n) => n <= 8) && !readTexts.some((t) => /MEETING (9|10|11|12) /.test(t)),
      { requests: pk.log.length, largest_read: Math.max(...reads), room, answer: 'answer' in a ? a.answer : a.failed, not_read: 'notRead' in a ? a.notRead : null, meetings_per_read: sentIds }); }

  // `copilot ask all` with both keys
  reset();
  { const kc = path.join(tmp, 'test.keychain-db'), meetings = path.join(tmp, 'meetings'), mc = path.join(tmp, 'mc');
    fs.mkdirSync(mc, { recursive: true }); fs.writeFileSync(path.join(mc, 'config.json'), JSON.stringify({ paths: { meetings } }));
    for (let m = 0; m < 6; m++) {
      const d = path.join(meetings, `2026-12-0${m + 1}T10-00-00-zoom-m${m}`); fs.mkdirSync(path.join(d, 'live'), { recursive: true });
      fs.writeFileSync(path.join(d, 'call.json'), JSON.stringify({ started_at: `2026-12-0${m + 1}T10:00:00Z` }));
      fs.writeFileSync(path.join(d, 'live', 'transcript.jsonl'), Array.from({ length: 900 }, (_, i) => JSON.stringify({ kind: 'final', who: 'Dana', text: `the roadmap review item ${m}-${i} with the budget and the hiring plan for the platform team this quarter`, t_ms: i })).join('\n') + '\n');
    }
    let ok9 = false, sent = 0;
    try {
      execFileSync('security', ['create-keychain', '-p', 'test', kc], { stdio: 'ignore' });
      execFileSync('security', ['add-generic-password', '-s', 'meeting-copilot', '-a', 'anthropic', '-w', 'test-key', kc], { stdio: 'ignore' });
      execFileSync('security', ['add-generic-password', '-s', 'meeting-copilot', '-a', 'pokee', '-w', 'test-key', kc], { stdio: 'ignore' });
      anReplies = [{ text: '{"answer":"the roadmap","sources":["P1"]}' }]; pkReplies = Array.from({ length: 5 }, () => ({ text: '{"answer":"Isaac read them whole","sources":["M1"]}' }));
      // started without blocking: the mock answering it lives in this process
      await promisify(execFile)(process.execPath, ['--experimental-strip-types', path.join(ROOT, 'engine/src/main.ts'), 'ask', 'all', '--q', 'What about the roadmap review and the budget?', '--now-local', '2026-12-17T10:00'],
        { env: { ...process.env, MC_HOME: mc, MC_KEYCHAIN: kc, MC_MODEL_TRANSPORT: 'api' }, encoding: 'utf8', timeout: 120_000 });
      sent = an.log.length;
      ok9 = sent === 0 && pk.log.length >= 1 && /MEETING /.test(pk.log.map((x) => bodyText(x.body)).join('\n'));
    } catch (e) { console.log(String((e as Error).message).slice(0, 300)); }
    finally { try { execFileSync('security', ['delete-keychain', kc], { stdio: 'ignore' }); } catch { /* gone */ } }
check('home-both-keys', 'Home with both keys: Isaac reads the matching meetings whole and answers; nothing goes to Claude', ok9, { claude_requests: sent, isaac_requests: pk.log.length });
    // R13: the same Mac and question, Pokee failing
    reset(); let ok13 = false, out13 = '';
    try {
      execFileSync('security', ['create-keychain', '-p', 'test', kc], { stdio: 'ignore' });
      for (const a of ['anthropic', 'pokee']) execFileSync('security', ['add-generic-password', '-s', 'meeting-copilot', '-a', a, '-w', 'test-key', kc], { stdio: 'ignore' });
      pkReplies = Array.from({ length: 8 }, () => ({ status: 500 }));
      out13 = (await promisify(execFile)(process.execPath, ['--experimental-strip-types', path.join(ROOT, 'engine/src/main.ts'), 'ask', 'all', '--q', 'What about the roadmap review and the budget?', '--now-local', '2026-12-17T10:00'],
        { env: { ...process.env, MC_HOME: mc, MC_KEYCHAIN: kc, MC_MODEL_TRANSPORT: 'api' }, encoding: 'utf8', timeout: 120_000 })).stdout;
      ok13 = pk.log.length >= 2 && an.log.length === 0 && /No written answer: Pokee is busy/.test(out13) && /roadmap review item/.test(out13);
    } catch (e) { console.log(String((e as Error).message).slice(0, 300)); }
    finally { try { execFileSync('security', ['delete-keychain', kc], { stdio: 'ignore' }); } catch { /* gone */ } }
    check('R13', 'Home with both keys, Pokee failing: nothing goes to Claude; what was found is shown with the reason', ok13, { claude_requests: an.log.length, isaac_requests: pk.log.length, out: out13.slice(0, 200) }); }

  // R10
  { const only = (p: Record<string, boolean>) => ({ anthropic: false, elevenlabs: true, deepgram: true, soniox: true, pokee: false, ...p });
    const c = capabilities(only({ pokee: true }));
    const on = (f: string) => c.find((x) => x.feature === f)?.on;
    check('R10', 'Pokee alone turns Ask on in a call and on Home; with neither key the note names either', !!on('ask') && !!on('library_answer') && !on('notes') && /Anthropic or Pokee key/.test(offText('ask', only({}))),
      { ask: on('ask'), home: on('library_answer'), notes: on('notes'), text: offText('ask', only({})) }); }

  // R11
  reset();
  { const n0 = pk.log.length;
    const none = await callIsaac('', { system: 's', user: ['u'], max_tokens: 10 }, { totalMs: 5000 });
    pkReplies = [{ status: 402 }]; const broke = await callIsaac('p', { system: 's', user: ['u'], max_tokens: 10 }, { totalMs: 5000 });
    pkReplies = [{ errorAfter200: true }]; const mid = await callIsaac('p', { system: 's', user: ['u'], max_tokens: 10 }, { totalMs: 5000 });
    const before = ledger.breakdown('r11').ai_usd;
    pkReplies = [{ text: '{"answer":"x"}' }]; const fine = await callIsaac('p', { system: 's', user: ['u'], max_tokens: 10 }, { totalMs: 5000, spend: { ledger, callId: 'r11', cls: 'explain' } });
    const cost = ledger.breakdown('r11').ai_usd - before;
    check('R11', 'Pokee client: no key sends nothing, 402 is a credit refusal, an error after 200 fails, a request costs one credit', !none.ok && none.cls === 'config_error' && pk.log.length === n0 + 3
      && !broke.ok && broke.cls === 'balance' && !mid.ok && fine.ok && Math.abs(cost - 0.01) < 1e-9, { none: none.ok ? 'sent' : none.cls, p402: broke.ok ? 'ok' : broke.cls, after200: mid.ok ? 'ok' : mid.cls, cost }); }

  // R14-R16: Isaac end to end over what the person keeps: a meeting's file, a part of the meetings, the call's own file
  { const home = async (name: string, meetings: { day: string; said: string; file?: { name: string; text: string } }[], q: string) => {
      reset(); const root = path.join(tmp, name), mc = path.join(root, 'mc'), mdir = path.join(root, 'meetings'), kc = path.join(root, 'k.keychain-db');
      fs.mkdirSync(mc, { recursive: true }); fs.writeFileSync(path.join(mc, 'config.json'), JSON.stringify({ paths: { meetings: mdir } }));
      for (const [i, m] of meetings.entries()) {
        const d = path.join(mdir, `${m.day}T10-00-00-zoom-m${i}`); fs.mkdirSync(path.join(d, 'live'), { recursive: true });
        fs.writeFileSync(path.join(d, 'call.json'), JSON.stringify({ started_at: `${m.day}T10:00:00Z` }));
        fs.writeFileSync(path.join(d, 'live', 'transcript.jsonl'), Array.from({ length: 40 }, (_, k) => JSON.stringify({ kind: 'final', who: 'Dana', text: `${m.said} (${i}-${k})`, t_ms: k * 4000 })).join('\n') + '\n');
        if (m.file) { fs.writeFileSync(path.join(d, m.file.name), m.file.text); const mat = new MaterialsIndex(path.join(d, 'index.sqlite'), d); await mat.build([path.join(d, m.file.name)]); mat.db.close(); }
      }
      let out = '';
      try {
        execFileSync('security', ['create-keychain', '-p', 'test', kc], { stdio: 'ignore' });
        execFileSync('security', ['add-generic-password', '-s', 'meeting-copilot', '-a', 'pokee', '-w', 'test-key', kc], { stdio: 'ignore' });
        out = (await promisify(execFile)(process.execPath, ['--experimental-strip-types', path.join(ROOT, 'engine/src/main.ts'), 'ask', 'all', '--q', q, '--now-local', '2026-12-17T10:00'],
          { env: { ...process.env, MC_HOME: mc, MC_KEYCHAIN: kc, MC_MODEL_TRANSPORT: 'api' }, encoding: 'utf8', timeout: 120_000 })).stdout;
      } catch (e) { console.log(String((e as Error).message).slice(0, 300)); }
      finally { try { execFileSync('security', ['delete-keychain', kc], { stdio: 'ignore' }); } catch { /* gone */ } }
      return { out, sent: pk.log.map((x) => bodyText(x.body)).join('\n') };
    };
    pkReplies = [];
    { const r = await (async () => { const p = home('r14', [
        { day: '2026-12-02', said: 'we went through the vendor shortlist and the pilot plan', file: { name: 'pricing.md', text: '# Vendor pricing\n\nThe volume discount agreed with Northwind is 17 percent for the first year.\n\nSupport is billed monthly.\n' } },
        { day: '2026-12-05', said: 'we talked about hiring for the platform team' },
        { day: '2026-12-09', said: 'we reviewed the onboarding checklist' }], 'What volume discount did Northwind agree to?');
      pkReplies = [{ text: '{"answer":"17 percent for the first year","sources":["M1"]}' }]; return p; })();
      check('R14', 'Home with Pokee only: the answer is only in a meeting\'s file; Isaac gets the file whole and answers from it',
        pk.log.length >= 1 && an.log.length === 0 && /17 percent/.test(r.sent) && /FILE \\?"pricing\.md/.test(r.sent) && /17 percent for the first year/.test(r.out),
        { isaac_requests: pk.log.length, claude_requests: an.log.length, file_sent: /pricing\.md/.test(r.sent), fact_sent: /17 percent/.test(r.sent), out: r.out.slice(0, 160) }); }
    { const r = await (async () => { const p = home('r15', [
        { day: '2026-11-12', said: 'we decided the pilot starts with two teams in the Berlin office' },
        { day: '2026-12-03', said: 'we decided the pilot budget stays as planned' },
        { day: '2026-12-10', said: 'we decided the pilot review moves to January' }], 'What did we decide about the pilot in November?');
      pkReplies = [{ text: '{"answer":"two teams in Berlin","sources":["M1"]}' }]; return p; })();
      check('R15', 'Home with Pokee only, "in November": Isaac reads the November meeting; the December ones never leave the Mac',
        pk.log.length >= 1 && /Berlin office/.test(r.sent) && !/budget stays|review moves/.test(r.sent) && /two teams in Berlin/.test(r.out),
        { isaac_requests: pk.log.length, november_sent: /Berlin office/.test(r.sent), december_sent: /budget stays|review moves/.test(r.sent), out: r.out.slice(0, 160) }); }
  }
  reset();
  { const { e, cards } = engine({ lines: callOf(30), keys: { anthropic: '', pokee: 'p' }, files: [{ doc: 'pricing.md', text: 'The volume discount agreed with Northwind is 17 percent for the first year.' }] });
    pkReplies = [{ text: '{"answer":"17 percent"}' }];
    const r = await e.explain('a16', 'What volume discount did Northwind agree to?');
    const sent = pk.log.map((x) => bodyText(x.body)).join('\n');
    check('R16', 'in a call with Pokee only: the answer is only in the call\'s file; Isaac\'s request carries the file and the card shows the answer',
      r.ok && an.log.length === 0 && /17 percent for the first year/.test(sent) && cards.find((c) => c.field === 'answer')?.value === '17 percent', { reader: r.ok ? r.reader : r.why, file_sent: /17 percent for the first year/.test(sent), card: cards.find((c) => c.field === 'answer')?.value }); }

  // R17 (what the check of numbers does to the layout: tests/engine/ask-verify.ts)
  reset();
  { const { e, cards } = engine({ lines: callOf(20), keys: { anthropic: '', pokee: 'p' } });
    const laid = '**Dana** spoke first.\n\nTwo things came up:\n- The roadmap.\n- The next steps.';
    pkReplies = [{ text: JSON.stringify({ answer: laid }) }];
    await e.explain('a17', 'What came up?');
    const got = cards.at(-1)?.value, system = (pk.log[0]?.body.messages ?? []).map((m) => m.content).join('\n');
    check('R17', 'the reader is asked for paragraphs, lists and bold, and the card gets the answer laid out as it was written', got === laid && /\*\*bold\*\*/.test(system) && /empty line/.test(system), { got }); }

  // R18
  { const files = [{ doc: '/Volumes/plans/pricing.md', text: 'The volume discount is 17 percent.' }];
    const note = async (reply: object, f = files) => { reset(); const { e, cards } = engine({ lines: callOf(20), keys: { anthropic: '', pokee: 'p' }, files: f }); pkReplies = [{ text: JSON.stringify(reply) }]; await e.explain('a18', 'What discount?'); return cards.find((c) => c.field === 'files_note')?.value; };
    const used = await note({ answer: '17 percent', files: ['pricing.md'] }), unused = await note({ answer: 'Dana said nothing on it.' }), none = await note({ answer: 'x' }, []);
    check('R18', 'the card names the file an answer comes from, says when the attached file was not used, and says nothing with no file',
      used === 'From pricing.md' && unused === 'This answer does not use pricing.md' && none === undefined, { used, unused, none }); }

  // R12
  { const d = path.join(tmp, 'files'); fs.mkdirSync(d, { recursive: true });
    // a file as people save them: Windows line ends, two paragraphs that are word for word the same (a repeated clause), and runs of
    // blank lines; read whole, it must come back with every paragraph once where it was and no overlap doubled
    const paras = Array.from({ length: 60 }, (_, i) => i === 21 || i === 22 ? `Paragraph: ${'the same repeated clause about notice and renewal '.repeat(4).trim()}` : `Paragraph ${i}: ${'the clause about the service level and the penalty cap '.repeat(4).trim()}`);
    fs.writeFileSync(path.join(d, 'contract.md'), paras.map((p, i) => (i % 7 === 3 ? p + '\r\n\r\n\r\n\r\n' : p + '\r\n\r\n')).join(''));
    const mat = new MaterialsIndex(path.join(d, 'index.sqlite'), d); await mat.build([path.join(d, 'contract.md')]);
    const chunks = (mat.db.prepare('SELECT COUNT(*) AS n FROM chunks').get() as { n: number }).n;
    const whole = mat.fullTexts()[0]?.text ?? '';
    const norm = (t: string) => t.replace(/\r\n/g, '\n').split(/\n{2,}/).map((x) => x.trim()).filter(Boolean);
    const got = norm(whole), want = paras;
    check('R12', 'a file read whole is rebuilt from its chunks: every paragraph once, in order, the two identical ones both kept, no overlap doubled',
      chunks > 2 && got.length === want.length && got.every((p, i) => p === want[i]), { chunks, paragraphs: got.length, expected: want.length, first_wrong: got.findIndex((p, i) => p !== want[i]) }); }
} finally {
  an.srv.close(); await pk.close(); fs.rmSync(tmp, { recursive: true, force: true });
}
const all_pass = results.every((r) => r.status === 'PASS');
const out = process.argv[2]; if (out) fs.writeFileSync(out, JSON.stringify({ suite: 'ask-readers', all_pass, results }, null, 1));
console.log(all_pass ? 'ALL PASS' : 'FAIL'); process.exit(all_pass ? 0 : 1);
