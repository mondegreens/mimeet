// `copilot voice-out …`: free checks of the virtual-microphone path on this Mac, and making the person's voice.
//   devices                   output devices the legacy player can write to, and whether the configured virtual microphone is one
//   tone [--device UID]       a quiet 2 s tone into the virtual microphone (record it with the virtual device as the input)
//   languages                 the languages a voice can speak, as the window lists them
//   try --file F --to LANG --out W   a few recorded words, translated and spoken as in a call (voice/try-out.ts); paid
//   hear --file F             words said into a text field, written down (voice/dictation.ts); paid
//   clone --file F --name N   the person's own voice from a recording made in the window (voice/clone.ts)
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { call } from '../models/anthropic.ts';
import { SpendLedger, pricesFile } from '../models/spend.ts';
import { cloneVoice } from './clone.ts';
import { DICTATION, dictate } from './dictation.ts';
import { readVoiceOutUrls } from './interfaces.ts';
import { isSelectable, targetOptions } from './route-resolver.ts';
import { TRY_OUT, tryOut } from './try-out.ts';

const DEFAULT_DEVICE = 'BlackHole2ch_UID';
const TONE_TIMEOUT_MS = 15_000;

/** The legacy player shipped beside the bundled Node; a test run may use this checkout's release build. */
function voiceoutBin(): string | null {
  const shipped = path.join(path.dirname(process.execPath), 'copilot-voiceout');
  const candidates = [shipped, ...(process.env.COPILOT_TEST === '1' ? [path.resolve(import.meta.dirname, '../../../swift/.build/release/copilot-voiceout')] : [])];
  return candidates.find((p) => { try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; } }) ?? null;
}

function readConfig(mc: string): Record<string, unknown> {
  try {
    const config: unknown = JSON.parse(fs.readFileSync(path.join(mc, 'config.json'), 'utf8'));
    return config && typeof config === 'object' ? config as Record<string, unknown> : {};
  } catch { return {}; }
}
function configuredDevice(mc: string): string {
  const device = (readConfig(mc).voice_out as { device?: unknown } | undefined)?.device;
  return typeof device === 'string' && device.trim() ? device.trim() : DEFAULT_DEVICE;
}

function lastJson(stdout: string): Record<string, unknown> {
  const line = stdout.trim().split('\n').at(-1) ?? '';
  try { return JSON.parse(line) as Record<string, unknown>; } catch { return { error: 'copilot-voiceout gave no result' }; }
}

const spendLedger = (meetings: string): SpendLedger => new SpendLedger(path.join(meetings, 'spend.sqlite'), pricesFile());
/** The recording the window made; empty when it cannot be read, which its reader reports. */
function recordingAt(file: string | undefined): Buffer {
  try { return fs.readFileSync(file ?? ''); } catch { return Buffer.alloc(0); }
}

export async function voiceOutCmd(sub: string, a: (k: string) => string | undefined, _argv: string[], o: { mc: string; key: (name: string) => string; meetings: () => string }): Promise<[object, number]> {
  if (sub === 'clone') {
    const r = await cloneVoice({ key: o.key('elevenlabs'), file: a('--file') ?? '', name: a('--name') ?? 'My voice (Mimeet)' });
    return [r, r.ok ? 0 : 1];
  }
  if (sub === 'try') {
    const config = readConfig(o.mc), baseUrl = readVoiceOutUrls(config).urls.anthropic;
    const ledger = spendLedger(o.meetings());
    const r = await tryOut({ recording: recordingAt(a('--file')), target: a('--to') ?? '', config, key: o.key, onUsage: (records) => { for (const u of records) ledger.recordUsage(TRY_OUT, u); },
      callFn: baseUrl === null ? call : (key, req, opt) => call(key, req, { ...opt, baseUrl }) });
    if (!r.ok) return [r, 1];
    const { sound, ...said } = r;
    fs.writeFileSync(a('--out') ?? '', sound, { mode: 0o600 });
    return [said, 0];
  }
  if (sub === 'hear') {
    const ledger = spendLedger(o.meetings());
    const r = await dictate({ recording: recordingAt(a('--file')), config: readConfig(o.mc), key: o.key, onUsage: (records) => { for (const u of records) ledger.recordUsage(DICTATION, u); } });
    return [r, r.ok ? 0 : 1];
  }
  if (sub === 'languages') {
    const spoken = targetOptions({}).filter((t) => t.lanes.length > 0 && isSelectable(t.status));
    return [{ languages: spoken.map((t) => ({ tag: t.bcp47, name: t.label })) }, 0];
  }
  const bin = voiceoutBin();
  if (!bin) return [{ error: 'copilot-voiceout is missing from this build' }, 1];
  const device = a('--device') ?? configuredDevice(o.mc);
  if (sub === 'devices') {
    const r = spawnSync(bin, ['devices'], { encoding: 'utf8' });
    if (r.status !== 0) return [{ error: 'copilot-voiceout could not list the devices' }, 1];
    const list = r.stdout.split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l) as { uid: string }]; } catch { return []; } });
    return [{ devices: list, configured: device, found: list.some((d) => d.uid === device) }, 0];
  }
  if (sub === 'tone') {
    const r = spawnSync(bin, ['tone', '--device', device, '--seconds', a('--seconds') ?? '2'], { encoding: 'utf8', timeout: TONE_TIMEOUT_MS });
    return [lastJson(r.stdout), r.status === 0 ? 0 : 1];
  }
  return [{ error: 'usage: voice-out languages | devices | tone [--device UID] | try --file F --to LANG --out W | hear --file F | clone --file F --name N' }, 2];
}
