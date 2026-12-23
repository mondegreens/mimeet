// The setup of this Mac carried to another Mac without typing the keys again.
// `copilot setup export --out F` writes one file locked with a passphrase the person chooses: the four service keys
// from the Keychain and config.json (the person's names, the meetings folder, the window and answer preferences; never `capture`,
// since recording by itself is each Mac's own choice). `copilot setup import --in F` on the other Mac opens it with the same
// passphrase, writes the keys into that Mac's Keychain and merges the settings (config.json saved first as a backup).
// The file: a JSON envelope; its `header` (format, version, scrypt parameters and salt, AES-256-GCM nonce) is authenticated
// as the cipher's additional data, so a changed parameter fails like a wrong passphrase. scrypt N=2^17, r=8, p=1 (128 MiB,
// about half a second here) makes each passphrase guess slow for anyone who copies the file.
// Secrets: keys travel to and from `security` on stdin (never in a process list), are never printed or logged; the CLI's
// answer names keys, never values. Tests: MC_KEYCHAIN names a temporary keychain, MC_HOME a temporary data folder.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const KEY_NAMES = ['anthropic', 'elevenlabs', 'deepgram', 'soniox', 'pokee'] as const;
const SERVICE = 'meeting-copilot';
const FORMAT = 'meeting-copilot-setup';
export const MIN_PASSPHRASE = 12;
/** Settings that stay on each Mac: recording by itself (capture.autostart) is decided per Mac. */
const LOCAL_ONLY = new Set(['capture']);
const KDF = { name: 'scrypt', N: 1 << 17, r: 8, p: 1 } as const;
const MAXMEM = 256 * 1024 * 1024;

type Header = { format: string; v: number; kdf: { name: string; N: number; r: number; p: number; salt: string }; cipher: string; iv: string; made: string };
type Payload = { keys: Record<string, string>; config: Record<string, unknown>; made: string };
export type Refusal = { error: string };

const kcArgs = (args: string[]) => (process.env.MC_KEYCHAIN ? [...args, process.env.MC_KEYCHAIN] : args);
export function keyRead(name: string): string {
  try { return execFileSync('security', kcArgs(['find-generic-password', '-s', SERVICE, '-a', name, '-w']), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).replace(/\n$/, ''); }
  catch { return ''; }
}
/** Writes one key the way Settings › Keys does: `security -i` with the command on stdin, `security` as the item's creator
 *  (so the engine, which reads through `security`, gets it without a prompt); -U replaces a key already stored. */
function keyWrite(name: string, value: string): boolean {
  const q = (x: string) => '"' + x.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
  const kc = process.env.MC_KEYCHAIN ? ' ' + q(process.env.MC_KEYCHAIN) : '';
  try { execFileSync('security', ['-i'], { input: `add-generic-password -U -s ${SERVICE} -a ${name} -l ${q('Mimeet: ' + name)} -j ${q('Mimeet service key')} -w ${q(value)}${kc}\n`, stdio: ['pipe', 'ignore', 'ignore'] }); }
  catch { return false; }
  return keyRead(name) === value;
}
/** A key as the services issue them: printable ASCII without spaces. Anything else in a file is refused, not stored. */
const keyShaped = (v: unknown): v is string => typeof v === 'string' && /^[\x21-\x7e]{1,512}$/.test(v);

function deriveKey(pass: string, salt: Buffer, k: { N: number; r: number; p: number }): Buffer {
  return crypto.scryptSync(pass.normalize('NFC'), salt, 32, { N: k.N, r: k.r, p: k.p, maxmem: MAXMEM });
}
function tilde(p: string): string { const h = os.homedir(); return p === h ? '~' : p.startsWith(h + '/') ? '~' + p.slice(h.length) : p; }
function readConfig(mc: string): Record<string, unknown> {
  try { const c = JSON.parse(fs.readFileSync(path.join(mc, 'config.json'), 'utf8')); return c && typeof c === 'object' && !Array.isArray(c) ? c : {}; } catch { return {}; }
}
function writeAtomic(file: string, text: string, mode = 0o644): void {
  const tmp = `${file}.tmp-${process.pid}`; fs.writeFileSync(tmp, text, { mode }); fs.renameSync(tmp, file);
}

/** The settings carried over: config.json without the per-Mac sections; the meetings folder written as ~/… when it is
 *  inside the home folder, so it lands in the other Mac's home even under another user name. */
function portableConfig(c: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(c)) if (!LOCAL_ONLY.has(k)) out[k] = v;
  const paths = out.paths as Record<string, unknown> | undefined;
  if (paths && typeof paths.meetings === 'string') out.paths = { ...paths, meetings: tilde(paths.meetings) };
  return out;
}

export function exportSetup(mc: string, outFile: string, pass: string): [object, number] {
  if (pass.length < MIN_PASSPHRASE) return [{ error: `the passphrase needs at least ${MIN_PASSPHRASE} characters (four words are easy to type and hard to guess)` }, 2];
  const keys: Record<string, string> = {};
  for (const k of KEY_NAMES) { const v = keyRead(k); if (v) keys[k] = v; }
  if (!Object.keys(keys).length) return [{ error: 'no keys are stored on this Mac: add them in Settings › Keys first' }, 1];
  const config = portableConfig(readConfig(mc));
  const made = new Date().toISOString();
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const header: Header = { format: FORMAT, v: 1, kdf: { ...KDF, salt: salt.toString('base64') }, cipher: 'aes-256-gcm', iv: iv.toString('base64'), made };
  const headerText = JSON.stringify(header);
  const c = crypto.createCipheriv('aes-256-gcm', deriveKey(pass, salt, KDF), iv);
  c.setAAD(Buffer.from(headerText, 'utf8'));
  const data = Buffer.concat([c.update(Buffer.from(JSON.stringify({ keys, config, made } satisfies Payload), 'utf8')), c.final()]);
  const file = { header: headerText, tag: c.getAuthTag().toString('base64'), data: data.toString('base64'),
    note: 'Mimeet setup, locked with a passphrase. Open it on the other Mac: Settings › Keys › Bring from another Mac. Delete it from both Macs afterwards.' };
  fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
  writeAtomic(outFile, JSON.stringify(file, null, 2) + '\n', 0o600);
  return [{ written: path.resolve(outFile), keys: Object.keys(keys), missing_keys: KEY_NAMES.filter((k) => !keys[k]), settings: Object.keys(config) }, 0];
}

function openFile(inFile: string, pass: string): Payload | Refusal {
  let f: { header?: unknown; tag?: unknown; data?: unknown };
  try { f = JSON.parse(fs.readFileSync(inFile, 'utf8')); } catch { return { error: 'this is not a Mimeet setup file (it could not be read)' }; }
  if (typeof f.header !== 'string' || typeof f.tag !== 'string' || typeof f.data !== 'string') return { error: 'this is not a Mimeet setup file' };
  let h: Header; try { h = JSON.parse(f.header); } catch { return { error: 'this is not a Mimeet setup file' }; }
  if (h.format !== FORMAT) return { error: 'this is not a Mimeet setup file' };
  if (h.v !== 1 || h.cipher !== 'aes-256-gcm' || h.kdf?.name !== 'scrypt') return { error: 'this setup file was made by a newer Mimeet: update this Mac first' };
  // parameters a crafted file could use to hang or exhaust this Mac are refused before any work
  const { N, r, p } = h.kdf;
  if (![1 << 15, 1 << 16, 1 << 17, 1 << 18].includes(N) || r !== 8 || p !== 1) return { error: 'the setup file is damaged' };
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', deriveKey(pass, Buffer.from(h.kdf.salt, 'base64'), { N, r, p }), Buffer.from(h.iv, 'base64'));
    d.setAAD(Buffer.from(f.header, 'utf8')); d.setAuthTag(Buffer.from(f.tag, 'base64'));
    const plain = Buffer.concat([d.update(Buffer.from(f.data, 'base64')), d.final()]);
    const j = JSON.parse(plain.toString('utf8')) as Payload;
    if (!j || typeof j.keys !== 'object' || typeof j.config !== 'object') return { error: 'the setup file is damaged' };
    return j;
  } catch { return { error: 'the passphrase does not open this file (or the file was changed on the way): try again' }; }
}

/** A backup name that never overwrites an earlier one (config.json.bak-import-2027-01-02, then -2, -3 …). */
function backupName(cfg: string): string {
  const base = `${cfg}.bak-import-${new Date().toISOString().slice(0, 10)}`;
  let n = base, i = 2; while (fs.existsSync(n)) n = `${base}-${i++}`;
  return n;
}

export function importSetup(mc: string, inFile: string, pass: string): [object, number] {
  if (!fs.existsSync(inFile)) return [{ error: `no file at ${inFile}` }, 2];
  const j = openFile(inFile, pass);
  if ('error' in j) return [j, 1];
  const stored: string[] = [], failed: string[] = [], skipped: string[] = [];
  for (const k of KEY_NAMES) {
    const v = j.keys[k]; if (v === undefined) continue;
    if (!keyShaped(v)) { skipped.push(k); continue; }
    (keyWrite(k, v) ? stored : failed).push(k);
  }
  // settings: each section from the other Mac replaces the same keys here; keys only this Mac has stay; capture never moves
  const cfgFile = path.join(mc, 'config.json');
  const local = readConfig(mc); const merged: Record<string, unknown> = { ...local }; const settings: string[] = [];
  for (const [k, v] of Object.entries(j.config ?? {})) {
    if (LOCAL_ONLY.has(k)) continue;
    const lv = local[k];
    merged[k] = v && typeof v === 'object' && !Array.isArray(v) && lv && typeof lv === 'object' && !Array.isArray(lv) ? { ...lv, ...v } : v;
    settings.push(k);
  }
  let backup: string | null = null;
  if (settings.length) {
    fs.mkdirSync(mc, { recursive: true });
    if (fs.existsSync(cfgFile)) { backup = backupName(cfgFile); fs.copyFileSync(cfgFile, backup); }
    writeAtomic(cfgFile, JSON.stringify(merged, null, 2) + '\n');
  }
  const res = { keys: stored, failed_keys: failed, refused_keys: skipped, settings, config_backup: backup, made: j.made };
  return [res, failed.length || skipped.length ? 1 : 0];
}
