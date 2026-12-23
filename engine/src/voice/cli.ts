// `copilot voice-out …`: free checks of the virtual-microphone path on this Mac, and making the person's voice.
//   devices                   output devices the legacy player can write to, and whether the configured virtual microphone is one
//   tone [--device UID]       a quiet 2 s tone into the virtual microphone (record it with the virtual device as the input)
//   clone --file F --name N   the person's own voice from a recording made in the window (voice/clone.ts)
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { cloneVoice } from './clone.ts';

const DEFAULT_DEVICE = 'BlackHole2ch_UID';
const TONE_TIMEOUT_MS = 15_000;

/** The legacy player shipped beside the bundled Node; a test run may use this checkout's release build. */
function voiceoutBin(): string | null {
  const shipped = path.join(path.dirname(process.execPath), 'copilot-voiceout');
  const candidates = [shipped, ...(process.env.COPILOT_TEST === '1' ? [path.resolve(import.meta.dirname, '../../../swift/.build/release/copilot-voiceout')] : [])];
  return candidates.find((p) => { try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; } }) ?? null;
}

function configuredDevice(mc: string): string {
  try {
    const device: unknown = JSON.parse(fs.readFileSync(path.join(mc, 'config.json'), 'utf8'))?.voice_out?.device;
    return typeof device === 'string' && device.trim() ? device.trim() : DEFAULT_DEVICE;
  } catch {
    return DEFAULT_DEVICE;
  }
}

function lastJson(stdout: string): Record<string, unknown> {
  const line = stdout.trim().split('\n').at(-1) ?? '';
  try { return JSON.parse(line) as Record<string, unknown>; } catch { return { error: 'copilot-voiceout gave no result' }; }
}

export async function voiceOutCmd(sub: string, a: (k: string) => string | undefined, _argv: string[], o: { mc: string; key: (name: string) => string }): Promise<[object, number]> {
  if (sub === 'clone') {
    const r = await cloneVoice({ key: o.key('elevenlabs'), file: a('--file') ?? '', name: a('--name') ?? 'My voice (Mimeet)' });
    return [r, r.ok ? 0 : 1];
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
  return [{ error: 'usage: voice-out devices | tone [--device UID] | clone --file F --name N' }, 2];
}
