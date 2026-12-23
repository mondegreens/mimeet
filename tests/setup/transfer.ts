// The setup carried to another Mac: `copilot setup export` on "Mac A", `copilot setup import` on "Mac B", each with its own
// temporary keychain (MC_KEYCHAIN) and data folder (MC_HOME); the login keychain is never written. Pass criteria, fixed in advance
// every key arrives byte for byte; no key and no passphrase appears in the file, on stdout or on stderr; a wrong
// passphrase, a changed byte, a changed scrypt parameter and a file from elsewhere are refused with nothing written; a short
// passphrase is refused; Mac B keeps its own recording choice (capture), gets A's names and meetings folder (as ~/…), and its
// config.json is backed up first under a new name each time; a second import replaces the keys; the keychain search list and
// the login keychain's meeting-copilot items are the same after the run as before.
// Usage: node --experimental-strip-types tests/setup/transfer.ts <out.json>
import '../persona.mts';   // the test owner (tests/persona.mts)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';

const out = process.argv[2] ?? 'transfer.json';
const ROOT = path.resolve(import.meta.dirname, '../..');
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-transfer-'));
const R: { rules: Record<string, unknown>; all_pass?: boolean } = { rules: {} };
const rule = (n: string, pass: boolean, d: object = {}) => { R.rules[n] = { pass, ...d }; console.log(n, pass ? 'PASS' : 'FAIL', JSON.stringify(d).slice(0, 300)); };

// what must not change: the search list, and the login keychain's own items (attributes only: no value is read)
const searchList = () => execFileSync('security', ['list-keychains', '-d', 'user'], { encoding: 'utf8' });
const loginItems = () => ['anthropic', 'elevenlabs', 'deepgram', 'soniox'].map((k) => { const r = spawnSync('security', ['find-generic-password', '-s', 'meeting-copilot', '-a', k], { encoding: 'utf8' }); return `${k}:${r.status}:${(r.stdout.match(/"mdat"<timedate>=[^\n]*/) ?? [''])[0]}`; }).join('|');
const list0 = searchList(), login0 = loginItems();

const mac = (name: string) => {
  const mc = path.join(T, name); fs.mkdirSync(mc, { recursive: true });
  const kc = path.join(mc, 'test.keychain');
  execFileSync('security', ['create-keychain', '-p', 'test', kc]); execFileSync('security', ['set-keychain-settings', kc]);
  return { mc, kc };
};
const A = mac('A'), B = mac('B');
if (searchList() !== list0) execFileSync('security', ['list-keychains', '-d', 'user', '-s', ...list0.split('\n').map((l) => l.trim().replace(/^"|"$/g, '')).filter(Boolean)]);

const cli = (m: { mc: string; kc: string }, args: string[], stdin: string) => {
  const r = spawnSync(process.execPath, ['--experimental-strip-types', path.join(ROOT, 'engine/src/main.ts'), ...args],
    { input: stdin, encoding: 'utf8', env: { ...process.env, MC_HOME: m.mc, MC_KEYCHAIN: m.kc } });
  let j: Record<string, unknown> = {}; try { j = JSON.parse(r.stdout.trim().split('\n').at(-1) ?? '{}'); } catch { j = { raw: r.stdout.slice(0, 200) }; }
  return { code: r.status, j, stdout: r.stdout, stderr: r.stderr };
};
const kcRead = (kc: string, k: string) => { const r = spawnSync('security', ['find-generic-password', '-s', 'meeting-copilot', '-a', k, '-w', kc], { encoding: 'utf8' }); return r.status === 0 ? r.stdout.replace(/\n$/, '') : null; };
const kcWrite = (kc: string, k: string, v: string) => execFileSync('security', ['-i'], { input: `add-generic-password -U -s meeting-copilot -a ${k} -w "${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}" "${kc}"\n` });

try {
  // Mac A: four keys (one with a quote, a backslash and a dollar, to prove the escaping) and its settings
  const KEYS: Record<string, string> = {
    anthropic: 'sk-ant-api03-' + crypto.randomBytes(24).toString('base64url'),
    elevenlabs: 'sk_' + crypto.randomBytes(20).toString('hex'),
    deepgram: crypto.randomBytes(20).toString('hex'),
    soniox: 'x"y\\z$' + crypto.randomBytes(12).toString('hex'),
  };
  for (const [k, v] of Object.entries(KEYS)) kcWrite(A.kc, k, v);
  fs.writeFileSync(path.join(A.mc, 'config.json'), JSON.stringify({ owner: { names: ['alex', 'алекс'] }, paths: { meetings: path.join(os.homedir(), 'meetings-a') }, capture: { autostart: true }, answers: { form: 'full' }, window: { text_scale: 1.2 } }));
  fs.writeFileSync(path.join(B.mc, 'config.json'), JSON.stringify({ capture: { autostart: false }, window: { only_b: 1 } }));
  const PASS = 'orange tractor violin seven';
  const FILE = path.join(T, 'Mimeet setup.mcsetup');
  const secretsIn = (s: string) => [...Object.values(KEYS), PASS].filter((v) => s.includes(v) || s.includes(Buffer.from(v).toString('base64')));

  // 1. export: refused with a short passphrase, then written
  const short = cli(A, ['setup', 'export', '--out', FILE], 'short pass\n');
  rule('short_passphrase_refused', short.code === 2 && !fs.existsSync(FILE), { code: short.code, j: short.j });
  const ex = cli(A, ['setup', 'export', '--out', FILE], PASS + '\n');
  const text = fs.existsSync(FILE) ? fs.readFileSync(FILE, 'utf8') : '';
  rule('export_writes_one_file', ex.code === 0 && !!text && (ex.j.keys as string[])?.length === 4 && !(ex.j.settings as string[]).includes('capture'), { code: ex.code, j: ex.j });
  rule('file_only_for_owner', !!text && (fs.statSync(FILE).mode & 0o777) === 0o600, { mode: text ? (fs.statSync(FILE).mode & 0o777).toString(8) : null });
  rule('no_secret_in_file_or_output', !secretsIn(text + ex.stdout + ex.stderr + short.stdout + short.stderr).length, { found: secretsIn(text + ex.stdout + ex.stderr).length });

  // 2. refusals on Mac B: nothing written
  const nothingOnB = () => Object.keys(KEYS).every((k) => kcRead(B.kc, k) === null) && JSON.parse(fs.readFileSync(path.join(B.mc, 'config.json'), 'utf8')).window.only_b === 1;
  const wrong = cli(B, ['setup', 'import', '--in', FILE], 'orange tractor violin eight\n');
  rule('wrong_passphrase_refused', wrong.code === 1 && /passphrase/.test(String(wrong.j.error)) && nothingOnB(), { code: wrong.code, j: wrong.j });
  const f = JSON.parse(text);
  const flipped = path.join(T, 'flipped.mcsetup'); const d = Buffer.from(f.data, 'base64'); d[5] ^= 1;
  fs.writeFileSync(flipped, JSON.stringify({ ...f, data: d.toString('base64') }));
  const flip = cli(B, ['setup', 'import', '--in', flipped], PASS + '\n');
  rule('changed_byte_refused', flip.code === 1 && nothingOnB(), { code: flip.code, j: flip.j });
  const h = JSON.parse(f.header); const weak = path.join(T, 'weak.mcsetup');
  fs.writeFileSync(weak, JSON.stringify({ ...f, header: JSON.stringify({ ...h, kdf: { ...h.kdf, N: 1 << 15 } }) }));
  const wk = cli(B, ['setup', 'import', '--in', weak], PASS + '\n');
  rule('changed_parameter_refused', wk.code === 1 && nothingOnB(), { code: wk.code, j: wk.j });
  const huge = path.join(T, 'huge.mcsetup');
  fs.writeFileSync(huge, JSON.stringify({ ...f, header: JSON.stringify({ ...h, kdf: { ...h.kdf, N: 1 << 24 } }) }));
  const t0 = Date.now(); const hg = cli(B, ['setup', 'import', '--in', huge], PASS + '\n');
  rule('hostile_parameter_refused_fast', hg.code === 1 && Date.now() - t0 < 5000 && nothingOnB(), { code: hg.code, ms: Date.now() - t0, j: hg.j });
  const other = path.join(T, 'other.json'); fs.writeFileSync(other, '{"hello":1}');
  const ot = cli(B, ['setup', 'import', '--in', other], PASS + '\n');
  rule('other_file_refused', ot.code === 1 && nothingOnB(), { code: ot.code, j: ot.j });

  // 3. import: every key byte for byte, settings merged, capture kept, backup made
  const im = cli(B, ['setup', 'import', '--in', FILE, '--no-restart'], PASS + '\n');
  const got = Object.fromEntries(Object.keys(KEYS).map((k) => [k, kcRead(B.kc, k)]));
  rule('keys_arrive_exactly', im.code === 0 && Object.entries(KEYS).every(([k, v]) => got[k] === v), { code: im.code, j: im.j, same: Object.entries(KEYS).map(([k, v]) => got[k] === v) });
  const cb = JSON.parse(fs.readFileSync(path.join(B.mc, 'config.json'), 'utf8'));
  rule('settings_merged_capture_kept', cb.capture?.autostart === false && cb.owner?.names?.join(',') === 'alex,алекс' && cb.paths?.meetings === '~/meetings-a' && cb.answers?.form === 'full' && cb.window?.text_scale === 1.2 && cb.window?.only_b === 1, { cb });
  const backups = () => fs.readdirSync(B.mc).filter((n) => n.startsWith('config.json.bak-import-'));
  const b1 = backups();
  rule('config_backed_up', b1.length === 1 && JSON.parse(fs.readFileSync(path.join(B.mc, b1[0]!), 'utf8')).window.only_b === 1 && !('owner' in JSON.parse(fs.readFileSync(path.join(B.mc, b1[0]!), 'utf8'))), { b1 });
  rule('no_secret_in_import_output', !secretsIn(im.stdout + im.stderr + wrong.stdout + wrong.stderr).length);

  // 4. a second import (a key changed on A meanwhile) replaces it, and the backup does not overwrite the first
  const NEW = 'sk-ant-api03-' + crypto.randomBytes(24).toString('base64url'); kcWrite(A.kc, 'anthropic', NEW);
  const ex2 = cli(A, ['setup', 'export', '--out', FILE], PASS + '\n');
  const im2 = cli(B, ['setup', 'import', '--in', FILE, '--no-restart'], PASS + '\n');
  rule('second_import_replaces', ex2.code === 0 && im2.code === 0 && kcRead(B.kc, 'anthropic') === NEW && backups().length === 2, { backups: backups() });

  // 5. what the engine reads: the pre-call check on B sees all four keys stored (meetings moved into the test folder first,
  // so the check writes nothing in the real home)
  fs.writeFileSync(path.join(B.mc, 'config.json'), JSON.stringify({ ...cb, paths: { meetings: path.join(B.mc, 'meetings') } }));
  const pf = spawnSync(process.execPath, ['--experimental-strip-types', path.join(ROOT, 'engine/src/main.ts'), 'prep', 'init', '--title', 'Check', '--start', new Date(Date.now() + 3_600_000).toISOString(), '--app', 'zoom'],
    { encoding: 'utf8', env: { ...process.env, MC_HOME: B.mc, MC_KEYCHAIN: B.kc } });
  const slug = (() => { try { return JSON.parse(pf.stdout.trim().split('\n').at(-1)!).slug; } catch { return ''; } })();
  const pre = cli(B, ['preflight', '--slug', String(slug)], '');
  const keyItems = ((pre.j.items as { id: string; state: string }[]) ?? []).filter((i) => i.id.startsWith('key_'));
  rule('engine_sees_keys_on_b', keyItems.length === 5 && keyItems.every((i) => i.state === 'green'), { keyItems });   // 4 moved keys and the optional Pokee row

  // 6. an export with no keys at all is refused
  const C = mac('C'); if (searchList() !== list0) execFileSync('security', ['list-keychains', '-d', 'user', '-s', ...list0.split('\n').map((l) => l.trim().replace(/^"|"$/g, '')).filter(Boolean)]);
  const none = cli(C, ['setup', 'export', '--out', path.join(T, 'none.mcsetup')], PASS + '\n');
  rule('no_keys_refused', none.code === 1 && !fs.existsSync(path.join(T, 'none.mcsetup')), { j: none.j });
} finally {
  for (const n of ['A', 'B', 'C']) spawnSync('security', ['delete-keychain', path.join(T, n, 'test.keychain')]);
  if (searchList() !== list0) execFileSync('security', ['list-keychains', '-d', 'user', '-s', ...list0.split('\n').map((l) => l.trim().replace(/^"|"$/g, '')).filter(Boolean)]);
  rule('login_keychain_and_search_list_untouched', searchList() === list0 && loginItems() === login0);
  fs.rmSync(T, { recursive: true, force: true });
}
R.all_pass = Object.values(R.rules).every((r) => (r as { pass: boolean }).pass);
fs.writeFileSync(out, JSON.stringify(R, null, 2));
console.log(R.all_pass ? 'ALL PASS' : 'SOME FAIL');
process.exit(R.all_pass ? 0 : 1);
