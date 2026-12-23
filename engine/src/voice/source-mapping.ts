// Numeric mapping between capture views. A sample of one view maps to another view, a raw recording or a wall-clock moment through
// each view's host anchor and its actual rate, never through a feed position or a fixed rate.
import { parseHostNs, type HostNs, type MetadataWord, type SampleRange, type SourceRef } from './interfaces.ts';
import type { CaptureClock } from './source-clock.ts';

export type AnchorView = { sample_rate: number; anchor_sample: number; anchor_ns: HostNs };
export const anchorOf = (ref: SourceRef): AnchorView => ({ sample_rate: ref.sample_rate, anchor_sample: ref.anchor.sample, anchor_ns: ref.anchor.host_ns });

/** A sample of one view as the same host moment in another view (fractional; the caller rounds a start down and an end up). */
export function mapViewSample(sample: number, from: AnchorView, to: AnchorView): number {
  if (!(from.sample_rate > 0) || !(to.sample_rate > 0)) throw new Error('invalid_sample_rate');
  const anchorDeltaNs = Number(parseHostNs(from.anchor_ns) - parseHostNs(to.anchor_ns));
  return to.anchor_sample + anchorDeltaNs * to.sample_rate / 1e9 + (sample - from.anchor_sample) * to.sample_rate / from.sample_rate;
}
export function mapRange(r: SampleRange, from: AnchorView, to: AnchorView): SampleRange {
  const first = Math.max(0, Math.floor(mapViewSample(r.first, from, to)));
  return { first, end_exclusive: Math.max(first, Math.ceil(mapViewSample(r.end_exclusive, from, to))) };
}
/** The host time of a sample of `ref`, as capture's clock. */
export function sampleHostNs(ref: SourceRef, sample: number): bigint {
  return parseHostNs(ref.anchor.host_ns) + BigInt(Math.round((sample - ref.anchor.sample) * 1e9 / ref.sample_rate));
}
/** A source range in the raw recording, for transcript seeks, pitch and voice-print requests: processing delay included. */
export function rawRange(ref: SourceRef, r: SampleRange): SampleRange | null {
  if (!ref.raw_map) return null;
  const delayed = { first: Math.max(0, r.first - ref.processing_delay_frames), end_exclusive: Math.max(0, r.end_exclusive - ref.processing_delay_frames) };
  return mapRange(delayed, anchorOf(ref), { sample_rate: ref.raw_map.sample_rate, anchor_sample: ref.raw_map.anchor_sample, anchor_ns: ref.raw_map.anchor_ns });
}
/** Provider words of a master-view final in a consumer view. */
export function mapWords(words: MetadataWord[], from: AnchorView, to: AnchorView): MetadataWord[] {
  return words.map((w) => {
    const r = mapRange({ first: w.start_frame, end_exclusive: w.end_frame }, from, to);
    return { ...w, start_frame: r.first, end_frame: r.end_exclusive };
  });
}
