// A file added to a meeting during a call is read inside the engine: a huge or damaged file must not stop the call (the transcript
// waits while the engine stands still) or take its memory. The files are made here at run time.
// Success, written before the run:
//   F1 a 1 GB file is skipped as too large; the engine's memory grows < 200 MB and its event loop stands still < 1 s
//   F2 a 300-page PDF is indexed; the event loop stands still < 1 s
//   F3 a damaged PDF and an empty one are skipped with a reason, never thrown
// Usage: node --experimental-strip-types tests/engine/files-fuzz.ts [out.json]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const out = process.argv[2];
const { MaterialsIndex } = await import('../../engine/src/stores/materials.ts');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-files-fuzz-'));
const words = 'budget plan timeline revenue customer support release testing contract partner'.split(' ');
const page = () => Array.from({ length: 45 }, (_, i) => Array.from({ length: 14 }, (_, j) => words[(i * 7 + j * 3) % words.length]).join(' ')).join('\n');
fs.writeFileSync(path.join(dir, 'p300.txt'), Array.from({ length: 300 }, page).join('\n'));
fs.writeFileSync(path.join(dir, 'p300.pdf'), execFileSync('cupsfilter', [path.join(dir, 'p300.txt')], { maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] }));
fs.writeFileSync(path.join(dir, 'broken.pdf'), Buffer.concat([fs.readFileSync(path.join(dir, 'p300.pdf')).subarray(0, 20_000), Buffer.alloc(1000, 0x5a)]));
fs.writeFileSync(path.join(dir, 'empty.pdf'), '');
execFileSync('mkfile', ['-n', '1g', path.join(dir, 'huge.txt')]);   // sparse: 1 GB long, almost nothing on disk

async function add(file: string) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-files-idx-')); const mat = new MaterialsIndex(path.join(tmp, 'index.sqlite'), tmp);
  let last = Date.now(), still = 0; const t = setInterval(() => { const n = Date.now(); still = Math.max(still, n - last); last = n; }, 10);
  const rss0 = process.memoryUsage().rss; let r: { skipped: { file: string; reason: string }[] } | { threw: string };
  try { r = await mat.build([path.join(dir, file)]); } catch (e) { r = { threw: String(e).slice(0, 120) }; }
  await new Promise((x) => setTimeout(x, 30)); clearInterval(t);
  const grew = Math.round((process.memoryUsage().rss - rss0) / 1e6); fs.rmSync(tmp, { recursive: true, force: true });
  return { file, still_ms: still, rss_mb: grew, r };
}
const results: { id: string; criterion: string; status: string; detail: unknown }[] = [];
const check = (id: string, criterion: string, ok: boolean, detail: unknown) => { results.push({ id, criterion, status: ok ? 'PASS' : 'FAIL', detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${JSON.stringify(detail).slice(0, 220)}`); };
try {
  const huge = await add('huge.txt');
  check('F1', 'a 1 GB file is skipped as too large, memory < +200 MB, event loop still < 1 s',
    'skipped' in huge.r && huge.r.skipped.some((s) => /larger than/.test(s.reason)) && huge.rss_mb < 200 && huge.still_ms < 1000, huge);
  const big = await add('p300.pdf');
  check('F2', 'a 300-page PDF is indexed, event loop still < 1 s', 'skipped' in big.r && big.r.skipped.length === 0 && big.still_ms < 1000, big);
  const broken = await add('broken.pdf'), empty = await add('empty.pdf');
  check('F3', 'a damaged and an empty PDF are skipped with a reason, never thrown',
    [broken, empty].every((x) => 'skipped' in x.r && x.r.skipped.length === 1 && !!x.r.skipped[0]!.reason), { broken, empty });
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
const all = results.every((r) => r.status === 'PASS');
if (out) fs.writeFileSync(out, JSON.stringify({ suite: 'files-fuzz', all_pass: all, results }, null, 1));
console.log('ALL', all); process.exit(all ? 0 : 1);
