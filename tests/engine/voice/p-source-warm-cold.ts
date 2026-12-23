import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { makeSourceRef, matchesRamp } from './fixtures/pcm.ts';
import { CALL_ID, CAPTURE_INSTANCE, withRig } from './fixtures/rig.ts';
import { field, waitFor } from './fixtures/wait.ts';

const SECOND = 48000;
const LONG_TEXT = `${'earlier words of the same call '.repeat(4)}and the very last ones`;

describe('a warm session is reused and a cold one starts from real audio of the same call', () => {
  // catches: a new session is opened on every views or target notice
  it('keeps one session and one ready notice across a views notice that changes nothing', () => withRig({}, async (rig) => {
    const session = await rig.scribeSession('remote');
    rig.write('remote', SECOND / 2);
    await session.waitForChunks(5);
    const same = makeSourceRef({ kind: 'remote', rate: 48000, callId: CALL_ID, captureInstance: CAPTURE_INSTANCE });
    await rig.path.viewsChanged([same]);
    rig.write('remote', SECOND / 2);
    await session.waitForChunks(10);
    assert.equal(rig.scribe.sessions.length, 1);
    assert.equal(rig.sink.healthOf('session_ready').length, 1);
    assert.notEqual(field(rig.sink.healthOf('session_ready')[0], 'cold'), true);
  }));

  // catches: prewarm or restart with fabricated silence instead of the retained audio, or with the last words as a hint
  it('gives a forced cold session the retained audio of this call and no text to repeat, and reports its cold start apart', () => withRig({}, async (rig) => {
    const first = await rig.scribeSession('remote');
    rig.write('remote', SECOND);
    await first.waitForChunks(10);
    const index = first.commit(LONG_TEXT);
    first.timestamps(index, LONG_TEXT, [{ text: 'earlier', start: 0, end: 0.5 }, { text: 'ones', start: 0.5, end: 1 }]);
    await waitFor(() => rig.sink.finals().length === 1 && rig.journal.keysWithPrefix('meta:').length === 1, 5000, 'the first phrase');
    rig.write('remote', SECOND);
    await first.waitForChunks(20);
    first.drop();
    const cold = await rig.scribeSession('remote', 2);
    await cold.waitForChunks(10, 10000);
    assert.ok(cold.chunks.every((chunk) => chunk.previousText === undefined), 'the service was given words it can say back as heard');
    assert.ok(matchesRamp(cold.wireBytes, SECOND % 32749), 'the cold session was fed anything but the real retained audio');
    assert.equal(cold.wireBytes.every((byte) => byte === 0), false);
    await waitFor(() => rig.sink.healthOf('session_ready').length === 2, 8000, 'the second ready notice');
    const ready = rig.sink.healthOf('session_ready')[1];
    assert.equal(field(ready, 'cold'), true);
    assert.equal(typeof field(ready, 'cold_start_ms'), 'number');
  }));
});
