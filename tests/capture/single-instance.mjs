// Two copies of a helper on one data folder (a stand left behind, a copy started by hand, launchd restarting a helper while an
// orphaned one still runs) must not both run: the second would take the socket, and both would write the same rings and run the same calls.
// Pass criteria:
//   M1 three recorders started on one folder: exactly one is still running after 8 s
//   M2 three engines started on one folder: exactly one is still running after 8 s
//   M3 the socket of the recorder has one owner
// Usage: node tests/capture/single-instance.mjs <swift-bin-dir> [repo-root] [out.json]
import { spawn } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const bin = path.resolve(process.argv[2]); const ROOT = path.resolve(process.argv[3] ?? path.join(import.meta.dirname, '../..')); const out = process.argv[4];
const MC = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-multi-'));
fs.writeFileSync(path.join(MC, 'config.json'), JSON.stringify({ capture: { autostart: false }, assist: { live: false } }));
const env = { ...process.env, MC_HOME: MC, MC_LOGS: path.join(MC, 'logs'), COPILOT_TEST: '1', MC_ANTHROPIC_URL: 'http://127.0.0.1:9' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const procs = [];
const start = (name, cmd, args) => { const p = spawn(cmd, args, { env, stdio: ['ignore', 'ignore', fs.openSync(path.join(MC, `${name}-${procs.length}.err`), 'a')] }); p.label = name; procs.push(p); return p; };
try {
  for (let i = 0; i < 3; i++) { start('capture', path.join(bin, 'copilot-capture'), []); await sleep(700); }
  for (let i = 0; i < 3; i++) { start('engine', process.execPath, ['--experimental-strip-types', path.join(ROOT, 'engine/src/main.ts')]); await sleep(1500); }
  await sleep(6000);
  const alive = procs.map((p) => ({ name: p.label, pid: p.pid, alive: p.exitCode === null && p.signalCode === null, exit: p.exitCode }));
  const holders = new Set((await new Promise((r) => { const l = spawn('lsof', ['-t', path.join(MC, 'run/capture.sock')]); let o = ''; l.stdout.on('data', (d) => o += d); l.on('close', () => r(o)); })).split('\n').filter(Boolean)).size;
  const n = (k) => alive.filter((a) => a.name === k && a.alive).length;
  const res = [{ id: 'M1', ok: n('capture') === 1, detail: { alive: n('capture') } }, { id: 'M2', ok: n('engine') === 1, detail: { alive: n('engine') } }, { id: 'M3', ok: holders === 1, detail: { holders } }];
  for (const r of res) console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.id} ${JSON.stringify(r.detail)}`);
  const all = res.every((r) => r.ok); console.log('ALL', all);
  if (out) fs.writeFileSync(out, JSON.stringify({ suite: 'single-instance', all_pass: all, results: res }, null, 1));
  process.exitCode = all ? 0 : 1;
} finally { for (const p of procs) try { p.kill('SIGTERM'); } catch {} await sleep(800); for (const p of procs) try { p.kill('SIGKILL'); } catch {} fs.rmSync(MC, { recursive: true, force: true }); }
