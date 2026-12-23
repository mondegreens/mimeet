// A meeting from one sentence (engine/src/prep/understand.ts): dates, times, spans and apps read on this Mac from the system's own
// formats for the person's languages; with a key the cheapest model reads the rest (who, what about, which files), and what the Mac
// read unambiguously wins. Every language alike: English, Russian, Ukrainian, German, Japanese. Fixed now and time zone,
// no network.
// Usage: node --experimental-strip-types tests/prep/understand.ts <out.json>
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { localParse, understand, findMaterials, type Details } from '../../engine/src/prep/understand.ts';

const out = process.argv[2] ?? 'understand.json';
const R: Record<string, { pass: boolean; [k: string]: unknown }> = {};
const rule = (k: string, pass: boolean, d: object = {}) => { R[k] = { pass, ...d }; console.log(k, pass ? 'PASS' : 'FAIL', JSON.stringify(d).slice(0, 300)); };
const NOW = '2026-11-28T10:00:00-06:00', TZ = 'America/Chicago';   // a Saturday morning in the person's zone
const LOCALES = ['en', 'ru', 'uk', 'de', 'ja'];   // the person's languages, as the Mac and config.json would give them
process.env.MC_LOCALES = LOCALES.join(',');
const L = (s: string, known = [] as { name: string; org: string; role: string }[]) => localParse(s, NOW, TZ, known, undefined, LOCALES);

// ---- on this Mac, every language alike ----
let p = L('Thursday 3 pm with Anna from the Fund about pricing, on Zoom');
rule('U1_weekday_time_app', p.start === '2026-12-03T15:00:00-06:00' && p.app === 'zoom', p);
p = L('tomorrow at 10:30 with Mark and Sam about the migration plan');
rule('U2_tomorrow_clock', p.start === '2026-11-29T10:30:00-06:00', p);
p = L('в четверг в 15:00 встреча с Анной из Фонда про бюджет');
rule('U3_russian_weekday_clock', p.start === '2026-12-03T15:00:00-06:00', p);
p = L('in 20 minutes call with Priya');
rule('U4_in_twenty_minutes', p.start === '2026-11-28T10:20:00-06:00', p);
p = L('December 5 at 2pm board review for 90 minutes on Teams');
rule('U5_date_length_app', p.start === '2026-12-05T14:00:00-06:00' && p.lengthMin === 90 && p.app === 'teams', p);
p = L('Saturday 9am sync');
rule('U7_same_weekday_already_past_is_next_week', p.start === '2026-12-05T09:00:00-06:00', p);
// a bare hour ("at 4", "в 11") is no time on this Mac in any language: the model reads it, and with no key the window asks
p = L('at 4 with Tom');
rule('U8_bare_hour_is_left_to_the_model', p.start === null && p.needsModel.includes('start'), p);
p = L('call Anna tomorrow 11am', [{ name: 'Anna', org: 'Fund', role: 'Director' }]);
rule('U10_known_person_from_his_people_notes', p.people[0]?.org === 'Fund' && p.start === '2026-11-29T11:00:00-06:00', p);
p = L('Анне позвонить завтра в 11:00', [{ name: 'Анна', org: 'Фонд', role: '' }]);
rule('U11_known_name_in_another_form', p.people[0]?.name === 'Анна' && p.start === '2026-11-29T11:00:00-06:00', p);
p = L('March 3 offsite');
rule('U12_past_month_means_next_year', p.day?.y === 2027 && p.day?.mo === 3, p);
p = L('call Mark 3 pm tomorrow');
rule('U21_a_name_like_a_month_is_not_a_month', p.start === '2026-11-29T15:00:00-06:00', p);
// the same sentences in Ukrainian, German and Japanese read the same day, time and span
const same: [string, string, number | null, string | null][] = [
  ['у четвер о 15:00 з Оленою', '2026-12-03T15:00:00-06:00', null, null], ['Donnerstag um 15 Uhr mit Jonas', '2026-12-03T15:00:00-06:00', null, null], ['木曜日 午後3時 由紀と', '2026-12-03T15:00:00-06:00', null, null],
  ['завтра о 10:30', '2026-11-29T10:30:00-06:00', null, null], ['morgen um 10:30', '2026-11-29T10:30:00-06:00', null, null], ['明日 10:30', '2026-11-29T10:30:00-06:00', null, null],
  ['5 грудня о 14:00 на 90 хвилин у Teams', '2026-12-05T14:00:00-06:00', 90, 'teams'], ['5. Dezember 14:00 für 90 Minuten in Teams', '2026-12-05T14:00:00-06:00', 90, 'teams'], ['12月5日 14:00 90分 Teams', '2026-12-05T14:00:00-06:00', 90, 'teams'],
  ['через 20 хвилин дзвінок', '2026-11-28T10:20:00-06:00', null, null], ['in 20 Minuten Anruf', '2026-11-28T10:20:00-06:00', null, null], ['20分後に電話', '2026-11-28T10:20:00-06:00', null, null],
];
const wrong = same.map(([q, start, len, app]) => ({ q, want: [start, len, app], got: (() => { const x = L(q); return [x.start, x.lengthMin, x.app]; })() })).filter((x) => JSON.stringify(x.want) !== JSON.stringify(x.got));
rule('U22_every_language_reads_the_same', wrong.length === 0, { wrong });
const forms = [L('завтра о 11:00 зателефонувати Олені', [{ name: 'Олена', org: '', role: '' }]), L('morgen 11:00 Anruf mit Jonas', [{ name: 'Jonas', org: '', role: '' }]), L('明日 11:00 由紀に電話', [{ name: '由紀', org: '', role: '' }])];
rule('U23_known_people_in_every_language', forms.map((f) => f.people[0]?.name).join() === 'Олена,Jonas,由紀', { got: forms.map((f) => f.people.map((x) => x.name)) });
// a value said twice two ways ("Wednesday, not Thursday") is left to the model: which one is meant is in the words, in any language
p = L("it's Wednesday, not Thursday");
rule('U24_two_weekdays_left_to_the_model', p.day === null && p.start === null, p);

// ---- with a key: the model reads every sentence, the Mac's unambiguous reading wins ----
const cur: Details = { title: 'Pricing', start: '2026-12-03T15:00:00-06:00', lengthMin: 30, app: 'zoom', people: [{ name: 'Anna', org: 'Fund', role: '' }], goal: 'Agree the price', materials: [], warnPromise: true, warnNumbers: true, warnSilence: false, rule: '' };
let asked: { model?: string; system?: string } = {}; let calls = 0;
const answering = (j: object) => (async (_k: string, req: { model: string; system?: string }) => { calls++; asked = req; return { ok: true, text: JSON.stringify(j), usage: { input_tokens: 400, output_tokens: 60 }, model: req.model }; }) as never;
const failing = (async () => { calls++; return { ok: false, cls: 'network' }; }) as never;
let u = await understand('key', "it's Wednesday, not Thursday", cur, NOW, TZ, answering({ start: '2026-12-02T15:00:00-06:00' }));
rule('U13_correction_read_by_the_model_keeps_the_rest', u.ok && u.u.details.start === '2026-12-02T15:00:00-06:00' && u.u.details.goal === 'Agree the price' && u.u.details.app === 'zoom' && u.model_used, u.ok ? u.u.details : u);
u = await understand('key', 'make it on Teams', cur, NOW, TZ, answering({ app: 'teams' }));
rule('U14_correction_changes_the_app_only', u.ok && u.u.details.app === 'teams' && u.u.details.start === cur.start, u.ok ? u.u.details : u);
u = await understand('key', 'у четвер о 15:00 зустріч з Оленою з Фонду про бюджет', null, NOW, TZ, answering({ people: [{ name: 'Олена', org: 'Фонд', role: '' }], title: 'Бюджет', start: '2026-12-03T09:00:00-06:00' }));
rule('U15_the_model_is_haiku_and_the_mac_keeps_the_time', u.ok && u.model_used && asked.model === 'claude-haiku-5-5' && u.u.details.start === '2026-12-03T15:00:00-06:00' && u.u.details.people[0]?.name === 'Олена' && u.u.details.title === 'Бюджет',
  { asked: asked.model, details: u.ok ? u.u.details : u });
rule('U15b_the_instructions_name_no_language', !/English|Russian|Cyrillic/i.test(String(asked.system ?? (asked as { messages?: { role: string; content: string }[] }).messages?.find((m) => m.role === 'system')?.content ?? '')), {});
calls = 0; u = await understand('', 'Donnerstag um 15 Uhr mit Jonas', null, NOW, TZ, failing);
rule('U16_no_key_costs_no_model_call_and_still_reads_the_time', u.ok && !u.model_used && calls === 0 && u.u.details.start === '2026-12-03T15:00:00-06:00', { calls, details: u.ok ? u.u.details : u });
u = await understand('key', '木曜日 午後3時 由紀と', null, NOW, TZ, failing);
rule('U17_model_down_the_mac_reading_stands', u.ok && !u.model_used && u.u.details.start === '2026-12-03T15:00:00-06:00', u.ok ? u.u.details : u);

// the Mac's own clock and zone rules win over this Node's (their time zone data can differ)
p = localParse('today at 3pm', NOW, TZ, [], '2026-11-28T09:00', LOCALES);
rule('U19_wall_clock_from_the_window', p.start?.slice(0, 16) === '2026-11-28T15:00', p);
const cur2: Details = { ...cur, start: '2026-12-03T21:00:00Z', startLocal: '2026-12-03T15:00' };
u = await understand('key', 'Mittwoch statt Donnerstag', cur2, NOW, TZ, answering({}), [], '2026-11-28T09:00');
rule('U20_a_correction_the_mac_cannot_read_keeps_his_time', u.ok && u.u.details.startLocal === '2026-12-03T15:00', u.ok ? u.u.details : u);

// files by description, newest first, a folder covers its files
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-find-'));
fs.mkdirSync(path.join(root, 'Work', 'Migration plan'), { recursive: true }); fs.writeFileSync(path.join(root, 'Work', 'Migration plan', 'steps.md'), 'x');
fs.writeFileSync(path.join(root, 'Q3 October report.pdf'), 'x'); fs.writeFileSync(path.join(root, 'october-report-old.pdf'), 'x');
fs.utimesSync(path.join(root, 'october-report-old.pdf'), new Date('2025-01-01'), new Date('2025-01-01'));
const f = findMaterials(['the October report', 'the migration folder', 'the unicorn deck'], { roots: [root], spotlight: false });
rule('U18_finds_files_by_description', f.found.some((x) => x.path.endsWith('Q3 October report.pdf')) && f.found.some((x) => x.path.endsWith('Migration plan')) && !f.found.some((x) => x.path.endsWith('steps.md')) && f.not_found.includes('the unicorn deck'),
  { found: f.found.map((x) => path.basename(x.path)), not_found: f.not_found });
// a file named in Finder keeps accented letters decomposed (NFD); the description is typed composed (NFC): "the café menu", "équipe plan",
// "отчёт за ноябрь" must still find "Café menu.pdf", "Équipe plan 2026.pdf", "Отчёт за ноябрь.docx"; the newer of two matches comes first
for (const n of ['Café menu.pdf', 'Équipe plan 2026.pdf', 'Отчёт за ноябрь.docx']) fs.writeFileSync(path.join(root, n.normalize('NFD')), 'x');
fs.writeFileSync(path.join(root, 'october-report-new.pdf'), 'x');
const g = findMaterials(['the café menu', 'the équipe plan', 'отчёт за ноябрь', 'the October report'], { roots: [root], spotlight: false });
const byDesc = (d: string) => g.found.filter((x) => x.why === d).map((x) => path.basename(x.path).normalize('NFC'));
rule('U19_accented_names_and_newest_first', byDesc('the café menu').includes('Café menu.pdf') && byDesc('the équipe plan').includes('Équipe plan 2026.pdf') && byDesc('отчёт за ноябрь').includes('Отчёт за ноябрь.docx')
  && byDesc('the October report')[0] !== 'october-report-old.pdf', { found: g.found.map((x) => [x.why, path.basename(x.path).normalize('NFC')]), not_found: g.not_found });
fs.rmSync(root, { recursive: true, force: true });

const all = Object.values(R).every((r) => r.pass);
fs.writeFileSync(out, JSON.stringify({ all, rules: R }, null, 1)); console.log('ALL', all);
process.exit(all ? 0 : 1);
