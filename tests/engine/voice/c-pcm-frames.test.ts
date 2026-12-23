import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as frames from '../../../engine/src/voice/pcm-frames.ts';
import { construct } from './fixtures/bind.ts';
import { matchesPattern, patternBytes, fragments, bytesPerFrameOf, PCM_48K_MONO, PCM_48K_STEREO_F32 } from './fixtures/audio.ts';
import { reasonOf } from './fixtures/wait.ts';

type Chunk = { first_frame: number; pcm: Buffer };
interface Decoder { push(bytes: Buffer): Chunk[]; readonly frames: number; readonly residualBytes: number; finish(): unknown }

function decoder(format: typeof PCM_48K_MONO | typeof PCM_48K_STEREO_F32): Decoder {
  return construct<Decoder>(frames, 'PCMFrames', format);
}

function feed(format: typeof PCM_48K_MONO | typeof PCM_48K_STEREO_F32, bytes: Buffer, sizes: number[]): { chunks: Chunk[]; decoder: Decoder } {
  const instance = decoder(format);
  const chunks: Chunk[] = [];
  for (const piece of fragments(bytes, sizes)) chunks.push(...instance.push(piece));
  return { chunks, decoder: instance };
}

describe('received audio is cut into whole frames whatever the message boundaries are', () => {
  for (const [label, format] of [['mono signed 16-bit', PCM_48K_MONO], ['stereo float 32', PCM_48K_STEREO_F32]] as const) {
    const bytesPerFrame = bytesPerFrameOf(format);
    it(`delivers every complete frame prefix of ${label} audio split at odd byte counts`, () => {
      const source = patternBytes(0, 1000, bytesPerFrame);
      const { chunks, decoder: instance } = feed(format, source, [1, 3, 7, 5, 11, 2, 13]);
      let expected = 0;
      for (const chunk of chunks) {
        assert.equal(chunk.first_frame, expected, 'chunks are contiguous from frame zero');
        assert.equal(chunk.pcm.length % bytesPerFrame, 0, 'a chunk is whole frames');
        assert.ok(matchesPattern(chunk.pcm, chunk.first_frame, bytesPerFrame), 'bytes are exactly the source bytes');
        expected += chunk.pcm.length / bytesPerFrame;
      }
      assert.equal(expected, 1000);
      assert.equal(instance.frames, 1000);
      assert.equal(instance.residualBytes, 0);
      assert.equal(Buffer.concat(chunks.map((chunk) => chunk.pcm)).equals(source), true);
    });
  }

  it('carries a three byte remainder of a stereo float frame into the next message', () => {
    const instance = decoder(PCM_48K_STEREO_F32);
    const source = patternBytes(0, 4, 8);
    const first = instance.push(source.subarray(0, 8 + 3));
    assert.equal(instance.residualBytes, 3);
    assert.equal(first.reduce((sum, chunk) => sum + chunk.pcm.length, 0), 8);
    const second = instance.push(source.subarray(11));
    assert.equal(instance.residualBytes, 0);
    assert.equal(Buffer.concat([...first, ...second].map((chunk) => chunk.pcm)).equals(source), true);
  });

  it('never holds back more than a frame minus one byte', () => {
    const instance = decoder(PCM_48K_STEREO_F32);
    for (const size of [1, 2, 3, 4, 5, 6, 7, 9, 15, 17]) {
      instance.push(Buffer.alloc(size));
      assert.ok(instance.residualBytes <= 7);
    }
  });

  it('returns nothing for an empty message', () => {
    const instance = decoder(PCM_48K_MONO);
    assert.deepEqual(instance.push(Buffer.alloc(0)), []);
    assert.equal(instance.frames, 0);
  });

  it('finishes cleanly after whole frames and refuses to finish inside a frame', () => {
    const whole = decoder(PCM_48K_MONO);
    whole.push(patternBytes(0, 10, 2));
    assert.doesNotThrow(() => whole.finish());
    const torn = decoder(PCM_48K_MONO);
    torn.push(Buffer.alloc(3));
    assert.throws(() => torn.finish(), (error: unknown) => reasonOf(error) === 'synthesis_protocol_error');
  });
});
