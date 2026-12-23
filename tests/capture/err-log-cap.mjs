// The logs folder must not grow without end: launchd sends each helper's stderr to copilot-<name>.err.log, and every
// event goes there too. Each helper empties its stderr file when it is over the
// cap, at start. Pass criteria:
//   E1 the recorder (Swift, test cap MC_LOG_MAX_BYTES=4000) started with a 50 kB stderr file leaves it under 50 kB
//   E2 the engine (Node, cap 10 MB) started with an 11 MB stderr file leaves it under 11 MB
// Usage: node tests/capture/err-log-cap.mjs <swift-bin-dir> [out.json]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const [bin, out] = process.argv.slice(2);
const ROOT = path.resolve(import.meta.dirname, '../..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (id, criterion, ok, detail) => { results.push({ id, criterion, status: ok ? 'PASS' : 'FAIL', detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${JSON.stringify(detail)}`); };

async function startWithFullStderr(cmd, args, bytes, extraEnv) {
  const MC = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-errcap-'));
  fs.writeFileSync(path.join(MC, 'config.json'), JSON.stringify({ capture: { autostart: false }, assist: { live: false } }));
  const err = path.join(MC, 'helper.err.log'); fs.writeFileSync(err, Buffer.alloc(bytes, 0x61));
  const fd = fs.openSync(err, 'a');
  const p = spawn(cmd, args, { env: { ...process.env, MC_HOME: MC, MC_LOGS: path.join(MC, 'logs'), COPILOT_TEST: '1', ...extraEnv }, stdio: ['ignore', 'ignore', fd] });
  fs.closeSync(fd);
  try { await sleep(4000); return fs.statSync(err).size; }
  finally { p.kill('SIGTERM'); await sleep(500); try { p.kill('SIGKILL'); } catch { /* gone */ } fs.rmSync(MC, { recursive: true, force: true }); }
}

const swiftSize = await startWithFullStderr(path.join(bin, 'copilot-capture'), [], 50_000, { MC_LOG_MAX_BYTES: '4000' });
check('E1', 'the recorder empties a stderr file over its cap at start', swiftSize < 50_000, { before: 50_000, after: swiftSize });
const nodeSize = await startWithFullStderr(process.execPath, ['--experimental-strip-types', path.join(ROOT, 'engine/src/main.ts')], 11_000_000, { MC_ANTHROPIC_URL: 'http://127.0.0.1:9' });
check('E2', 'the engine empties a stderr file over 10 MB at start', nodeSize < 11_000_000, { before: 11_000_000, after: nodeSize });

const all = results.every((r) => r.status === 'PASS');
if (out) fs.writeFileSync(out, JSON.stringify({ suite: 'err-log-cap', all_pass: all, results }, null, 1));
console.log('ALL', all); process.exit(all ? 0 : 1);
