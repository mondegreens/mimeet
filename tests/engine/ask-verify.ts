// The Ask check is the same in every language: the readers are told to write numbers and dates in digits, a number that is not in
// what was read drops its sentence in any script and any notation, a day is held by that day only and a number in a name by that
// name, and names come from no language's word list.
import '../persona.mts';
import { checkAnswer, DIGITS_RULE, inWordsOf, WORDS_INSTR } from '../../engine/src/answer/verify.ts';
import { addressedName, contentWords } from '../../engine/src/text/words.ts';
import { localDay } from '../../engine/src/text/local-day.ts';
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
const texts = (...read: string[]) => ({ texts: read, names: [] });
const checks: Record<string, boolean> = {};
const read = ['The budget is 42 000 euros, signed on 2026-12-18.'];
for (const [lang, ok, bad] of [
  ['de', 'Das Budget beträgt 42 000 Euro.', 'Das Budget beträgt 45 000 Euro.'],
  ['ja', '予算は４２０００ユーロです。', '予算は４５０００ユーロです。'],
  ['ar', 'الميزانية ٤٢٠٠٠ يورو.', 'الميزانية ٤٥٠٠٠ يورو.'],
  ['hi', 'बजट ४२००० यूरो है।', 'बजट ४५००० यूरो है।'],
] as const) {
  checks[`${lang}_read_number_kept`] = (await checkAnswer(ok, texts(...read))).text === ok;
  checks[`${lang}_invented_number_dropped`] = (await checkAnswer(`${bad} Signed.`, texts(...read))).text === 'Signed.';
}
const ask = fs.readFileSync(new URL('../../engine/src/tiers/ask.ts', import.meta.url), 'utf8');
const seam = fs.readFileSync(new URL('../../engine/src/answer/seam.ts', import.meta.url), 'utf8');
checks.readers_told_digits = /digits/.test(DIGITS_RULE) && /INSTR = '.*' \+ LAYOUT_RULE \+ DIGITS_RULE/.test(ask) && (seam.match(/' \+ LAYOUT_RULE \+ DIGITS_RULE/g) ?? []).length >= 3;
// a laid-out answer stays laid out: a dropped sentence takes nothing else with it, and a list's own numbers are not claims
const laid = '**Budget**\n\n1. It is 42 000 euros.\n2. It costs 77 a month. Signed.\n3. A fine of 99.';
checks.layout_kept = (await checkAnswer(laid, texts(...read))).text === '**Budget**\n\n1. It is 42 000 euros.\n2. Signed.';
// an answer with nothing left shows its words, with only the numbers that were not read blanked, in any script
checks.blank_only_what_was_not_read = (await checkAnswer('It costs 42 000 euros, or ٩٩ a month.', texts(...read))).text === 'It costs 42 000 euros, or … a month.';
checks.blank_a_date_whole = (await checkAnswer('Signed on 2026-11-30.', texts(...read))).text === 'Signed on ….';

type Sent = { texts?: string[]; names?: string[][] };
/** What one passage sends: its text, with the meeting's date and name beside it. */
const meeting = (text: string, o: { date?: string; names?: string[][] } = {}): Sent => ({ texts: [o.date ?? '2026-12-05', text], names: o.names ?? [['Pricing call']] });
const said = (...t: string[]): Sent => ({ texts: t });
const TRUE_ONES: [string, string, Sent][] = [
  // the meeting's day, however the answer writes it
  ['day_iso', 'On 2026-12-05 it stayed.', meeting('It stays.')], ['day_dotted', 'Am 05.12.2026 blieb es.', meeting('Es bleibt.')], ['day_slashed', 'On 12/5/2026 it stayed.', meeting('It stays.')],
  ['day_en', 'On December 5, 2026 it stayed.', meeting('It stays.')], ['day_en_ordinal', 'On the 5th of December it stayed.', meeting('It stays.')], ['day_ru', '5 декабря всё осталось.', meeting('Всё остаётся.')],
  ['day_de', 'Am 5. Dezember blieb es.', meeting('Es bleibt.')], ['day_es', 'El 5 de diciembre quedó igual.', meeting('Queda igual.')], ['day_ja', '2026年12月5日に決めた。', meeting('決めた。')],
  ['day_ko', '12월 5일에 정했다.', meeting('정했다.')], ['day_ar', 'في ٥ ديسمبر بقي كما هو.', meeting('بقي')], ['day_hi', '5 दिसंबर को तय हुआ।', meeting('तय')], ['day_fa', '۵ دسامبر تصمیم گرفته شد.', meeting('تصمیم')],
  ['day_vi', 'Ngày 5 tháng 12 đã chốt.', meeting('Chốt.')], ['day_th', 'ตกลงวันที่ 5 ธันวาคม', meeting('ตกลง')], ['day_short', 'Agreed on 12/5.', meeting('Agreed.')], ['month_of_year', 'Agreed in 2026-12.', meeting('Agreed.')],
  // a day said in the meeting, written by the reader as its instructions ask
  ['said_day_to_iso', 'She sends it by 2026-12-10.', meeting('I send it by December 10.')], ['said_day_ru_to_iso', 'Срок 2026-12-10.', meeting('Пришлю 10 декабря.')], ['said_next_year', 'She sends it by 2027-01-10.', meeting('I send it by January 10.', { date: '2026-12-18' })],
  ['said_the_10th', 'She sends it by 2026-12-10.', meeting('I send it on the 10th.')], ['said_short_day', 'She sends it by 2026-12-10.', meeting('I send it by 12/10.')], ['read_dotted_day', 'It was on December 5.', said('am 05.12.2026')], ['day_range', 'They met on December 5-7.', said('from 2026-12-05 to 2026-12-07')],
  // times
  ['time_zero', 'It starts at 9:30.', said('It starts at 09:30.')], ['time_full_hour', 'It starts at 3.', said('It starts at 15:00.')], ['time_to_24h', 'It starts at 15:00.', said('It starts at 3 pm.')], ['time_ja', '9時30分に始まる。', said('09:30に始まる')], ['line_time', 'Dana asked it at 10:05.', said('10:05:41', 'Is it done?')],
  // names
  ['speaker', 'Speaker 2 said so.', { texts: ['It stays.'], names: [['Speaker 2']] }], ['file', 'See offer-v3.pdf.', { texts: ['It stays.'], names: [['files/offer-v3.pdf', 'files/offer-v3.pdf#p7']] }],
  ['file_page_own_words', 'Смотри offer-v3.pdf, стр. 7.', { texts: ['It stays.'], names: [['files/offer-v3.pdf', 'files/offer-v3.pdf#p7']] }], ['meeting_part_of_name', 'In Sprint 14 it stayed.', meeting('It stays.', { names: [['Sprint 14 planning']] })], ['meeting_year', 'The budget for 2027 stays.', meeting('It stays.', { names: [['Budget 2027']] })],
  // the same number in another notation
  ['de_thousands', 'It is 1200.', said('1.200 Euro')], ['de_millions', 'It is 1200000.', said('1.200.000 Euro')], ['de_decimals', 'It is 1200.50.', said('1.200,50 Euro')], ['ru_thousands', 'It is 1200000.50.', said('1 200 000,50 ₽')], ['swiss', 'It is 1200.', said("1'200 CHF")],
  ['indian', 'It is 1200000.', said('12,00,000')], ['no_break_space', 'It is 1200.', said('1\u00a0200')], ['trailing_zero', 'It is 3.5.', said('3.50')], ['arabic_thousands', 'It is 1200.', said('١٬٢٠٠')], ['arabic_decimals', 'It is 3.5.', said('٣٫٥')], ['fullwidth', 'It is 42000.', said('４２，０００円')],
  ['decimal', 'It costs $3.5 a seat.', said('It costs $3.5 a seat')], ['version', 'It runs 1.10.2.', said('version 1.10.2')], ['list', 'It is room 20.', said('rooms 10,20,30')],
  // numbers side by side
  ['neighbours', 'Basic costs 1200.', said('Basic 1200 1500')], ['neighbours_across_lines', 'Basic costs 1200.', said('Basic 1200\n1500 Pro')], ['neighbours_in_answer', 'In 2026 12 people were on the team.', said('In 2026 the team had 12 people.')], ['table_of_hundreds', 'Pro has 300 seats.', said('Seats 20 150 300')],
  ['phone_joined', 'Call 5550123.', said('Call 555 01 23.')], ['phone_split', 'Call 555-01-23.', said('Call 5550123.')], ['phone_plus', 'Call +1 555 012 3456.', said('Call +1 (555) 012-3456.')],
];
const INVENTED: [string, string, Sent][] = [
  ['day', 'It has 5 seats.', meeting('It stays.')], ['month', 'It has 12 seats.', meeting('It stays.')], ['beside_the_day', 'On December 5 they took 12 seats.', meeting('It stays.')],
  ['other_day_iso', 'On 2026-12-06 it stayed.', meeting('It stays.')], ['other_day_en', 'On December 6 it stayed.', meeting('It stays.')], ['other_day_ja', '12月6日に決めた。', meeting('決めた。')], ['other_month', 'On November 5 it stayed.', meeting('It stays.')], ['other_day_of_loose_numbers', 'It is on 2026-10-07.', meeting('We have 10 rooms and 7 people.')], 
  ['minutes', 'It has 30 seats.', said('It starts at 09:30.')], ['line_time', 'It has 41 seats.', said('10:05:41', 'Is it done?')], ['other_time', 'It starts at 10:30.', said('It starts at 09:30.')],
  ['speaker', 'It has 2 seats.', { texts: ['It stays.'], names: [['Speaker 2']] }], ['file', 'It costs 3 euros.', { texts: ['It stays.'], names: [['offer-v3.pdf', 'offer-v3.pdf#p7']] }], ['page', 'It costs 7 euros.', { texts: ['It stays.'], names: [['offer-v3.pdf', 'offer-v3.pdf#p7']] }], ['meeting_name', 'It takes 14 days.', meeting('It stays.', { names: [['Sprint 14 planning']] })],
  ['other', 'It costs 99.', said('It costs 42.')], ['other_arabic', 'It costs ٩٩.', said('It costs 42.')], ['joined', 'It costs 12001500.', said('Basic 1200 1500')], ['part_of_number', 'It costs 42.', said('42 000 euros')], ['part_no_break_space', 'It costs 42.', said('42\u00a0500 euros')], ['part_comma', 'It costs 42.', said('42,500 euros')],
  ['decimals', 'It grew 5 times.', said('It grew 0.5 percent.')], ['two_read_apart', 'It costs 12 300 euros.', said('12 people came. There are 300 seats.')], ['name_cut_short', 'In Sprint 14 it stayed.', meeting('It stays.', { names: [['Sprint 1']] })], ['zeros', 'It costs 420.', said('It costs 42.')],
];
for (const [name, answer, r] of TRUE_ONES) checks[`true_${name}`] = (await checkAnswer(answer, { texts: [], names: [], ...r })).text === answer;
for (const [name, answer, r] of INVENTED) checks[`invented_${name}`] = (await checkAnswer(`${answer} Done.`, { texts: [], names: [], ...r })).text === 'Done.';
// a number said in words is held by those words, quoted by the reader; a quote nobody said holds nothing, nor does a malformed one
const words = texts('We need three  engineers, twelve percent more.', 'Пришлю в следующую пятницу.');
checks.words_kept = (await checkAnswer('They need 3 engineers.', words, [{ number: '3', source: 'Three engineers' }])).text === 'They need 3 engineers.';
checks.words_day_kept = (await checkAnswer('Срок 2026-12-25.', words, [{ number: '2026-12-25', source: 'в следующую пятницу' }])).text === 'Срок 2026-12-25.';
checks.words_not_said_dropped = (await checkAnswer('They need 4 engineers. Done.', words, [{ number: '4', source: 'four engineers' }])).text === 'Done.';
checks.words_other_number_dropped = (await checkAnswer('They need 5 engineers. Done.', words, [{ number: '3', source: 'three engineers' }])).text === 'Done.';
checks.words_malformed_ignored = inWordsOf([null, 7, 'x', {}, { number: 'three', source: 'three' }, { number: 3 }, { number: 3, source: 'three' }, { number: '3', source: 'x'.repeat(1000) }]).length === 1 && inWordsOf('no').length === 0;
checks.words_digits_are_no_words = (await checkAnswer('It has 18 seats. Done.', texts('Signed on 2026-11-18.'), [{ number: '18', source: '2026-11-18' }])).text === 'Done.';
// before anything is removed the reader is asked once for the words behind it, and only then
{ const asked: string[][] = []; const answers = (list: { number: string; source: string }[]) => async (numbers: string[]) => { asked.push(numbers); return list; };
  const full = 'They need 3 engineers. It costs 77 euros.';
  checks.asked_words_kept = (await checkAnswer(full, words, [], answers([{ number: '3', source: 'three engineers' }]))).text === 'They need 3 engineers.';
  checks.asked_once_for_what_is_not_held = JSON.stringify(asked) === JSON.stringify([['3', '77']]);
  checks.asked_words_must_be_read = (await checkAnswer('They need 4 engineers. Done.', words, [], answers([{ number: '4', source: 'four engineers' }]))).text === 'Done.';
  asked.length = 0; await checkAnswer('They need 3 engineers.', words, [{ number: '3', source: 'three engineers' }], answers([])); checks.not_asked_when_all_is_held = asked.length === 0; }
// a year the reader guessed is taken out and the day stays; the nearest year, a year said and a year read stay
const meetingRead = (t: string) => ({ texts: ['2026-12-05', t], names: [['Pricing call']] });
const december = { texts: ['2026-12-15', 'We meet on the fifth of January at half past three.'], names: [] }, fifth = (number: string) => [{ number, source: 'the fifth of January' }];
for (const [name, written, shown] of [['iso', '2026-01-05', '01-05'], ['iso_next', '2027-01-05', '2027-01-05'], ['dotted', '05.01.2026', '05.01.'], ['slashed', '01/05/2026', '01/05'], ['en', 'January 5, 2026', 'January 5, …'], ['en_next', '5 January 2027', '5 January 2027'],
  ['ru', '5 января 2026 года', '5 января … года'], ['ja', '2026年1月5日', '…年1月5日'], ['ja_next', '2027年1月5日', '2027年1月5日'], ['hi', '**5 जनवरी 2026**', '**5 जनवरी …**'], ['tr', '5 Ocak 2026', '5 Ocak …'], ['ar', '5 يناير 2026', '5 يناير …']] as const)
  checks[`year_${name}`] = (await checkAnswer(`→ ${written} ok.`, december, fifth(written))).text === `→ ${shown} ok.`;
checks.year_of_a_read_day_corrected = (await checkAnswer('On 2025-12-05 it stayed. Done.', meetingRead('It stays.'))).text === 'On 12-05 it stayed. Done.';
checks.year_said = (await checkAnswer('It began on 5 January 2024.', texts('2026-12-15', 'It began on 5 January 2024.'))).text === 'It began on 5 January 2024.';
checks.year_beside_an_unread_day_dropped = (await checkAnswer('It began on 2026-03-07. Done.', december)).text === 'Done.';
// bold marks inside a date or beside a number change nothing
checks.bold_inside_a_date = (await checkAnswer('**12**月**5**日に決めた。', { texts: ['2026-12-05', '決めた。'], names: [] })).text === '**12**月**5**日に決めた。';
checks.bold_number_blanked = (await checkAnswer('**77** seats.', texts('It stays.'))).text === '**…** seats.';
// a long text costs no long stop of the process it runs in, whatever its digits look like
{ const slow: Record<string, number> = {};
  for (const [name, t] of [['prose', 'The plan costs 1 200 euros on 2026-12-05 at 09:30. '.repeat(16_000)], ['days', 'On 7 of the 11 lines, 7 more by 7 May. '.repeat(20_000)], ['digits', '1'.repeat(200_000)], ['groups', '123 '.repeat(50_000)], ['ones', '1 '.repeat(100_000)], ['commas', '1,'.repeat(100_000)], ['colons', '1:'.repeat(100_000)], ['brackets', '1('.repeat(100_000)]] as const) {
    const at = performance.now(); await checkAnswer('On December 6 it is 1201 or 2026-11-07.', texts(t)); slow[name] = Math.round(performance.now() - at); }
  console.log(`ms: ${JSON.stringify(slow)}`); checks.long_texts_in_time = Object.values(slow).every((ms) => ms < 1000); }
// what the reader is sent beside a passage's text is read too: the answer names the meeting, its date, the file and the place in it
// (a mock reader returns the answer we wrote)
let reply = '', wordsReply = '{"in_words":[]}'; const sent: string[] = [];
const an = await anthropicMock(AN_PORT, (b) => { const all = JSON.stringify(b); sent.push(all); return { text: all.includes(JSON.stringify(WORDS_INSTR).slice(1, 80)) ? wordsReply : reply }; });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-ask-verify-'));
try {
  const said = { id: 'P1', text: 'Anna said the starter plan stays as it is.', kind: 'said' as const, who: 'Anna', meeting: 'Pricing call', date: '2026-11-18', dir: '/meetings/pricing' };
  const piece = { doc: 'offer-v3.pdf', locator: 'page 7', text: 'The annual contract gets a discount.' };
  const named = 'In the Pricing call on 2026-11-18, Anna said the starter plan stays as it is.', placed = 'The annual contract gets a discount (offer-v3.pdf, page 7).', invented = 'My discount is 15 percent.';
  const home = async (answer: string) => { reply = JSON.stringify({ answer, sources: ['P1'] });
    const a = await answerOverContext('What did Anna say about the plans?', [said, { ...said, id: 'P2', kind: 'file' as const, who: '', text: piece.text, file: piece.doc, locator: piece.locator }], { key: 'test-key' });
    return 'answer' in a ? a.answer : a.failed; };
  checks.home_meeting_date_kept = await home(named) === named;
  checks.home_file_and_place_kept = await home(placed) === placed;
  checks.home_invented_number_dropped = !(await home(invented)).includes('15');
  checks.home_invented_day_number_dropped = await home('Anna said it stays as it is. It has 18 seats.') === 'Anna said it stays as it is.';
  const wordy = { answer: 'Anna said it stays for 12 months.', in_words: [{ number: '12', source: 'as it is' }] }, wordySources = { ...wordy, sources: ['P1'] };
  reply = JSON.stringify(wordySources);
  { const a = await answerOverContext('How long?', [said], { key: 'test-key' }); checks.home_quoted_words_kept = 'answer' in a && a.answer === wordy.answer && !('inWords' in a); }
  // the reader forgot the words: it is asked once, over the same passages, and the sentence stays
  { const forgot = 'Anna said it stays for 12 months.'; wordsReply = JSON.stringify({ in_words: [{ number: '12', source: 'as it is' }] }); sent.length = 0;
    checks.home_asked_words_kept = await home(forgot) === forgot && sent.length === 2 && sent[1]!.includes('starter plan stays') && sent[1]!.includes(forgot);
    wordsReply = JSON.stringify({ in_words: [{ number: '12', source: null }] }); checks.home_asked_null_dropped = await home(`${forgot} Done.`) === 'Done.';
    wordsReply = '{"in_words":[]}'; }
  checks.home_passage_id_is_no_number = await home('Anna said it stays as it is (P1).') === 'Anna said it stays as it is (P1).';
  const ledger = new SpendLedger(path.join(tmp, 'spend.sqlite'), path.resolve(import.meta.dirname, '../../config/prices.json'));
  const inCall = async (answer: string, files: { doc: string; text: string }[] = [], in_words: unknown[] = []) => { reply = JSON.stringify({ answer, in_words }); const cards: Record<string, unknown>[] = [];
    const e = new AskEngine({ keys: { anthropic: 'k', pokee: '' }, ledger, callId: 'ask-verify', frozenSystem: 'No brief.', lines: () => [{ t: Date.parse('2026-12-17T10:00:00Z'), who: 'Dana', text: 'What did we agree on the plans?' }],
      files: () => files, snippets: async () => [piece], earlier: async () => ({ passages: [said], complete: true }), emit: (_n, a) => { cards.push(a); } });
    await e.explain('v1', 'What did we agree on the plans?');
    return String(cards.find((c) => c.field === 'answer')?.value); };
  checks.call_earlier_meeting_date_kept = await inCall(named) === named;
  checks.call_file_piece_and_place_kept = await inCall(placed) === placed;
  checks.call_whole_file_name_kept = await inCall('The annual contract gets a discount (offer-v3.pdf).', [{ doc: piece.doc, text: piece.text }]) === 'The annual contract gets a discount (offer-v3.pdf).';
  checks.call_invented_number_dropped = !(await inCall(invented)).includes('15');
  checks.call_quoted_words_kept = await inCall(wordy.answer, [], wordy.in_words) === wordy.answer;
  { const forgot = 'Anna said it stays for 12 months.'; wordsReply = JSON.stringify({ in_words: [{ number: '12', source: 'as it is' }] }); sent.length = 0;
    checks.call_asked_words_kept = await inCall(forgot) === forgot && sent.length === 2 && sent[1]!.includes('starter plan stays'); wordsReply = '{"in_words":[]}';
    checks.call_reader_knows_the_day = sent[0]!.includes(`TODAY: ${localDay(new Date().toISOString())}`); }
  // the times of the call's lines are the person's own: 10:00 UTC is 4 in the morning in Chicago
  { const zone = process.env.TZ; process.env.TZ = 'America/Chicago'; sent.length = 0;
    checks.call_local_time_kept = await inCall('Dana asked it at 04:00:00.') === 'Dana asked it at 04:00:00.' && sent[0]!.includes('04:00:00 Dana: ');
    checks.call_utc_time_dropped = await inCall('Dana asked it at 10:00:00. Done.') === 'Done.';
    if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; }
  checks.call_invented_day_number_dropped = await inCall('Anna said it stays as it is. It has 18 seats.') === 'Anna said it stays as it is.';
} finally { an.srv.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
checks.name_latin = addressedName('Anna, could you send the deck?', new Set()) === 'anna';
checks.name_greek = addressedName('Μαρία, μπορείς να στείλεις;', new Set()) === 'μαρία';
checks.name_owner_skipped = addressedName('Alex, what do you think?', new Set(['alex'])) === null;
checks.words_counted_any_script = contentWords('Das ist gut') === 3 && contentWords('это хорошо') === 2;
const pass = Object.values(checks).every(Boolean);
fs.writeFileSync(out, JSON.stringify({ suite: "ask-verify", all_pass: pass, checks }, null, 1));
console.log(JSON.stringify(checks)); console.log(`ASK-VERIFY ${pass}`);
process.exit(pass ? 0 : 1);
