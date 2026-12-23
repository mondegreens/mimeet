// Another account on the same Mac reads the person's transcripts: every local user is in the home folder's group, and a folder made in
// the home folder (not Documents or Desktop) is readable by them; by default such a folder is drwxr-xr-x and its files -rw-r--r--.
// Pass criteria:
//   P1 the engine started on a meetings folder of Mimeet's (it holds spend.sqlite) left open to others closes it (0700)
//   P2 a folder the person chose that is not Mimeet's (no databases in it) keeps its permissions
// Usage: node tests/engine/meetings-private.mjs [repo-root] [out.json]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(process.argv[2] ?? path.join(import.meta.dirname, '../..')), out = process.argv[3];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function startOn(meet, withDb) {
  const MC = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-private-'));
  fs.mkdirSync(meet, { recursive: true }); fs.chmodSync(meet, 0o755); if (withDb) fs.writeFileSync(path.join(meet, 'spend.sqlite'), '');
  fs.writeFileSync(path.join(MC, 'config.json'), JSON.stringify({ capture: { autostart: false }, assist: { live: false }, paths: { meetings: meet } }));
  const p = spawn(process.execPath, ['--experimental-strip-types', path.join(ROOT, 'engine/src/main.ts')], { env: { ...process.env, MC_HOME: MC, MC_LOGS: path.join(MC, 'logs'), COPILOT_TEST: '1', MC_ANTHROPIC_URL: 'http://127.0.0.1:9' }, stdio: 'ignore' });
  try { for (let i = 0; i < 60 && !fs.existsSync(path.join(MC, 'run/engine.sock')); i++) await sleep(200); return (fs.statSync(meet).mode & 0o777).toString(8); }
  finally { p.kill('SIGTERM'); await sleep(500); try { p.kill('SIGKILL'); } catch { /* gone */ } fs.rmSync(MC, { recursive: true, force: true }); }
}
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-private-meet-'));
const ours = await startOn(path.join(T, 'meetings'), true), theirs = await startOn(path.join(T, 'their-folder'), false);
fs.rmSync(T, { recursive: true, force: true });
const results = [
  { id: 'P1', ok: ours === '700', detail: { mode: ours } },
  { id: 'P2', ok: theirs === '755', detail: { mode: theirs } },
];
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.id} ${JSON.stringify(r.detail)}`);
const all = results.every((r) => r.ok); console.log('ALL', all);
if (out) fs.writeFileSync(out, JSON.stringify({ suite: 'meetings-private', all_pass: all, results }, null, 1));
process.exit(all ? 0 : 1);
