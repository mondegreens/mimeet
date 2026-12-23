// Evidence for a lane's Automatic stock voice: the pitch (fundamental frequency) of the lane's own source, the person's microphone
// for Speak and the call for Listen, measured on this Mac from audio the worker already reads. It is evidence only: a lane never
// waits for it, a missing measurement keeps the plan's default voice, and the worker reads it only when a parent opens, so a voice
// never changes inside a parent. Lower voices of adults sit at about 85–155 Hz, higher ones at about 165–255 Hz.

/** Analysis runs on audio reduced to this rate: enough for pitch up to MAX_HZ, cheap enough for the event loop. */
const ANALYSIS_RATE = 8000;
const FRAME = (ANALYSIS_RATE * 40) / 1000;
const HOP = (ANALYSIS_RATE * 20) / 1000;
const MIN_HZ = 70;
const MAX_HZ = 350;
const MIN_LAG = Math.floor(ANALYSIS_RATE / MAX_HZ);
const MAX_LAG = Math.ceil(ANALYSIS_RATE / MIN_HZ);
/** RMS below this (16-bit scale) is silence or a masked command interval. */
const SILENCE_RMS = 400;
/** Normalized autocorrelation below this is not voiced. */
const VOICED_CORRELATION = 0.5;
/** A periodic sound correlates almost as well at every multiple of its period, so the strongest lag can read an octave or more low:
 *  the shortest lag whose local peak reaches this share of the best is the period. */
const PEAK_SHARE = 0.9;
const FRAME_MS = 20;

/** No choice before this much voiced sound, except for a clearly higher or lower voice. */
const CHOOSE_MS = 1500;
/** From this much voiced sound the choice changes only on clear evidence: one stable voice per lane, never one per speaker. */
const SETTLED_MS = 3000;
/** The share of everything heard that must lie on the other side of the split before a settled voice changes. The first seconds may
 *  hold someone else (another person near the microphone), so a first choice can be wrong; a short remark never reaches it. */
const CHANGE_SHARE = 0.6;
/** Past this much voiced sound the older half counts half: the voice still follows whoever speaks now, minutes into a call. */
const MEMORY_MS = 300_000;
const CLEARLY_LOWER_HZ = 150;
const CLEARLY_HIGHER_HZ = 185;
/** The split for voices in the band both share: a voice there more often fits the higher stock voice. */
const SPLIT_HZ = 165;

export type PitchPreset = 'higher' | 'lower';

/** The pitch of each voiced frame of audio at ANALYSIS_RATE, by normalized autocorrelation. */
export function pitchFrames(pcm: Int16Array): number[] {
  const out: number[] = [];
  for (let s = 0; s + FRAME + MAX_LAG <= pcm.length; s += HOP) {
    let energy = 0;
    for (let i = s; i < s + FRAME; i++) energy += pcm[i]! * pcm[i]!;
    if (Math.sqrt(energy / FRAME) < SILENCE_RMS) continue;
    const correlation = (lag: number): number => {
      let c = 0, e2 = 0;
      for (let i = s; i < s + FRAME; i++) { c += pcm[i]! * pcm[i + lag]!; e2 += pcm[i + lag]! * pcm[i + lag]!; }
      return c / Math.sqrt(energy * e2 || 1);
    };
    const values: number[] = [];
    let best = 0;
    for (let lag = MIN_LAG; lag <= MAX_LAG; lag++) { const v = correlation(lag); values.push(v); if (v > best) best = v; }
    if (best < VOICED_CORRELATION) continue;
    let period = 0;
    for (let i = 0; i < values.length && !period; i++) {
      const v = values[i]!, peak = (i === 0 || v >= values[i - 1]!) && (i === values.length - 1 || v >= values[i + 1]!);
      if (peak && v >= PEAK_SHARE * best) period = MIN_LAG + i;
    }
    out.push(ANALYSIS_RATE / period);
  }
  return out;
}

/** A lane's pitch evidence over the call. Bounded: a frame tail and two sums are kept. */
export class PitchEvidence {
  private tail = new Int16Array(0);
  private decimation: { rate: number; factor: number; acc: number; n: number } | null = null;
  /** voiced sound heard on each side of the split */
  private readonly heardMs: Record<PitchPreset, number> = { higher: 0, lower: 0 };
  private choice: PitchPreset | null = null;

  /** The preset the evidence supports now, or null while there is not enough of it. */
  get preset(): PitchPreset | null { return this.choice; }

  /** Mono 16-bit source audio at `rate`. */
  add(pcm: Int16Array, rate: number): void {
    const reduced = this.reduce(pcm, rate);
    if (!reduced.length) return;
    const joined = new Int16Array(this.tail.length + reduced.length);
    joined.set(this.tail); joined.set(reduced, this.tail.length);
    const frames = Math.max(0, Math.floor((joined.length - FRAME - MAX_LAG) / HOP) + 1);
    for (const hz of pitchFrames(joined)) this.observe(hz);
    this.tail = joined.slice(frames * HOP);
  }

  /** Averages each group of `rate / ANALYSIS_RATE` samples; a rate that is not a multiple of it keeps the nearest whole factor. */
  private reduce(pcm: Int16Array, rate: number): Int16Array {
    if (!this.decimation || this.decimation.rate !== rate) {
      this.decimation = { rate, factor: Math.max(1, Math.round(rate / ANALYSIS_RATE)), acc: 0, n: 0 };
      this.tail = new Int16Array(0);
    }
    const d = this.decimation, out = new Int16Array(Math.ceil((pcm.length + d.n) / d.factor));
    let o = 0;
    for (let i = 0; i < pcm.length; i++) {
      d.acc += pcm[i]!; d.n++;
      if (d.n === d.factor) { out[o++] = Math.round(d.acc / d.factor); d.acc = 0; d.n = 0; }
    }
    return out.subarray(0, o);
  }

  private observe(hz: number): void {
    const side: PitchPreset = hz >= SPLIT_HZ ? 'higher' : 'lower', h = this.heardMs;
    h[side] += FRAME_MS;
    const heard = h.higher + h.lower;
    if (heard < CHOOSE_MS) {
      if (this.choice === null && (hz >= CLEARLY_HIGHER_HZ || hz <= CLEARLY_LOWER_HZ)) this.choice = side;
      return;
    }
    const more: PitchPreset = h.higher >= h.lower ? 'higher' : 'lower';
    if (heard < SETTLED_MS || this.choice === null || h[more] >= CHANGE_SHARE * heard) this.choice = more;
    if (heard >= MEMORY_MS) { h.higher /= 2; h.lower /= 2; }
  }
}
