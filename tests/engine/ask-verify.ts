// The Ask check is the same in every language: the readers are told to write numbers and dates in digits, a number that is not in
// what was read drops its sentence in any script, and names come from no language's word list.
import { filterText, DIGITS_RULE } from '../../engine/src/answer/verify.ts';
import { addressedName, contentWords } from '../../engine/src/text/words.ts';
import fs from 'node:fs';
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
checks.name_latin = addressedName('Anna, could you send the deck?', new Set()) === 'anna';
checks.name_greek = addressedName('Μαρία, μπορείς να στείλεις;', new Set()) === 'μαρία';
checks.name_owner_skipped = addressedName('Alex, what do you think?', new Set(['alex'])) === null;
checks.words_counted_any_script = contentWords('Das ist gut') === 3 && contentWords('это хорошо') === 2;
const pass = Object.values(checks).every(Boolean);
fs.writeFileSync(out, JSON.stringify({ suite: "ask-verify", all_pass: pass, checks }, null, 1));
console.log(JSON.stringify(checks)); console.log(`ASK-VERIFY ${pass}`);
process.exit(pass ? 0 : 1);
