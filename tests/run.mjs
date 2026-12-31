#!/usr/bin/env node
// Runs the tests. Everything runs on mocks: no paid call, no key, no microphone.
//   node tests/run.mjs                 every suite
//   node tests/run.mjs ask library     the named suites
//   node tests/run.mjs --list          what there is, and what each suite needs
// A suite that needs something this Mac does not have is reported as skipped, with the reason. Exit code 0: every suite that ran
// passed; 1: a suite failed; 2: an unknown suite name.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const BIN = path.join(ROOT, 'swift/.build/release');
const EMBEDDER = path.join(os.homedir(), 'Library/Application Support/MeetingCopilot/models');
const TS = ['--experimental-strip-types', '--no-warnings'];
const VOICE = path.join(ROOT, 'tests/engine/voice');

/** What a suite may need besides Node and the engine's packages. */
const NEEDS = {
  app: { here: () => fs.existsSync(path.join(BIN, 'copilot-capture')), how: 'build the Swift side first: cd swift && swift build -c release' },
  search: { here: () => fs.existsSync(EMBEDDER) && fs.readdirSync(EMBEDDER).some((name) => name.startsWith('multilingual-e5')), how: 'download the search model first: install/provision-embedder.sh' },
};
const script = (file, ...args) => (out) => [[process.execPath, [...(file.endsWith('.ts') ? TS : []), file, ...args, out]]];
/** Each file of the voice tests is its own process, so one file's sockets and timers never reach another's. */
const voice = (pattern) => () => fs.readdirSync(VOICE).filter((name) => pattern.test(name)).sort()
  .map((name) => [process.execPath, [...TS, '--test', path.join(VOICE, name)]]);

const SUITES = [
  { name: 'links', what: 'every link in the README and the guides leads somewhere', commands: script('tests/docs/links.mjs') },
  { name: 'ask', needs: ['search'], what: 'Ask finds the right meeting, person and period', commands: script('tests/engine/ask.ts') },
  { name: 'ask-readers', what: 'which model answers Ask, what it is given, and what happens when it fails', commands: script('tests/engine/ask-readers.ts') },
  { name: 'ask-verify', what: 'an answer never shows a number its sources do not hold', commands: script('tests/engine/ask-verify.ts') },
  { name: 'library', what: 'the search index over meetings and files', commands: script('tests/engine/library.ts') },
  { name: 'pdf', needs: ['app'], what: 'PDFs are read with and without pdftotext', commands: script('tests/engine/pdf.ts') },
  { name: 'files-fuzz', alone: true, what: 'huge, damaged and empty files, and how long they hold the engine', commands: script('tests/engine/files-fuzz.ts') },
  { name: 'notes', what: 'notes after a call: the durable job, retries, Undo', commands: script('tests/engine/notes.ts') },
  { name: 'notes-injection', what: 'text said in a call never steers the notes', commands: script('tests/edge/injection-after.ts') },
  { name: 'context', what: 'summaries and context of a long call', commands: script('tests/engine/context.ts') },
  { name: 'spend', what: 'only billed requests are counted', commands: script('tests/engine/spend-count.ts') },
  { name: 'hearing', what: 'the warning that a side is not heard', commands: script('tests/engine/hearing.ts') },
  { name: 'folder-access', what: 'the meetings folder is closed to other accounts', commands: script('tests/engine/meetings-private.mjs', '.') },
  { name: 'new-meeting', what: 'a meeting described in one sentence', commands: script('tests/prep/understand.ts') },
  { name: 'prepare', needs: ['search', 'app'], what: 'a meeting prepared from files, from the command line', commands: script('tests/prep/prepare.ts') },
  { name: 'transfer', what: 'keys and settings moved to another Mac', commands: script('tests/setup/transfer.ts') },
  { name: 'uninstall', needs: ['app'], what: 'removing the app', commands: script('tests/setup/uninstall.ts', BIN) },
  { name: 'capture', needs: ['app'], what: 'call detection and the recorded sound, on synthetic audio', commands: script('tests/capture/synthetic.mjs', path.join(BIN, 'copilot-capture')) },
  { name: 'single-instance', needs: ['app'], what: 'one copy of each helper per data folder', commands: script('tests/capture/single-instance.mjs', BIN, '.') },
  { name: 'log-size', needs: ['app'], what: 'log files stay bounded', commands: script('tests/capture/err-log-cap.mjs', BIN) },
  { name: 'voice-clone', what: 'making the person\'s own translation voice', commands: script('tests/engine/voice-clone.ts') },
  { name: 'voice', needs: ['app'], what: 'voice translation, part by part', commands: voice(/^c-.*\.test\.m?[jt]s$/) },
  { name: 'voice-pipeline', needs: ['app'], what: 'voice translation, a whole direction on mock services', commands: voice(/^p-.*\.ts$/) },
  { name: 'voice-process', needs: ['app'], alone: true, what: 'the voice worker as a process, in real time', commands: voice(/^n-.*\.ts$/) },
  { name: 'voice-two-people', needs: ['app'], alone: true, what: 'two people on two Macs, in every pair of settings, in real time', commands: voice(/^[tv]-.*\.ts$/) },
  { name: 'swift', alone: true, what: 'the Swift unit tests', commands: () => [['swift', ['test', '--package-path', 'swift']]] },
];

const args = process.argv.slice(2);
if (args.includes('--list')) {
  for (const s of SUITES) console.log(`${s.name.padEnd(16)} ${s.what}${s.needs ? ` (needs: ${s.needs.join(', ')})` : ''}`);
  process.exit(0);
}
const unknown = args.filter((name) => !SUITES.some((s) => s.name === name));
if (unknown.length) { console.error(`no suite named ${unknown.join(', ')}; see --list`); process.exit(2); }
const chosen = args.length ? SUITES.filter((s) => args.includes(s.name)) : SUITES;
const logs = fs.mkdtempSync(path.join(os.tmpdir(), 'mimeet-tests-'));

/** One command, its output appended to the suite's log; resolves with its exit code. */
const run = ([command, argv], log) => new Promise((resolve) => {
  const child = spawn(command, argv, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (d) => { output += d; }); child.stderr.on('data', (d) => { output += d; });
  child.on('error', (e) => { output += String(e); });
  child.on('close', (code) => { fs.appendFileSync(log, `$ ${command} ${argv.join(' ')}\n${output}\n`); resolve(code ?? 1); });
});
/** The end of a failed suite's log, printed with the result: a log on a CI machine is gone when the run ends. */
const FAILED_LOG_LINES = 60;
const failed = [], skipped = [];
async function suite(s, width) {
  const missing = (s.needs ?? []).filter((n) => !NEEDS[n].here());
  if (missing.length) { skipped.push(s.name); console.log(`skip  ${s.name}: ${missing.map((n) => NEEDS[n].how).join('; ')}`); return; }
  const log = path.join(logs, `${s.name}.log`), started = Date.now(), queue = s.commands(path.join(logs, `${s.name}.json`));
  let bad = queue.length === 0;
  await Promise.all(Array.from({ length: width }, async () => { while (queue.length) if (await run(queue.shift(), log) !== 0) bad = true; }));
  if (bad) failed.push(s.name);
  console.log(`${bad ? 'FAIL' : 'ok  '}  ${s.name} ${Math.round((Date.now() - started) / 1000)}s${bad ? `  ${log}` : ''}`);
  if (bad && fs.existsSync(log)) console.log(fs.readFileSync(log, 'utf8').split('\n').slice(-FAILED_LOG_LINES).join('\n'));
}
const cores = os.availableParallelism(), together = chosen.filter((s) => !s.alone);
await Promise.all(Array.from({ length: Math.min(4, cores) }, async () => { while (together.length) await suite(together.shift(), Math.max(1, Math.floor(cores / 4))); }));
for (const s of chosen.filter((x) => x.alone)) await suite(s, 1);
console.log(`${chosen.length - failed.length - skipped.length} passed, ${failed.length} failed, ${skipped.length} skipped`);
process.exit(failed.length ? 1 : 0);
