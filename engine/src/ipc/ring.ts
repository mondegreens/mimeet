// Reader of capture's ring files (seqlock header, circular body from byte 4096). Version 2 is the processed-source layout; version 1
// rings (raw recordings and older views) share the first 140 header bytes and are read as s16le mono.
import fs from 'node:fs';
import { RING_ENCODINGS, RING_HEADER_BYTES, RING_MAGIC, RING_OFFSETS as O, RING_STATES, bytesPerFrame, type PCMFormat, type RingState } from '../voice/interfaces.ts';

export type RingHeader = {
  version: number; sourceKind: 'mic' | 'remote'; format: PCMFormat; capacityFrames: number; captureEpoch: number; epochStartHostNs: bigint;
  sourceGeneration: number; seq: bigint; writeIndex: number; anchorSample: number; anchorHostNs: bigint; state: RingState; enabled: boolean;
  overruns: number; lastIoHostNs: bigint; processingDelayNs: number; converterLeadingFrames: number; processingGeneration: number;
  captureRate: number | null; commandMaskGeneration: number; discontinuityIndex: number;
};
export type ReadResult =
  | { ok: true; bytes: Buffer; frames: number }
  | { ok: false; overrun: number }
  | { ok: false; notYet: number };

const HEADER_READ = 160;
/** Version 1's own magic and source codes (proto/ring-header.md): capture's raw rings and the 16 kHz views main reads. */
const RING_MAGIC_V1 = 'MCRB';
const V1_SOURCE: Readonly<Record<number, 'mic' | 'remote'>> = { 0: 'remote', 1: 'mic', 2: 'mic' };
const HEADER_ATTEMPTS = 100;
const READ_ATTEMPTS = 1000;

export class RingReader {
  readonly file: string;
  private fd: number;
  readonly inode: number;
  private readonly h = Buffer.alloc(HEADER_READ);
  retries = 0;
  constructor(file: string) {
    this.file = file;
    this.fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    this.inode = fs.fstatSync(this.fd).ino;
  }
  close(): void { fs.closeSync(this.fd); }
  /** True when the path now names another file than the one open (capture recreated the ring: a new capture epoch). */
  replaced(): boolean {
    try { return fs.statSync(this.file).ino !== this.inode; } catch { return true; }
  }
  header(): RingHeader {
    for (let attempt = 0; attempt < HEADER_ATTEMPTS; attempt++) {
      fs.readSync(this.fd, this.h, 0, HEADER_READ, 0);
      const seq = this.h.readBigUInt64LE(O.seq);
      if (seq & 1n) { this.retries++; continue; }
      const parsed = this.parse(this.h, seq);
      if (this.readSeq() !== seq) { this.retries++; continue; }
      return parsed;
    }
    throw new Error('ring_header_busy');
  }
  private parse(h: Buffer, seq: bigint): RingHeader {
    const magic = h.toString('ascii', O.magic, O.magic + 4), version = h.readUInt16LE(O.version), u64 = (o: number) => Number(h.readBigUInt64LE(o));
    const v2 = version >= 2;
    if (v2 ? magic !== RING_MAGIC : magic !== RING_MAGIC_V1 || version !== 1) throw new Error('ring_magic_mismatch');
    const kind = h.readUInt16LE(O.source_kind);
    const sourceKind = v2 ? (kind === 1 ? 'remote' : 'mic') : V1_SOURCE[kind];
    if (!sourceKind) throw new Error('ring_source_unknown');
    const encoding = v2 ? RING_ENCODINGS[h.readUInt32LE(O.encoding)] : 's16le';
    if (!encoding) throw new Error('ring_encoding_unknown');
    const format: PCMFormat = { sample_rate: h.readUInt32LE(O.sample_rate), channels: v2 ? h.readUInt32LE(O.channels) : 1, encoding };
    bytesPerFrame(format);
    const capacityFrames = u64(O.capacity_frames);
    if (!capacityFrames) throw new Error('ring_header_not_ready');
    const state = RING_STATES[h.readUInt32LE(O.state)];
    if (!state) throw new Error('ring_state_unknown');
    const captureEpoch = u64(O.capture_epoch);
    return {
      version, sourceKind, format, capacityFrames, captureEpoch,
      epochStartHostNs: h.readBigUInt64LE(O.epoch_start_host_ns), sourceGeneration: v2 ? u64(O.source_generation) : captureEpoch, seq,
      writeIndex: u64(O.write_index), anchorSample: u64(O.anchor_sample), anchorHostNs: h.readBigUInt64LE(O.anchor_host_ns), state,
      enabled: h.readUInt32LE(O.enabled) !== 0, overruns: u64(O.overruns), lastIoHostNs: h.readBigUInt64LE(O.last_io_host_ns),
      processingDelayNs: u64(O.processing_delay_ns), converterLeadingFrames: u64(O.converter_leading_frames),
      processingGeneration: u64(O.processing_generation), captureRate: h.readUInt32LE(O.capture_rate) || null,
      commandMaskGeneration: v2 ? u64(O.command_mask_generation) : 0, discontinuityIndex: v2 ? u64(O.discontinuity_index) : 0,
    };
  }
  private readSeq(): bigint { fs.readSync(this.fd, this.h, 0, 8, O.seq); return this.h.readBigUInt64LE(0); }
  /** Frames [from, from + count) as interleaved bytes of the ring's format. Older than retention → overrun with the oldest valid
   *  frame; not written yet → notYet with the write index. */
  read(from: number, count: number): ReadResult {
    for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
      const before = this.header();
      const frameBytes = bytesPerFrame(before.format);
      const validFrom = Math.max(0, before.writeIndex - before.capacityFrames);
      if (from < validFrom) return { ok: false, overrun: validFrom };
      if (from + count > before.writeIndex) return { ok: false, notYet: before.writeIndex };
      const out = Buffer.alloc(count * frameBytes);
      let done = 0;
      while (done < count) {
        const pos = (from + done) % before.capacityFrames, n = Math.min(count - done, before.capacityFrames - pos);
        fs.readSync(this.fd, out, done * frameBytes, n * frameBytes, RING_HEADER_BYTES + pos * frameBytes);
        done += n;
      }
      const after = this.header();
      // the writer may have lapped the frames while they were copied: valid only if they are still inside retention
      if (after.captureEpoch !== before.captureEpoch) throw new Error('ring_epoch_changed_during_read');
      if (from < Math.max(0, after.writeIndex - after.capacityFrames)) { this.retries++; continue; }
      return { ok: true, bytes: out, frames: count };
    }
    throw new Error('ring_read_unstable');
  }
}

/** Interleaved ring bytes as mono s16 samples for a recognizer (channels averaged, f32 clipped to the s16 range). */
export function toMonoS16(bytes: Buffer, format: PCMFormat): Int16Array {
  const frameBytes = bytesPerFrame(format), frames = bytes.length / frameBytes, out = new Int16Array(frames);
  const sampleBytes = format.encoding === 's16le' ? 2 : 4;
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let c = 0; c < format.channels; c++) {
      const at = f * frameBytes + c * sampleBytes;
      sum += format.encoding === 's16le' ? bytes.readInt16LE(at) / 32768 : bytes.readFloatLE(at);
    }
    // one scale both ways, clamped at the top: 16-bit mono passes through unchanged, float full scale lands on 32767
    out[f] = Math.max(-32768, Math.min(32767, Math.round((sum / format.channels) * 32768)));
  }
  return out;
}
