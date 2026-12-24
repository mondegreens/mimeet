// The Ask check is the same in every language: the readers are told to write numbers and dates in digits, a number that is not in
// what was read drops its sentence in any script, and names come from no language's word list.
import '../persona.mts';
import { filterText, DIGITS_RULE } from '../../engine/src/answer/verify.ts';
import { addressedName, contentWords } from '../../engine/src/text/words.ts';
import { anthropicMock } from './anthropic-mock.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const AN_PORT = 19381;
process.env.MC_ANTHROPIC_URL = `http://127.0.0.1:${AN_PORT}`;
const { answerOverContext } = await import('../../engine/src/answer/seam.ts');
const { AskEngine } = await import('../../engine/src/tiers/ask.ts');
const { SpendLedger } = await import('../../engine/src/models/spend.ts');
const out = process.argv[process.argv.length - 1]!;
const ctx = (read: string[]) => ({ briefClients: [], allowedNumbersText: read, strictNumbersText: read, passedCardIds: [], allowedCommitmentCards: [] });
const checks: Record<string, boolean> = {};
const read = ['The budget is 42 000 euros, signed on 2026-12-18.'];
for (const [lang, ok, bad] of [
  ['de', 'Das Budget beträgt 42 000 Euro.', 'Das Budget beträgt 45 000 Euro.'],
  ['ja', '予算は４２０００ユーロです。', '予算は４５０００ユーロです。'],
  ['ar', 'الميزانية ٤٢٠٠٠ يورو.', 'الميزانية ٤٥٠٠٠ يورو.'],
  ['hi', 'बजट ४२००० यूरो है।', 'बजट ४५००० यूरो है।'],
] as const) {
  checks[`${lang}_read_number_kept`] = filterText(ok, ctx(read)).text === ok;
  checks[`${lang}_invented_number_dropped`] = filterText(`${bad} Signed.`, ctx(read)).removed.length > 0;
}
const ask = fs.readFileSync(new URL('../../engine/src/tiers/ask.ts', import.meta.url), 'utf8');
const seam = fs.readFileSync(new URL('../../engine/src/answer/seam.ts', import.meta.url), 'utf8');
checks.readers_told_digits = /digits/.test(DIGITS_RULE) && /INSTR = '.*' \+ LAYOUT_RULE \+ DIGITS_RULE/.test(ask) && (seam.match(/' \+ LAYOUT_RULE \+ DIGITS_RULE/g) ?? []).length >= 3;
// a laid-out answer stays laid out: a dropped sentence takes nothing else with it, and a list's own numbers are not claims
const laid = '**Budget**\n\n1. It is 42 000 euros.\n2. It costs 77 a month. Signed.\n3. A fine of 99.';
checks.layout_kept = filterText(laid, ctx(read)).text === '**Budget**\n\n1. It is 42 000 euros.\n2. Signed.';
checks.decimal_read_is_kept = filterText('It costs $3.5 a seat. Signed 77 times.', ctx(['It costs $3.5 a seat'])).text === 'It costs $3.5 a seat.';
// numbers side by side are each their own: a space joins digits only as a thousands separator, never across a line; the two
// written together are a number nobody wrote
checks.neighbours_read_apart = filterText('Basic costs 1200.', ctx(['Basic 1200 1500'])).text === 'Basic costs 1200.';
checks.neighbours_apart_across_lines = filterText('Basic costs 1200.', ctx(['Basic 1200\n1500 Pro'])).text === 'Basic costs 1200.';
checks.neighbours_apart_in_answer = filterText('In 2026 12 people were on the team.', ctx(['In 2026 the team had 12 people.'])).text === 'In 2026 12 people were on the team.';
checks.neighbours_joined_dropped = filterText('It costs 12001500. Signed.', ctx(['Basic 1200 1500'])).removed.join() === 'number:12001500';
checks.part_of_number_dropped = filterText('The budget is 42 euros. Signed.', ctx(read)).removed.join() === 'number:42';
// a leading zero is not part of the number: a date or a time read with one is the same day and hour without it
checks.zero_date_kept = filterText('The launch is on December 5.', ctx(['The launch is on 2026-12-05.'])).text === 'The launch is on December 5.';
checks.zero_time_kept = filterText('The review starts at 9:30.', ctx(['The review starts at 09:30.'])).text === 'The review starts at 9:30.';
checks.zero_before_point_stays = filterText('It grew 5 times. Signed.', ctx(['It grew 0.5 percent.'])).removed.join() === 'number:5';
// what the reader is sent beside a passage's text is read too: the answer names the meeting, its date, the file and the place in it
// (a mock reader returns the answer we wrote)
let reply = '';
const an = await anthropicMock(AN_PORT, () => ({ text: reply }));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-ask-verify-'));
try {
  const said = { id: 'P1', text: 'Anna said the starter plan stays as it is.', kind: 'said' as const, who: 'Anna', meeting: 'Pricing call', date: '2026-11-18', dir: '/meetings/pricing' };
  const piece = { doc: 'offer-v3.pdf', locator: 'page 7', text: 'The annual contract gets a discount.' };
  const named = 'In the Pricing call on 2026-11-18, Anna said the starter plan stays as it is.', placed = 'The annual contract gets a discount (offer-v3.pdf, page 7).', invented = 'The discount is 15 percent.';
  const home = async (answer: string) => { reply = JSON.stringify({ answer, sources: ['P1'] });
    const a = await answerOverContext('What did Anna say about the plans?', [said, { ...said, id: 'P2', kind: 'file' as const, who: '', text: piece.text, file: piece.doc, locator: piece.locator }], { key: 'test-key' });
    return 'answer' in a ? a.answer : a.failed; };
  checks.home_meeting_date_kept = await home(named) === named;
  checks.home_file_and_place_kept = await home(placed) === placed;
  checks.home_invented_number_dropped = !(await home(invented)).includes('15');
  const ledger = new SpendLedger(path.join(tmp, 'spend.sqlite'), path.resolve(import.meta.dirname, '../../config/prices.json'));
  const inCall = async (answer: string, files: { doc: string; text: string }[] = []) => { reply = JSON.stringify({ answer }); const cards: Record<string, unknown>[] = [];
    const e = new AskEngine({ keys: { anthropic: 'k', pokee: '' }, ledger, callId: 'ask-verify', frozenSystem: 'No brief.', lines: () => [{ t: Date.parse('2026-12-17T10:00:00Z'), who: 'Dana', text: 'What did we agree on the plans?' }],
      files: () => files, snippets: async () => [piece], earlier: async () => ({ passages: [said], complete: true }), filter: { briefText: '', briefClients: [] }, emit: (_n, a) => { cards.push(a); } });
    await e.explain('v1', 'What did we agree on the plans?');
    return String(cards.find((c) => c.field === 'answer')?.value); };
  checks.call_earlier_meeting_date_kept = await inCall(named) === named;
  checks.call_file_piece_and_place_kept = await inCall(placed) === placed;
  checks.call_whole_file_name_kept = await inCall('The annual contract gets a discount (offer-v3.pdf).', [{ doc: piece.doc, text: piece.text }]) === 'The annual contract gets a discount (offer-v3.pdf).';
  checks.call_invented_number_dropped = !(await inCall(invented)).includes('15');
} finally { an.srv.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
checks.name_latin = addressedName('Anna, could you send the deck?', new Set()) === 'anna';
checks.name_greek = addressedName('Μαρία, μπορείς να στείλεις;', new Set()) === 'μαρία';
checks.name_owner_skipped = addressedName('Alex, what do you think?', new Set(['alex'])) === null;
checks.words_counted_any_script = contentWords('Das ist gut') === 3 && contentWords('это хорошо') === 2;
const pass = Object.values(checks).every(Boolean);
fs.writeFileSync(out, JSON.stringify({ suite: "ask-verify", all_pass: pass, checks }, null, 1));
console.log(JSON.stringify(checks)); console.log(`ASK-VERIFY ${pass}`);
process.exit(pass ? 0 : 1);
