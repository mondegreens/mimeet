// Your own voice for Speak as, made in Mimeet (voice/clone.ts), on an ElevenLabs mock that answers as the real API does
// (POST /v1/voices/add, multipart). The failure a user would see: the voice is never made, or a refusal (no
// plan, wrong key, bad recording) shows as a meaningless error, or a request goes out with no key.
// Success criteria, set before the run:
//  VC1  a recording and a key: one multipart request with the key, the name and the file; the voice id comes back
//  VC2  no key: no request; the message names the ElevenLabs key
//  VC3  a plan without cloning (403): the message says the plan lacks cloning and where plans are listed; VC3b the same as 401
//  VC4  a refused key (401) and an unusable recording (400) are told apart, each in plain words
//  VC5  `copilot voice-out clone` end to end (temp keychain): the window's command returns the voice id
//  VC6  `copilot voice-out languages`, which fills the language menu of setup, names what the voice speaks with no key at all
// Usage: node --experimental-strip-types tests/engine/voice-clone.ts <out.json>
import '../persona.mts';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const PORT = 19371;
// the service address is a test seam, honoured only in test mode: without it the requests would go to the real service
process.env.COPILOT_TEST = '1';
process.env.MC_ELEVENLABS_API_URL = `http://127.0.0.1:${PORT}`;
const { cloneVoice } = await import('../../engine/src/voice/clone.ts');

const results: { id: string; criterion: string; status: 'PASS' | 'FAIL'; detail?: unknown }[] = [];
const check = (id: string, criterion: string, ok: boolean, detail?: unknown) => { results.push({ id, criterion, status: ok ? 'PASS' : 'FAIL', detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${criterion} ${JSON.stringify(detail ?? '')}`); };

let mode: 'ok' | 'plan' | 'plan_401' | 'key' | 'audio' = 'ok';
const seen: { key: string; type: string; hasName: boolean; hasFile: boolean }[] = [];
const srv = http.createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c.toString('latin1');
  seen.push({ key: String(req.headers['xi-api-key'] ?? ''), type: String(req.headers['content-type'] ?? ''), hasName: /name="name"\r\n\r\nMy voice/.test(raw), hasFile: /name="files"; filename="my-voice\.wav"/.test(raw) });
  const send = (code: number, o: object) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (req.url !== '/v1/voices/add' || req.method !== 'POST') return send(404, { detail: 'not found' });
  if (!String(req.headers['xi-api-key'] ?? '')) return send(401, { detail: { status: 'invalid_api_key', message: 'Invalid API key' } });   // the real API refuses a missing key
  if (mode === 'key') return send(401, { detail: { status: 'invalid_api_key', message: 'Invalid API key' } });
  if (mode === 'plan_401') return send(401, { detail: { status: 'can_not_use_instant_voice_cloning', message: 'Your subscription does not include instant voice cloning.' } });
  if (mode === 'plan') return send(403, { detail: { status: 'can_not_use_instant_voice_cloning', message: 'Your subscription does not include instant voice cloning.' } });
  if (mode === 'audio') return send(400, { detail: { status: 'voice_too_short', message: 'The audio is too short.' } });
  return send(200, { voice_id: 'mockVoice123', requires_verification: false });
});
await new Promise<void>((r) => srv.listen(PORT, '127.0.0.1', () => r()));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-voice-clone-')), file = path.join(root, 'my-voice.wav');
fs.writeFileSync(file, Buffer.alloc(44 + 16000 * 2));   // a WAV-sized file; the mock reads the form, not the sound
try {
  const r1 = await cloneVoice({ key: 'test-el', file, name: 'My voice (Mimeet)' });
  check('VC1', 'a recording and a key: one request with the key, name and file; the voice id comes back', r1.ok && (r1 as { voice_id: string }).voice_id === 'mockVoice123' && seen.length === 1 && seen[0]!.key === 'test-el' && /multipart\/form-data/.test(seen[0]!.type) && seen[0]!.hasName && seen[0]!.hasFile, { r1, seen });
  const n = seen.length; const r2 = await cloneVoice({ key: '', file, name: 'x' });
  check('VC2', 'no key: no request; the message names the ElevenLabs key', !r2.ok && seen.length === n && /ElevenLabs key/.test((r2 as { message: string }).message), r2);
  mode = 'plan'; const r3 = await cloneVoice({ key: 'test-el', file, name: 'My voice (Mimeet)' });
  check('VC3', 'a plan without cloning: says the plan lacks cloning and where plans are listed', !r3.ok && (r3 as { reason: string }).reason === 'plan' && /does not include voice cloning; elevenlabs\.io\/pricing/.test((r3 as { message: string }).message), r3);
  // the same refusal as HTTP 401 (which code the service uses is not documented): still the plan, never "refused the key"
  mode = 'plan_401'; const r3b = await cloneVoice({ key: 'test-el', file, name: 'My voice (Mimeet)' });
  check('VC3b', 'a plan without cloning answered as 401: still says the plan, not the key', !r3b.ok && (r3b as { reason: string }).reason === 'plan', r3b);
  mode = 'key'; const r4a = await cloneVoice({ key: 'test-el', file, name: 'My voice (Mimeet)' });
  mode = 'audio'; const r4b = await cloneVoice({ key: 'test-el', file, name: 'My voice (Mimeet)' });
  check('VC4', 'a refused key and an unusable recording are told apart, in plain words', !r4a.ok && (r4a as { reason: string }).reason === 'key' && !r4b.ok && (r4b as { reason: string }).reason === 'audio' && /too short/.test((r4b as { message: string }).message), { r4a, r4b });
  mode = 'ok';
  const KC = path.join(root, 'kc.keychain-db'); execFileSync('security', ['create-keychain', '-p', 'test', KC]);
  execFileSync('security', ['add-generic-password', '-s', 'meeting-copilot', '-a', 'elevenlabs', '-w', 'test-el', KC]);
  const mc = path.join(root, 'mc'); fs.mkdirSync(mc); fs.writeFileSync(path.join(mc, 'config.json'), '{}');
  const MAIN = path.resolve(import.meta.dirname, '../../engine/src/main.ts');
  let out = '';
  // async: the mock server lives in this process, so a blocking call would never get its answer
  try { out = (await promisify(execFile)(process.execPath, ['--experimental-strip-types', MAIN, 'voice-out', 'clone', '--file', file, '--name', 'My voice (Mimeet)'], { env: { ...process.env, MC_HOME: mc, MC_KEYCHAIN: KC }, encoding: 'utf8', timeout: 60_000 })).stdout; } catch (e) { out = String((e as { stdout?: string }).stdout ?? e); }
  const j = (() => { try { return JSON.parse(out.slice(out.indexOf('{'))); } catch { return null; } })();
  check('VC5', '`copilot voice-out clone` returns the voice id', j?.ok === true && j?.voice_id === 'mockVoice123', j ?? out.slice(0, 200));
  const bare = path.join(root, 'none.keychain-db');
  const listed = JSON.parse((await promisify(execFile)(process.execPath, ['--experimental-strip-types', MAIN, 'voice-out', 'languages'], { env: { ...process.env, MC_HOME: mc, MC_KEYCHAIN: bare }, encoding: 'utf8', timeout: 60_000 })).stdout) as { languages?: { tag: string; name: string }[] };
  const languages = listed.languages ?? [], tags = languages.map((l) => l.tag);
  check('VC6', 'the languages of the translated voice are listed, each once and by name, with no key', ['en', 'de', 'ja', 'uk'].every((t) => tags.includes(t)) && new Set(tags).size === tags.length && languages.every((l) => l.name && l.name !== l.tag), { count: tags.length, unnamed: languages.filter((l) => !l.name || l.name === l.tag) });
  try { execFileSync('security', ['delete-keychain', KC]); } catch { /* gone */ }
} finally { srv.close(); fs.rmSync(root, { recursive: true, force: true }); }
const all_pass = results.every((r) => r.status === 'PASS');
const outFile = process.argv[2]; if (outFile) fs.writeFileSync(outFile, JSON.stringify({ suite: 'voice-clone', all_pass, results }, null, 1));
process.exit(all_pass ? 0 : 1);
