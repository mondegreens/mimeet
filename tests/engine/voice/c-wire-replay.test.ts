import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import path from 'node:path';
import { createFeed, makeWireReplay, replayBytesFrom, type FeedHandle, type WireReplayLike } from './fixtures/engine-shapes.ts';
import { RingWriter } from './fixtures/ring-writer.ts';
import { makeTempDir, removeDir, waitFor } from './fixtures/wait.ts';

const RATE = 48000;
const cleanups: (() => void)[] = [];

async function chunksOf(frames: number, epoch = 1): Promise<FeedHandle> {
  const dir = makeTempDir('voicereplay');
  const ring = new RingWriter({ file: path.join(dir, 'm.ring'), kind: 'mic', sampleRate: RATE, capacityFrames: RATE * 60, captureEpoch: epoch });
  ring.appendRamp(frames);
  const handle = createFeed({ kind: 'mic', file: ring.file });
  cleanups.push(() => { handle.feed.stop(); ring.close(); removeDir(dir); });
  await handle.feed.begin({ capture_epoch: epoch, view_id: ring.viewId, sample: 0 });
  await waitFor(() => handle.framesDelivered() >= frames, 5000, 'chunks delivered');
  return handle;
}

function fill(replay: WireReplayLike, handle: FeedHandle, from = 0, to = Number.POSITIVE_INFINITY): void {
  handle.chunks().slice(from, to).forEach((chunk) => { replay.add(chunk.chunk, chunk.pcm); });
}

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

describe('wire replay keeps the bytes exactly as they were sent', () => {
  // catches: replay rebuilt from the ring instead of the sent bytes
  it('returns identical bytes from any retained sample', async () => {
    const handle = await chunksOf(4800 * 10);
    const replay = makeWireReplay(60000, RATE);
    fill(replay, handle);
    const all = Buffer.concat(handle.chunks().map((chunk) => chunk.pcm));
    assert.ok(replayBytesFrom(replay, 0).equals(all));
    assert.ok(replayBytesFrom(replay, 4800 * 4).equals(all.subarray(4800 * 4 * 2)));
  });

  // catches: the retention bound is not applied
  it('drops chunks older than the retention window', async () => {
    const handle = await chunksOf(4800 * 20);
    const replay = makeWireReplay(1000, RATE);
    fill(replay, handle);
    const oldest = Number(replay.oldest);
    assert.ok(oldest > 0, 'nothing was dropped');
    assert.ok(Number(replay.newest) >= 4800 * 19);
    const kept = replayBytesFrom(replay, oldest);
    assert.ok(kept.length / 2 / RATE <= 1.2, 'more than the retention window was kept');
    assert.ok(kept.length / 2 / RATE >= 0.9);
  });

  // catches: a chunk of another epoch is appended to the old run
  it('restarts when a chunk of another epoch arrives', async () => {
    const first = await chunksOf(4800 * 4, 1);
    const second = await chunksOf(4800 * 2, 2);
    const replay = makeWireReplay(60000, RATE);
    fill(replay, first);
    fill(replay, second);
    assert.equal(replayBytesFrom(replay, 0).length, 4800 * 2 * 2);
  });

  it('restarts when a chunk does not continue the previous one', async () => {
    const handle = await chunksOf(4800 * 6);
    const replay = makeWireReplay(60000, RATE);
    fill(replay, handle, 0, 2);
    fill(replay, handle, 4, 6);
    assert.equal(replayBytesFrom(replay, 4800 * 4).length, 4800 * 2 * 2);
  });
});
