// Ask over earlier meetings on this Mac (engine/src/recall/library.ts reading engine/src/after/ask.ts's question rules), no model
// call, the real on-device embedder. A small archive with two people called Anna, promises by the person and by others, two months; the
// question's month and person narrow it, each passage carries its meeting and date. Every language alike: the same
// questions in Ukrainian, German and Japanese find what the English ones find. Usage: node --experimental-strip-types tests/engine/ask.ts <out.json>
import '../persona.mts';   // the test owner (tests/persona.mts)
// the person's languages, as the Mac and config.json would give them (text/locale.ts personLocales)
process.env.MC_LOCALES = 'en,ru,uk,de,ja';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isQuestion, window as win } from '../../engine/src/after/ask.ts';
import { Library } from '../../engine/src/recall/library.ts';
import type { Reading } from '../../engine/src/recall/question.ts';
import { E5Embedder } from '../../engine/src/models/embedder.ts';

const out = process.argv[2] ?? 'ask.json';
const R: Record<string, { pass: boolean; [k: string]: unknown }> = {};
const rule = (k: string, pass: boolean, d: object = {}) => { R[k] = { pass, ...d }; console.log(k, pass ? 'PASS' : 'FAIL', JSON.stringify(d).slice(0, 400)); };
const MEET = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-ask-'));
const meeting = (name: string, date: string, title: string, people: string[], after: object, said: [string, string][] = []) => {
  const d = path.join(MEET, `${date}T15-00-00-zoom-${name}`); fs.mkdirSync(path.join(d, 'live'), { recursive: true });
  fs.writeFileSync(path.join(d, 'call.json'), JSON.stringify({ call_id: name, started_at: `${date}T15:00:00Z` }));
  fs.writeFileSync(path.join(d, 'setup.json'), JSON.stringify({ title, people: people.map((n) => ({ name: n })) }));
  fs.writeFileSync(path.join(d, 'after.json'), JSON.stringify(after));
  fs.writeFileSync(path.join(d, 'live', 'transcript.jsonl'), said.map(([who, text], i) => JSON.stringify({ kind: 'final', seg_id: `s${i}`, who, text })).join('\n') + '\n');
};
meeting('mark-oct', '2026-10-14', 'Export fix with Mark', ['Mark'], { summary: 'The export bug and the release.', decisions: ['Ship the export fix in the next release'],
  actions: [{ who: 'Alex', what: 'Send Mark the export test plan', when: 'Friday' }, { who: 'Mark', what: 'Review the API limits', when: null }] },
  [['Mark', 'When can you send the test plan for the export?'], ['Alex', 'I will send you the export test plan by Friday.']]);
meeting('anna-bank-oct', '2026-10-21', 'Budget with Anna (Bank)', ['Anna'], { summary: 'Bank budget.', decisions: ['Budget stays flat'], actions: [{ who: 'Alex', what: 'Share the cost model with Anna', when: 'next week' }] });
meeting('mark-nov', '2026-11-18', 'Mark: roadmap', ['Mark'], { summary: 'Roadmap.', decisions: [], actions: [{ who: 'Alex', what: 'Draft the Q1 roadmap for Mark', when: 'December 1' }] });
meeting('priya-oct', '2026-10-28', 'Cutover with Priya', ['Priya'], { summary: 'Cutover date.', decisions: ['Cutover on 9 December'], actions: [{ who: 'Priya', what: 'Share the freeze window', when: null }] });
// meetings held in other languages: their words are found by the same search (Japanese has no spaces between words)
meeting('olena-uk', '2026-10-09', 'Бюджет з Оленою', ['Олена'], { summary: 'Бюджет на зиму.', decisions: ['Бюджет на сервери зменшити на десять відсотків'], actions: [{ who: 'Alex', what: 'Надіслати Олені звіт про сервери', when: 'п’ятниця' }] });
meeting('jonas-de', '2026-10-16', 'Haushalt mit Jonas', ['Jonas'], { summary: 'Haushaltsplanung.', decisions: ['Die Serverkosten werden halbiert'], actions: [{ who: 'Alex', what: 'Jonas den Lieferantenvertrag schicken', when: null }] });
meeting('yuki-ja', '2026-10-23', '由紀と予算', ['由紀'], { summary: '来年の予算。', decisions: ['サーバーの予算を半分に減らす'], actions: [{ who: 'Alex', what: '由紀に契約書を送る', when: null }] });

// a question is told by its question mark in any script; a sentence without one is a meeting to prepare, in every language alike
rule('Q1_questions_and_meetings_told_apart', ['what did I promise Mark in October?', 'Що я обіцяв Анні?', 'Was habe ich Anna versprochen?', 'アンナに何を約束しましたか？', 'ما الذي وعدت به؟'].every(isQuestion)
  && !['Thursday 3 pm with Anna from the Fund', 'tomorrow at 10 with Mark about the roadmap', 'у четвер о 15:00 з Анною', 'Donnerstag 15 Uhr mit Anna'].some(isQuestion));
const w = win('what did I promise Mark in October?', '2026-11-28T09:00');
rule('Q2_month_window', w?.from === '2026-10-01' && w?.to === '2026-10-31', { w });
// "may" the verb and Russian words that start like май ("мама", "машина") are not a month: a false window hides every other meeting
const notMonth = ['what may we promise the client?', 'may I see what Anna sent', 'мама сказала про бюджет', 'что с машиной решили'].map((q) => ({ q, w: win(q, '2026-11-28T09:00') }));
// a short month name counts as written beside a number or as the question's last word ("в мае", a case form of a three-letter name, is
// left to the model: read on this Mac it would also find "мае" in other words)
const isMay = ['what did Anna say in May?', 'decisions from may 2026', 'встреча 5 мая', 'Entscheidungen vom 5. Mai'].map((q) => ({ q, w: win(q, '2026-11-28T09:00') }));
rule('Q2b_may_only_when_it_is_the_month', notMonth.every((x) => x.w === null) && isMay.every((x) => x.w?.from === '2026-05-01'), { notMonth, isMay });
// the same window in every language: a month by its name in any form, and "last week", "last month", "yesterday"
const langs = [
  ['Що ми вирішили в жовтні?', '2026-10-01', '2026-10-31'], ['Was haben wir im Oktober entschieden?', '2026-10-01', '2026-10-31'], ['10月に何を決めましたか？', '2026-10-01', '2026-10-31'],
  ['Що ми вирішили минулого тижня?', '2026-11-16', '2026-11-22'], ['Was haben wir letzte Woche entschieden?', '2026-11-16', '2026-11-22'], ['先週何を決めましたか？', '2026-11-16', '2026-11-22'],
  ['Що ми вирішили минулого місяця?', '2026-10-01', '2026-10-31'], ['Was haben wir letzten Monat entschieden?', '2026-10-01', '2026-10-31'], ['先月何を決めましたか？', '2026-10-01', '2026-10-31'],
  ['Що сказала Анна учора?', '2026-11-27', '2026-11-27'], ['Was hat Anna gestern gesagt?', '2026-11-27', '2026-11-27'], ['アンナは昨日何と言いましたか？', '2026-11-27', '2026-11-27'],
].map(([q, from, to]) => ({ q, want: `${from}..${to}`, got: (() => { const x = win(q!, '2026-11-28T09:00'); return x ? `${x.from}..${x.to}` : null; })() }));
rule('Q8_window_in_every_language', langs.every((x) => x.got === x.want), { wrong: langs.filter((x) => x.got !== x.want) });
const emb = new E5Embedder(); let ok = true; try { await emb.load(); } catch (e) { ok = false; rule('Q0_embedder', false, { error: String(e).slice(0, 200) }); }
if (ok) {
  // the index as the engine builds it between calls, then each question as Ask asks it
  const lib = Library.open(path.join(MEET, '.library.sqlite'), MEET, { embedderId: 'e5' });
  while ((await lib.sync({ budgetMs: 60_000 })).more) { /* every meeting */ }
  while (await lib.embedSome((t, k) => emb.embed(t, k), 16)) { /* every vector */ }
  const ask = async (q: string, reading: Reading | null = null) => { const r = await lib.search({ q, nowLocal: '2026-11-28T09:00', owner: ['alex'], known: ['Mark', 'Anna', 'Priya'], queryVec: (await emb.embed([q], 'query'))[0] ?? null, chars: 20_000, deadlineMs: 5000, reading });
    return { ...r, hits: r.passages }; };
  let r = await ask('what did I promise Mark in October?');
  rule('Q3_his_promise_to_mark_in_october_first', /export test plan/i.test(r.hits[0]?.text ?? '') && r.hits[0]?.date === '2026-10-14' && r.person === 'Mark' && !r.hits.some((h) => /roadmap/i.test(h.text)) && r.meetings_searched === 1,
    { top: r.hits.slice(0, 3).map((h) => `${h.date} ${h.kind} ${h.text}`), searched: r.meetings_searched });
  // "agree" is meaning: with a key the reading says the question asks for a decision, which then leads; without one the decision is
  // still among the first two (with the summary that names the cutover)
  r = await ask('when did we agree the cutover?', { from: null, to: null, person: null, promises: false, mine: false, decisions: true });
  const noKey = await ask('when did we agree the cutover?');
  rule('Q4_a_decision_found_by_its_words', /9 December/.test(r.hits[0]?.text ?? '') && noKey.hits.slice(0, 2).some((h) => /9 December/.test(h.text)),
    { top: r.hits.slice(0, 2).map((h) => h.text), no_key_top: noKey.hits.slice(0, 2).map((h) => h.text) });
  // a paraphrase with no word shared with the decision ("switching over" for "cutover"): the on-device embedder does not carry it (
  // so with a key the model's reading adds the search words people use for the same thing, in
  // each of the person's languages; with no key this question finds no decision
  r = await ask('when are we switching over to the new system?', { from: null, to: null, person: null, promises: false, mine: false, decisions: true, terms: ['cutover', 'switch over', 'go-live', 'migration date'] });
  rule('Q4b_a_paraphrase_found_through_the_readings_words', r.hits.slice(0, 3).some((h) => /9 December/.test(h.text)), { top: r.hits.slice(0, 3).map((h) => h.text) });
  // "my promises" is meaning: the model's reading of the question says it (with no key, every promise to Mark is searched)
  r = await ask('what did I promise Mark?', { from: null, to: null, person: 'Mark', promises: true, mine: true, decisions: false });
  // both of the person's promises to Mark come back, and nothing from Anna's or Priya's meetings
  rule('Q5_only_his_promises_and_only_marks_meetings', r.hits.some((h) => /export test plan/i.test(h.text)) && r.hits.some((h) => /Q1 roadmap/i.test(h.text)) && r.hits.every((h) => h.kind !== 'promise' || h.who === 'Alex') && r.hits.every((h) => /mark/i.test(h.meeting)), { hits: r.hits.map((h) => `${h.meeting}: ${h.text}`) });
  // with the real embedder: a question about nothing in these meetings finds nothing (the floor, MEANING_FLOOR), while Q4b's paraphrase
  // with no shared word still finds its decision; both are printed with their best score, the data behind the floor
  r = await ask('What is the capital of Peru?');
  rule('Q7_an_unrelated_question_finds_nothing', r.hits.length === 0, { hits: r.hits.slice(0, 3).map((h) => h.text) });
  // every hit carries ITS meeting's title and date; an empty list fails
  const truth: Record<string, { title: string; date: string }> = { 'mark-oct': { title: 'Export fix with Mark', date: '2026-10-14' }, 'anna-bank-oct': { title: 'Budget with Anna (Bank)', date: '2026-10-21' },
    'mark-nov': { title: 'Mark: roadmap', date: '2026-11-18' }, 'priya-oct': { title: 'Cutover with Priya', date: '2026-10-28' },
    'olena-uk': { title: 'Бюджет з Оленою', date: '2026-10-09' }, 'jonas-de': { title: 'Haushalt mit Jonas', date: '2026-10-16' }, 'yuki-ja': { title: '由紀と予算', date: '2026-10-23' } };
  r = await ask('what decisions did we make?');
  // the folder is "<date>T<time>-<app>-<name>": the truth is kept by name
  const wrongTag = r.hits.filter((h) => { const t = truth[path.basename(h.dir).replace(/^.*?-zoom-/, '')]; return !t || h.meeting !== t.title || h.date !== t.date; });
  rule('Q6_answers_carry_their_meeting_and_date', r.hits.length >= 2 && wrongTag.length === 0, { n: r.hits.length, wrong: wrongTag.map((h) => `${path.basename(h.dir)} → ${h.meeting} ${h.date}`) });
  // words in every language, without the embedder (the word index alone must find them: a Mac without the embedder searches so)
  const words = async (q: string, known = ['Mark', 'Anna', 'Priya', 'Олена', 'Jonas', '由紀']) => (await lib.search({ q, nowLocal: '2026-11-28T09:00', owner: ['alex'], known, queryVec: null, chars: 20_000, deadlineMs: 5000 }));
  const top = async (q: string) => (await words(q)).passages[0]?.text ?? '';
  const found = { uk: await top('Що вирішили про сервери?'), de: await top('Was wurde über die Serverkosten entschieden?'), ja: await top('サーバーの予算はどうなりましたか？') };
  rule('Q9_words_found_in_every_language', /сервери/.test(found.uk) && /Serverkosten/.test(found.de) && /サーバー/.test(found.ja), found);
  // a name in another of its forms narrows to that person's meetings: "Олені" (to Olena), "Jonas'" and the Japanese name as written
  const pr = { uk: await words('Що я обіцяв Олені?'), de: await words('Was habe ich Jonas versprochen?'), ja: await words('由紀に何を約束しましたか？') };
  rule('Q10_person_in_any_form_narrows', pr.uk.person === 'Олена' && pr.de.person === 'Jonas' && pr.ja.person === '由紀'
    && pr.uk.passages.every((p) => /olena/.test(p.dir)) && pr.de.passages.every((p) => /jonas/.test(p.dir)) && pr.ja.passages.every((p) => /yuki/.test(p.dir)),
    { uk: [pr.uk.person, pr.uk.passages.map((p) => path.basename(p.dir))], de: [pr.de.person, pr.de.passages.map((p) => path.basename(p.dir))], ja: [pr.ja.person, pr.ja.passages.map((p) => path.basename(p.dir))] });
  // with a model key the question is read by the model (recall/question.ts): its reading narrows to the asker's own promises, whatever the
  // language the question was asked in
  // the meetings are in English and the question in Ukrainian: no word is shared and the embedder does not carry it; the reading
  // narrows to Mark and to promises, which are listed whatever their words
  const rd = await lib.search({ q: 'Що я обіцяв Маркові?', nowLocal: '2026-11-28T09:00', owner: ['alex'], known: ['Mark', 'Anna', 'Priya'], queryVec: (await emb.embed(['Що я обіцяв Маркові?'], 'query'))[0] ?? null, chars: 20_000, deadlineMs: 5000,
    reading: { from: null, to: null, person: 'Mark', promises: true, mine: true, decisions: false, terms: ['promise', 'send', 'обіцянка', 'надіслати'] } });
  rule('Q11_a_reading_narrows_to_his_promises', rd.person === 'Mark' && rd.passages.length > 0 && rd.passages.every((p) => /mark/.test(p.dir) && (p.kind !== 'promise' || p.who === 'Alex')),
    { hits: rd.passages.map((p) => `${path.basename(p.dir)} ${p.kind} ${p.who}: ${p.text}`) });
  lib.close();
}
fs.rmSync(MEET, { recursive: true, force: true });
const all = Object.values(R).every((x) => x.pass);
fs.writeFileSync(out, JSON.stringify({ all, rules: R }, null, 1)); console.log('ALL', all);
process.exit(all ? 0 : 1);
