import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import path from 'node:path';
import { createFeed, type FeedHandle } from './fixtures/engine-shapes.ts';
import { sampleHostNs } from '../../../engine/src/voice/source-mapping.ts';
import { RingWriter, type RingOptions } from './fixtures/ring-writer.ts';
import { field, makeTempDir, quietFor, removeDir, waitFor } from './fixtures/wait.ts';

const cleanups: (() => void)[] = [];
let counter = 0;

function ringOf(rate: number, extra: Partial<RingOptions> = {}): RingWriter {
  const dir = makeTempDir('voicefeed');
  const ring = new RingWriter({ file: path.join(dir, `r${counter++}.ring`), kind: 'remote', sampleRate: rate, capacityFrames: rate * 30, ...extra });
  cleanups.push(() => { ring.close(); removeDir(dir); });
  return ring;
}

function feedOf(ring: RingWriter): FeedHandle {
  const handle = createFeed({ kind: 'remote', file: ring.file });
  cleanups.push(() => handle.feed.stop());
  return handle;
}

function startOf(ring: RingWriter, sample = 0): { capture_epoch: number; view_id: string; sample: number } {
  return { capture_epoch: ring.captureEpoch, view_id: ring.viewId, sample };
}

async function delivered(handle: FeedHandle, frames: number): Promise<void> {
  await waitFor(() => handle.framesDelivered() >= frames, 5000, `${frames} frames delivered`);
}

function chunkStarts(handle: FeedHandle): number[] {
  const starts: number[] = [];
  let next = 0;
  for (const chunk of handle.chunks()) { starts.push(next); next += chunk.pcm.length / 2; }
  return starts;
}

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

describe('feed cuts a view into chunks at its actual rate', () => {
  // catches: chunk size fixed at 1600 frames, rate multiplier fixed at 16000
  it('delivers 100 ms mono chunks that continue each other at 48 kHz', async () => {
    const ring = ringOf(48000);
    ring.appendRamp(48000);
    const handle = feedOf(ring);
    await handle.feed.begin(startOf(ring));
    await delivered(handle, 48000);
    const chunks = handle.chunks();
    assert.ok(chunks.every((chunk) => chunk.pcm.length === 9600), 'every chunk is 4800 mono 16-bit frames');
    assert.deepEqual(handle.firstSamples().slice(0, 10), [0, 4800, 9600, 14400, 19200, 24000, 28800, 33600 % 32749, 38400 % 32749, 43200 % 32749]);
    assert.ok(chunks.every((chunk) => chunk.ref.sample_rate === 48000 && chunk.ref.format.sample_rate === 48000));
  });

  // catches: a 16 kHz view labelled as the 48 kHz original
  it('labels a 16 kHz view with its own rate and uses 1600-frame chunks', async () => {
    const ring = ringOf(16000);
    ring.appendRamp(16000);
    const handle = feedOf(ring);
    await handle.feed.begin(startOf(ring));
    await delivered(handle, 16000);
    for (const chunk of handle.chunks()) {
      assert.equal(chunk.pcm.length, 3200);
      assert.equal(chunk.ref.sample_rate, 16000);
      assert.match(chunk.ref.view_id, /:16000$/);
    }
  });

  it('uses 4410-frame chunks at 44.1 kHz', async () => {
    const ring = ringOf(44100);
    ring.appendRamp(22050);
    const handle = feedOf(ring);
    await handle.feed.begin(startOf(ring));
    await delivered(handle, 4410 * 5);
    assert.ok(handle.chunks().every((chunk) => chunk.pcm.length === 8820 && chunk.ref.sample_rate === 44100));
  });

  it('turns a 32-bit float stereo master into mono 16-bit wire bytes of the same length per frame', async () => {
    const ring = ringOf(48000, { encoding: 'f32le', channels: 2 });
    ring.appendRamp(9600);
    const handle = feedOf(ring);
    await handle.feed.begin(startOf(ring));
    await delivered(handle, 9600);
    assert.ok(handle.chunks().every((chunk) => chunk.pcm.length === 9600));
  });
});

describe('feed starts where capture says, never at the live edge', () => {
  // catches: start at the live edge instead of the acknowledged start cursor
  it('recognizes audio written before the feed started', async () => {
    const ring = ringOf(48000);
    ring.appendRamp(96000);
    const handle = feedOf(ring);
    await handle.feed.begin(startOf(ring, 0));
    await delivered(handle, 96000);
    assert.equal(handle.firstSamples()[0], 0);
  });

  it('starts in the middle of the ring at the given sample', async () => {
    const ring = ringOf(48000);
    ring.appendRamp(48000);
    const handle = feedOf(ring);
    await handle.feed.begin(startOf(ring, 14400));
    await delivered(handle, 9600);
    assert.equal(handle.firstSamples()[0], 14400);
  });

  it('starts at the oldest retained frame and reports the lost interval when the start is older than retention', async () => {
    const ring = ringOf(48000, { capacityFrames: 48000 });
    ring.appendRamp(48000 + 9600);
    const handle = feedOf(ring);
    await handle.feed.begin(startOf(ring, 0));
    await handle.tape.waitForCount('gap', 1, 5000);
    const gap = handle.tape.named('gap')[0];
    assert.equal(field(gap, 'reason'), 'retention_exhausted');
    assert.deepEqual(field(gap, 'interval'), { first: 0, end_exclusive: 9600 });
    await delivered(handle, 4800);
    assert.equal(handle.firstSamples()[0], 9600);
  });
});

describe('feed resumes only inside the epoch it was given', () => {
  // catches: resume ignores the epoch and reads the sample of the new ring
  it('resumes at the given sample in the same epoch', async () => {
    const ring = ringOf(48000);
    ring.appendRamp(48000);
    const handle = feedOf(ring);
    await handle.feed.resumeAt(startOf(ring, 14400));
    await delivered(handle, 4800);
    assert.equal(handle.firstSamples()[0], 14400);
  });

  it('does not read a cursor of an older epoch as a sample of the current one', async () => {
    const ring = ringOf(48000, { captureEpoch: 2 });
    ring.appendRamp(48000);
    const handle = feedOf(ring);
    await handle.feed.resumeAt({ capture_epoch: 1, view_id: ring.viewId, sample: 24000 });
    await handle.tape.waitForCount('epoch', 1, 5000);
    assert.equal(field(field(handle.tape.named('epoch')[0], 'ref'), 'capture_epoch'), 2);
    await delivered(handle, 4800);
    assert.equal(handle.firstSamples()[0], 0);
  });

  // catches: a recreated file is never reopened
  it('reopens a recreated ring and announces its new epoch before its audio', async () => {
    const ring = ringOf(48000);
    ring.appendRamp(9600);
    const handle = feedOf(ring);
    await handle.feed.begin(startOf(ring));
    await delivered(handle, 9600);
    ring.recreate({ captureEpoch: 2 });
    ring.appendConstant(9600, 7777);
    await handle.tape.waitForCount('epoch', 1, 5000);
    await delivered(handle, 9600 + 4800);
    const fresh = handle.chunks().filter((chunk) => chunk.ref.capture_epoch === 2);
    assert.ok(fresh.length >= 1);
    assert.ok(fresh.every((chunk) => chunk.pcm.readInt16LE(0) === 7777));
    assert.equal(handle.chunks().filter((chunk) => chunk.ref.capture_epoch === 1 && chunk.pcm.readInt16LE(0) === 7777).length, 0);
  });
});

describe('feed never joins samples across a converter reset', () => {
  // catches: the processing generation bump is omitted from the discontinuity
  it('ends a chunk exactly at the reset and reports a discontinuity there', async () => {
    const ring = ringOf(48000);
    ring.appendRamp(7000);
    ring.startProcessingGeneration();
    ring.appendRamp(5000);
    const handle = feedOf(ring);
    await handle.feed.begin(startOf(ring));
    await delivered(handle, 11800);
    await handle.tape.waitForCount('discontinuity', 1, 5000);
    const event = handle.tape.named('discontinuity')[0];
    assert.equal(field(event, 'at_sample'), 7000);
    assert.equal(field(event, 'processing_generation'), 2);
    const starts = chunkStarts(handle);
    assert.ok(starts.includes(7000), `no chunk starts at the reset: ${starts.join(',')}`);
    const chunks = handle.chunks();
    starts.forEach((start, i) => assert.equal(chunks[i].ref.processing_generation, start >= 7000 ? 2 : 1));
  });
});

describe('feed drains the short remainder at call end', () => {
  // catches: the remainder shorter than a chunk is dropped
  it('reads through the last sample, including a partial chunk, then stops idle', async () => {
    const ring = ringOf(48000);
    ring.appendRamp(10000);
    const handle = feedOf(ring);
    await handle.feed.begin(startOf(ring));
    await handle.feed.endAtSample(10000);
    await handle.tape.waitForCount('stopped', 1, 5000);
    assert.equal(handle.framesDelivered(), 10000);
    assert.equal(field(handle.tape.named('stopped')[0], 'reason'), 'idle');
    assert.equal(handle.chunks()[handle.chunks().length - 1].pcm.length, 800);
  });
});

describe('feed never turns a raw view into source', () => {
  // catches: the view id is not checked against the processed namespace
  it('delivers nothing for a raw view while a processed view on the same machine keeps flowing', async () => {
    const processed = ringOf(48000);
    processed.appendRamp(9600);
    const good = feedOf(processed);
    const raw = ringOf(48000);
    raw.appendRamp(9600);
    const bad = feedOf(raw);
    const outcome = await (async () => bad.feed.begin({ capture_epoch: 1, view_id: 'remote:raw:s16le:48000', sample: 0 }))().then(() => 'started', () => 'refused');
    await good.feed.begin(startOf(processed));
    await delivered(good, 9600);
    await quietFor(50);
    assert.equal(bad.chunks().length, 0, `a raw view produced chunks (begin ${outcome})`);
  });
});

describe('a sample maps to capture time at its own rate', () => {
  // catches: every source is timed as if it ran at 16 kHz, so a 48 kHz line's start and end land three times too late
  it('maps one second of a 48 kHz source to one second of host time', () => {
    const ref = { anchor: { host_ns: '5000000000', sample: 4800 }, sample_rate: 48000 } as unknown as Parameters<typeof sampleHostNs>[0];
    assert.equal(sampleHostNs(ref, 4800 + 48000), 6_000_000_000n);
  });
});

describe('a ring that cannot be read at one moment', () => {
  // failure: the window warns about the microphone because the reader looked exactly while capture was writing
  it('is read again without a fault, and no audio is lost', async () => {
    const ring = ringOf(16000);
    ring.appendRamp(16000);
    const handle = feedOf(ring);
    await handle.feed.begin(startOf(ring));
    await delivered(handle, 16000);
    ring.beginWrite();
    await quietFor(15);
    ring.endWrite();
    ring.appendRamp(16000);
    await delivered(handle, 32000);
    assert.equal(handle.tape.named('fault').length, 0);
    assert.deepEqual(handle.firstSamples(), chunkStarts(handle).map((start) => start % 32749));
  });

  // failure: the ring stays broken and nobody is told
  it('is reported when it stays unreadable', async () => {
    const ring = ringOf(16000);
    ring.appendRamp(16000);
    const handle = feedOf(ring);
    await handle.feed.begin(startOf(ring));
    await delivered(handle, 16000);
    ring.beginWrite();
    await waitFor(() => handle.tape.named('fault').length > 0, 5000, 'the fault');
    ring.endWrite();
  });
});
