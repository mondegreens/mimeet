// Live loudness per side for the window's speaker rows (a waveform per person while they talk). Each 100 ms
// chunk the audio feed already reads becomes one bar, 0..1 (−55 dBFS → 0, −10 dBFS → 1; capture's speech floor −45 dBFS ≈ 0.22).
// The bars go to the main window only, about 10 times a second, without a seq: a picture, never replayed, so it can neither
// push cards out of the replay buffer nor reach the floating hint. Local arithmetic only: no service sees it, nothing is billed.
import type { Chunk } from './types.ts';

export const LEVEL_FLOOR_DB = -55, LEVEL_TOP_DB = -10;

/** One chunk's loudness as 0..1, two decimals. */
export function levelOf(pcm: Int16Array): number {
  let sq = 0;
  for (let i = 0; i < pcm.length; i++) sq += pcm[i] * pcm[i];
  const rms = Math.sqrt(sq / Math.max(1, pcm.length)) / 32768;
  const db = rms > 0 ? 20 * Math.log10(rms) : -200;
  return Math.round(Math.min(1, Math.max(0, (db - LEVEL_FLOOR_DB) / (LEVEL_TOP_DB - LEVEL_FLOOR_DB))) * 100) / 100;
}

export type LevelBar = { s: number; v: number };          // s: the chunk's first ring sample (the speaker map keys on it)

/** Collects the bars that arrived since the last take, per channel. */
export class LevelMeter {
  private pending: Record<'mic' | 'remote', LevelBar[]> = { mic: [], remote: [] };
  add(c: Chunk): void { const q = this.pending[c.channel]; q.push({ s: c.first, v: levelOf(c.pcm) }); if (q.length > 50) q.splice(0, q.length - 50); }
  /** The bars since the last call, or null when none arrived (capture off or between calls). */
  take(): { mic: LevelBar[]; remote: LevelBar[] } | null {
    const out = this.pending; if (!out.mic.length && !out.remote.length) return null;
    this.pending = { mic: [], remote: [] }; return out;
  }
}
