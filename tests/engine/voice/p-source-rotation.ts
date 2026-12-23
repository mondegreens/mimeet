import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { journalTexts, withRig } from './fixtures/rig.ts';
import { quietFor, waitFor } from './fixtures/wait.ts';

const CAP_MS = 4000;
const ROTATION = { source: { soniox_stream_cap_ms: CAP_MS, rotation_margin_ms: 1000, quiet_boundary_ms: 300 } };
const OPTIONS = { providers: { remote: 'soniox' as const }, config: ROTATION, soniox: { maxStreamAudioMs: CAP_MS } };

describe('a soniox stream is rotated before its cap at a quiet boundary', () => {
  // catches: rotate at the cap in the middle of a word, replay the overlap as new speech, or burst the backlog
  it('ends the old stream cleanly, starts the next at the next sample, speaks nothing twice and never reaches the cap', () => withRig(OPTIONS, async (rig) => {
    const first = await rig.soniox.waitForStream(1);
    const started = Date.now();
    let said = false;
    while (rig.soniox.streams.length < 2 && Date.now() - started < 9000) {
      rig.write('remote', 4800);
      if (!said && Date.now() - started > 500) { first.emitFinalWords(['hello'], 0); said = true; }
      await quietFor(100);
    }
    assert.equal(rig.soniox.streams.length, 2, 'the stream was not rotated');
    const second = rig.soniox.streams[1];
    const rotatedAt = Date.now();
    await waitFor(() => first.messages.some((message) => message.kind === 'end'), 3000, 'the old stream to be ended');
    const sent = Buffer.concat(first.audioBytes);
    // a keepalive may be the new stream's first request; the audio is what joins the two streams. The source keeps writing, as a
    // live one does: the boundary can fall on the last written sample, and then only new audio reaches the new stream
    const waitStarted = Date.now();
    while (second.audioBytes.length === 0 && Date.now() - waitStarted < 3000) { rig.write('remote', 1600); await quietFor(100); }
    assert.ok(second.audioBytes.length > 0, 'audio on the new stream');
    const lastBefore = sent.readInt16LE(sent.length - 2);
    const firstAfter = second.audioBytes[0].readInt16LE(0);
    assert.equal(firstAfter, (lastBefore + 1) % 32749, 'the new stream is not disjoint from, and contiguous with, the old one');
    assert.ok(first.audioMs < CAP_MS, 'the old stream reached its cap');
    await quietFor(300);
    assert.ok(second.audioMs <= ((Date.now() - rotatedAt) / 1000) * 2000 + 600, 'the backlog was sent as a burst');
    assert.deepEqual(rig.soniox.refusalCodes(), []);
    assert.deepEqual(journalTexts(rig.journal), ['hello']);
    assert.deepEqual(rig.sink.finalTexts(), ['hello']);
  }));

  // catches: rotation comes as soon as the margin opens, in the middle of a word, instead of waiting for a quiet boundary until
  // the last third of the margin
  it('keeps a stream with open speech past the start of the margin', () => withRig(OPTIONS, async (rig) => {
    const first = await rig.soniox.waitForStream(1);
    const started = Date.now();
    while (rig.soniox.streams.length < 2 && Date.now() - started < 9000) {
      rig.write('remote', 4800);
      first.emitPartialWords(['still', 'talking', String(Date.now() - started)], 0);
      await quietFor(100);
    }
    const age = Date.now() - started;
    assert.equal(rig.soniox.streams.length, 2, 'the stream was not rotated');
    // the margin opens at 3000 ms; with speech still open, rotation waits until 3667 ms
    assert.ok(age >= 3400, `rotated mid-speech after ${age} ms`);
    assert.ok(first.audioMs < CAP_MS, 'the old stream reached its cap');
  }));
});
