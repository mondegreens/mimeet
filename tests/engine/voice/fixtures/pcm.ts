export const PATTERN_MODULUS = 32749;

export type PcmFormat = { sample_rate: number; channels: number; encoding: 's16le' | 'f32le' };

export type SourceRefData = {
  call_id: string;
  capture_instance: string;
  source_kind: 'mic' | 'remote';
  source_generation: number;
  capture_epoch: number;
  processing_generation: number;
  view_id: string;
  sample_rate: number;
  format: PcmFormat;
  capture_rate: number | null;
  host_anchor_id: string;
  anchor: { sample: number; host_ns: string };
  processing_delay_frames: number;
  resampler_delay_frames: number;
  parent_view_id: string | null;
  raw_map: { view_id: string; sample_rate: number; anchor_sample: number; anchor_ns: string } | null;
};

export type RefOptions = {
  kind: 'mic' | 'remote';
  callId?: string;
  captureInstance?: string;
  sourceGeneration?: number;
  captureEpoch?: number;
  processingGeneration?: number;
  rate?: number;
  encoding?: 's16le' | 'f32le';
  viewKind?: 'processed' | 'converted';
  captureRate?: number | null;
  anchorSample?: number;
  anchorHostNs?: bigint;
  processingDelayFrames?: number;
  resamplerDelayFrames?: number;
  parentViewId?: string | null;
  rawMap?: SourceRefData['raw_map'];
};

export function viewIdOf(kind: 'mic' | 'remote', viewKind: 'processed' | 'converted', encoding: 's16le' | 'f32le', rate: number): string {
  return `${kind}:${viewKind}:${encoding}:${rate}`;
}

export function makeSourceRef(o: RefOptions): SourceRefData {
  const rate = o.rate ?? 48000;
  const encoding = o.encoding ?? 's16le';
  const viewKind = o.viewKind ?? 'processed';
  const captureInstance = o.captureInstance ?? 'capture-instance-1';
  const captureEpoch = o.captureEpoch ?? 1;
  return {
    call_id: o.callId ?? 'call-1',
    capture_instance: captureInstance,
    source_kind: o.kind,
    source_generation: o.sourceGeneration ?? 1,
    capture_epoch: captureEpoch,
    processing_generation: o.processingGeneration ?? 1,
    view_id: viewIdOf(o.kind, viewKind, encoding, rate),
    sample_rate: rate,
    format: { sample_rate: rate, channels: 1, encoding },
    capture_rate: o.captureRate === undefined ? rate : o.captureRate,
    host_anchor_id: `${captureInstance}:${captureEpoch}:${o.kind}`,
    anchor: { sample: o.anchorSample ?? 0, host_ns: String(o.anchorHostNs ?? 1_000_000_000n) },
    processing_delay_frames: o.processingDelayFrames ?? 0,
    resampler_delay_frames: o.resamplerDelayFrames ?? 0,
    parent_view_id: o.parentViewId ?? null,
    raw_map: o.rawMap ?? null,
  };
}

export function rampSamples(firstIndex: number, frames: number): Int16Array {
  const out = new Int16Array(frames);
  for (let i = 0; i < frames; i++) out[i] = (firstIndex + i) % PATTERN_MODULUS;
  return out;
}

export function rampBytes(firstIndex: number, frames: number): Buffer {
  const samples = rampSamples(firstIndex, frames);
  return Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
}

export function silenceBytes(frames: number): Buffer {
  return Buffer.alloc(frames * 2);
}

export function firstSampleValue(bytes: Buffer): number {
  return bytes.readInt16LE(0);
}

export function frameCountOfWire(bytes: Buffer): number {
  return bytes.length / 2;
}

export function sameBytes(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && a.equals(b);
}

export function concatBuffers(parts: Buffer[]): Buffer {
  return Buffer.concat(parts);
}

export function matchesRamp(bytes: Buffer, firstIndex: number): boolean {
  const samples = bytes.length / 2;
  for (let i = 0; i < samples; i++) {
    if (bytes.readInt16LE(i * 2) !== (firstIndex + i) % PATTERN_MODULUS) return false;
  }
  return true;
}
