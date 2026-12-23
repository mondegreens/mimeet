import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { headerNumber, openRingReader, toMonoS16, type RingReaderLike } from './fixtures/engine-shapes.ts';
import { matchesRamp } from './fixtures/pcm.ts';
import { RingWriter } from './fixtures/ring-writer.ts';
import { makeTempDir, removeDir } from './fixtures/wait.ts';

let dir = '';
let writer: RingWriter;
let reader: RingReaderLike;
const RATE = 48000;
const CAPACITY = RATE;

beforeEach(() => {
  dir = makeTempDir('voicering');
  writer = new RingWriter({ file: path.join(dir, 'remote.ring'), kind: 'remote', sampleRate: RATE, capacityFrames: CAPACITY, captureEpoch: 3, sourceGeneration: 2, captureRate: 44100, processingDelayNs: 10_000_000n });
  reader = openRingReader(writer.file);
});

afterEach(() => {
  reader.close();
  writer.close();
  removeDir(dir);
});

describe('ring reader follows the version 2 layout', () => {
  // catches: header read at the old offsets or as a 16 kHz mono ring
  it('reports the format and identity the capture side wrote', () => {
    const header = reader.header();
    assert.equal((header.format as { sample_rate: number }).sample_rate, 48000);
    assert.equal(headerNumber(header, 'capacity_frames', 'capacityFrames', 'capacity'), CAPACITY);
    assert.equal(headerNumber(header, 'capture_epoch', 'captureEpoch', 'epoch'), 3);
    assert.equal(headerNumber(header, 'source_generation', 'sourceGeneration'), 2);
    assert.equal(headerNumber(header, 'capture_rate', 'captureRate'), 44100);
    assert.equal(headerNumber(header, 'processing_generation', 'processingGeneration'), 1);
  });

  it('follows the write index and the discontinuity index', () => {
    writer.appendRamp(7000);
    writer.startProcessingGeneration();
    writer.appendRamp(100);
    const header = reader.header();
    assert.equal(headerNumber(header, 'write_index', 'writeIndex'), 7100);
    assert.equal(headerNumber(header, 'processing_generation', 'processingGeneration'), 2);
    assert.equal(headerNumber(header, 'discontinuity_index', 'discontinuityIndex'), 7000);
  });

  // catches: read returns bytes from the wrong frame offset
  it('returns exactly the frames asked for, in order', () => {
    writer.appendRamp(10000);
    const result = reader.read(1234, 4800);
    assert.ok(result.ok);
    if (!result.ok) return;
    assert.equal(result.frames, 4800);
    assert.equal(result.bytes.length, 9600);
    assert.ok(matchesRamp(result.bytes, 1234));
  });

  it('answers not yet with the write index when the frames are not written', () => {
    writer.appendRamp(1000);
    const result = reader.read(900, 400);
    assert.equal(result.ok, false);
    assert.equal(result.ok ? -1 : result.notYet, 1000);
  });

  // catches: a lapped read returns overwritten audio as if it were valid
  it('answers overrun with the oldest valid frame when the writer has lapped the reader', () => {
    writer.appendRamp(CAPACITY + 1000);
    const result = reader.read(0, 100);
    assert.equal(result.ok, false);
    assert.equal(result.ok ? -1 : result.overrun, 1000);
  });

  it('reads across the end of the circular body without a seam', () => {
    writer.appendRamp(CAPACITY);
    writer.appendRamp(500);
    const result = reader.read(CAPACITY - 200, 400);
    assert.ok(result.ok);
    if (!result.ok) return;
    assert.ok(matchesRamp(result.bytes, CAPACITY - 200));
  });

  // catches: replaced() never notices a recreated file
  it('notices a recreated ring file', () => {
    assert.equal(reader.replaced(), false);
    writer.recreate({ captureEpoch: 4 });
    assert.equal(reader.replaced(), true);
  });
});

describe('ring reader reads the version 1 rings main transcribes from', () => {
  /** A version 1 ring as capture's legacy writer lays it out (proto/ring-header.md): magic MCRB, channel 0 remote, 1 mic. */
  function v1Ring(file: string, channel: number, frames: number): void {
    const header = Buffer.alloc(4096);
    header.write('MCRB', 0, 'latin1'); header.writeUInt16LE(1, 4); header.writeUInt16LE(channel, 6); header.writeUInt32LE(16000, 8);
    header.writeUInt16LE(1, 12); header.writeBigUInt64LE(16000n, 16); header.writeBigUInt64LE(5n, 24); header.writeBigUInt64LE(BigInt(frames), 56);
    header.writeUInt32LE(1, 80); header.writeUInt32LE(1, 84);
    const body = Buffer.alloc(16000 * 2);
    for (let i = 0; i < frames; i++) body.writeInt16LE(i, i * 2);
    fs.writeFileSync(file, Buffer.concat([header, body]));
  }
  // catches: only the version 2 magic is accepted, so main and local speech read no audio at all; or version 1's channel codes are
  // read as version 2's, so the microphone is taken for the other side
  it('takes a version 1 ring with its own magic and channel codes', () => {
    for (const [channel, kind] of [[0, 'remote'], [1, 'mic']] as const) {
      const file = path.join(dir, `v1-${kind}.ring`);
      v1Ring(file, channel, 1600);
      const v1 = openRingReader(file);
      try {
        const header = v1.header() as { sourceKind?: string; format: { sample_rate: number } };
        assert.equal(header.sourceKind, kind);
        assert.equal(header.format.sample_rate, 16000);
        assert.equal(headerNumber(header, 'write_index', 'writeIndex'), 1600);
      } finally { v1.close(); }
    }
  });
});

describe('wire conversion to mono 16-bit', () => {
  const stereoFloat = { sample_rate: 48000, channels: 2, encoding: 'f32le' as const };

  it('leaves mono 16-bit bytes untouched', () => {
    const bytes = Buffer.from([1, 0, 2, 0, 3, 0]);
    assert.deepEqual(toMonoS16(bytes, { sample_rate: 48000, channels: 1, encoding: 's16le' }), bytes);
  });

  // catches: keeps only the left channel
  it('mixes stereo 32-bit float down to one 16-bit channel', () => {
    const frames = Buffer.alloc(2 * 8);
    frames.writeFloatLE(1, 0);
    frames.writeFloatLE(1, 4);
    frames.writeFloatLE(0.5, 8);
    frames.writeFloatLE(-0.5, 12);
    const mono = toMonoS16(frames, stereoFloat);
    assert.equal(mono.length, 4);
    assert.ok(Math.abs(mono.readInt16LE(0) - 32767) <= 1);
    assert.ok(Math.abs(mono.readInt16LE(2)) <= 1);
  });

  it('mixes stereo 16-bit to the channel average', () => {
    const frames = Buffer.alloc(4);
    frames.writeInt16LE(1000, 0);
    frames.writeInt16LE(3000, 2);
    assert.equal(toMonoS16(frames, { sample_rate: 48000, channels: 2, encoding: 's16le' }).readInt16LE(0), 2000);
  });
});
