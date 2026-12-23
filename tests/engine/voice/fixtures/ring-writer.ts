import fs from 'node:fs';
import path from 'node:path';
import { PATTERN_MODULUS } from './pcm.ts';

export const RING_HEADER_BYTES = 4096;

const OFFSET = {
  magic: 0, version: 4, kind: 6, sampleRate: 8, encoding: 12, capacity: 16, captureEpoch: 24, epochStartHostNs: 32,
  sourceGeneration: 40, seq: 48, writeIndex: 56, anchorSample: 64, anchorHostNs: 72, state: 80, enabled: 84, overruns: 88,
  ioCycles: 96, lastIoHostNs: 104, processingDelayNs: 112, converterLeadingFrames: 120, processingGeneration: 128,
  captureRate: 136, channels: 140, commandMaskGeneration: 144, discontinuityIndex: 152,
} as const;

export type RingState = 'idle' | 'capturing' | 'rebuilding' | 'off';
const STATE_CODE: Record<RingState, number> = { idle: 0, capturing: 1, rebuilding: 2, off: 3 };

export type RingOptions = {
  file: string;
  kind: 'mic' | 'remote';
  sampleRate: number;
  capacityFrames: number;
  encoding?: 's16le' | 'f32le';
  channels?: number;
  captureEpoch?: number;
  sourceGeneration?: number;
  processingGeneration?: number;
  captureRate?: number;
  epochStartHostNs?: bigint;
  anchorSample?: number;
  anchorHostNs?: bigint;
  processingDelayNs?: bigint;
  converterLeadingFrames?: number;
  version?: 1 | 2;
};

export class RingWriter {
  readonly file: string;
  private options: Required<Omit<RingOptions, 'file' | 'kind'>> & { kind: 'mic' | 'remote' };
  private fd = -1;
  private seq = 0n;
  private written = 0n;
  private processingGeneration: number;
  private discontinuityIndex = 0n;
  private overrunCount = 0n;
  private cycles = 0n;

  constructor(o: RingOptions) {
    this.file = o.file;
    this.options = {
      kind: o.kind,
      sampleRate: o.sampleRate,
      capacityFrames: o.capacityFrames,
      encoding: o.encoding ?? 's16le',
      channels: o.channels ?? 1,
      captureEpoch: o.captureEpoch ?? 1,
      sourceGeneration: o.sourceGeneration ?? 1,
      processingGeneration: o.processingGeneration ?? 1,
      captureRate: o.captureRate ?? o.sampleRate,
      epochStartHostNs: o.epochStartHostNs ?? 1_000_000_000n,
      anchorSample: o.anchorSample ?? 0,
      anchorHostNs: o.anchorHostNs ?? o.epochStartHostNs ?? 1_000_000_000n,
      processingDelayNs: o.processingDelayNs ?? 0n,
      converterLeadingFrames: o.converterLeadingFrames ?? 0,
      version: o.version ?? 2,
    };
    this.processingGeneration = this.options.processingGeneration;
    this.create();
  }

  get writeIndex(): number {
    return Number(this.written);
  }

  get captureEpoch(): number {
    return this.options.captureEpoch;
  }

  get viewId(): string {
    return `${this.options.kind}:processed:${this.options.encoding}:${this.options.sampleRate}`;
  }

  get frameBytes(): number {
    return this.options.channels * (this.options.encoding === 's16le' ? 2 : 4);
  }

  get processingGenerationNow(): number {
    return this.processingGeneration;
  }

  private create(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    this.fd = fs.openSync(this.file, 'w+');
    fs.ftruncateSync(this.fd, RING_HEADER_BYTES + this.options.capacityFrames * this.frameBytes);
    this.seq = 0n;
    this.written = 0n;
    this.discontinuityIndex = 0n;
    this.writeFullHeader();
  }

  private writeFullHeader(): void {
    const header = Buffer.alloc(RING_HEADER_BYTES);
    header.write('MCRG', OFFSET.magic, 'latin1');
    header.writeUInt16LE(this.options.version, OFFSET.version);
    header.writeUInt16LE(this.options.kind === 'mic' ? 0 : 1, OFFSET.kind);
    header.writeUInt32LE(this.options.sampleRate, OFFSET.sampleRate);
    header.writeUInt32LE(this.options.encoding === 's16le' ? 1 : 2, OFFSET.encoding);
    header.writeBigUInt64LE(BigInt(this.options.capacityFrames), OFFSET.capacity);
    header.writeBigUInt64LE(BigInt(this.options.captureEpoch), OFFSET.captureEpoch);
    header.writeBigUInt64LE(this.options.epochStartHostNs, OFFSET.epochStartHostNs);
    header.writeBigUInt64LE(BigInt(this.options.sourceGeneration), OFFSET.sourceGeneration);
    header.writeBigUInt64LE(this.seq, OFFSET.seq);
    header.writeBigUInt64LE(this.written, OFFSET.writeIndex);
    header.writeBigUInt64LE(BigInt(this.options.anchorSample), OFFSET.anchorSample);
    header.writeBigUInt64LE(this.options.anchorHostNs, OFFSET.anchorHostNs);
    header.writeUInt32LE(STATE_CODE.capturing, OFFSET.state);
    header.writeUInt32LE(1, OFFSET.enabled);
    header.writeBigUInt64LE(this.options.processingDelayNs, OFFSET.processingDelayNs);
    header.writeBigUInt64LE(BigInt(this.options.converterLeadingFrames), OFFSET.converterLeadingFrames);
    header.writeBigUInt64LE(BigInt(this.processingGeneration), OFFSET.processingGeneration);
    header.writeUInt32LE(this.options.captureRate, OFFSET.captureRate);
    header.writeUInt32LE(this.options.channels, OFFSET.channels);
    header.writeBigUInt64LE(this.discontinuityIndex, OFFSET.discontinuityIndex);
    fs.writeSync(this.fd, header, 0, RING_HEADER_BYTES, 0);
  }

  private putU64(offset: number, value: bigint): void {
    const buffer = Buffer.alloc(8);
    buffer.writeBigUInt64LE(value);
    fs.writeSync(this.fd, buffer, 0, 8, offset);
  }

  private putU32(offset: number, value: number): void {
    const buffer = Buffer.alloc(4);
    buffer.writeUInt32LE(value);
    fs.writeSync(this.fd, buffer, 0, 4, offset);
  }

  beginWrite(): void {
    this.seq += 1n;
    this.putU64(OFFSET.seq, this.seq);
  }

  endWrite(): void {
    this.seq += 1n;
    this.putU64(OFFSET.seq, this.seq);
  }

  append(frames: Buffer): void {
    if (frames.length % this.frameBytes !== 0) throw new Error('append needs whole frames');
    const count = frames.length / this.frameBytes;
    this.beginWrite();
    const capacity = BigInt(this.options.capacityFrames);
    let offsetInInput = 0;
    let remaining = count;
    let position = this.written;
    while (remaining > 0) {
      const slot = Number(position % capacity);
      const room = this.options.capacityFrames - slot;
      const take = Math.min(room, remaining);
      fs.writeSync(this.fd, frames, offsetInInput, take * this.frameBytes, RING_HEADER_BYTES + slot * this.frameBytes);
      offsetInInput += take * this.frameBytes;
      remaining -= take;
      position += BigInt(take);
    }
    this.written = position;
    this.cycles += 1n;
    this.putU64(OFFSET.writeIndex, this.written);
    this.putU64(OFFSET.ioCycles, this.cycles);
    this.endWrite();
  }

  appendRamp(frames: number): void {
    const bytes = Buffer.alloc(frames * this.frameBytes);
    const start = Number(this.written);
    for (let i = 0; i < frames; i++) {
      const value = (start + i) % PATTERN_MODULUS;
      if (this.options.encoding === 's16le') bytes.writeInt16LE(value, i * this.frameBytes);
      else bytes.writeFloatLE(value / PATTERN_MODULUS, i * this.frameBytes);
    }
    this.append(bytes);
  }

  appendConstant(frames: number, value: number): void {
    const bytes = Buffer.alloc(frames * this.frameBytes);
    for (let i = 0; i < frames; i++) bytes.writeInt16LE(value, i * this.frameBytes);
    this.append(bytes);
  }

  appendSilence(frames: number): void {
    this.append(Buffer.alloc(frames * this.frameBytes));
  }

  startProcessingGeneration(): void {
    this.processingGeneration += 1;
    this.discontinuityIndex = this.written;
    this.putU64(OFFSET.processingGeneration, BigInt(this.processingGeneration));
    this.putU64(OFFSET.discontinuityIndex, this.discontinuityIndex);
  }

  setState(state: RingState): void {
    this.putU32(OFFSET.state, STATE_CODE[state]);
  }

  markOverrun(): void {
    this.overrunCount += 1n;
    this.putU64(OFFSET.overruns, this.overrunCount);
  }

  setCommandMaskGeneration(generation: number): void {
    this.putU64(OFFSET.commandMaskGeneration, BigInt(generation));
  }

  recreate(changes: { captureEpoch: number; sourceGeneration?: number }): void {
    fs.closeSync(this.fd);
    fs.unlinkSync(this.file);
    this.options = { ...this.options, captureEpoch: changes.captureEpoch, sourceGeneration: changes.sourceGeneration ?? this.options.sourceGeneration };
    this.create();
  }

  close(): void {
    if (this.fd >= 0) fs.closeSync(this.fd);
    this.fd = -1;
  }
}
