import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { iface } from './fixtures/engine-shapes.ts';
import { finalsKeys, journalTexts, withRig } from './fixtures/rig.ts';
import { END_TOKEN, wordTokens } from './mock-vendors/soniox.ts';
import { field, waitFor } from './fixtures/wait.ts';

const SONIOX = { providers: { remote: 'soniox' as const } };

describe('a soniox final is journaled under its own identity and admitted once', () => {
  // catches: control token spoken
  it('turns endpoint-terminated tokens into one final with known timing and no control text', () => withRig(SONIOX, async (rig) => {
    const stream = await rig.soniox.waitForStream(1);
    stream.emit([...wordTokens(['hello', 'world'], 0), END_TOKEN]);
    await waitFor(() => rig.sink.finals().length === 1, 5000, 'the final');
    assert.deepEqual(rig.sink.finalTexts(), ['hello world']);
    assert.equal(field(rig.sink.finals()[0], 'timing', 'state'), 'known');
    assert.deepEqual(rig.soniox.refusals, []);
  }));

  // catches: identity from a text hash
  // (a Soniox final is identified by its provider identity {session, seq, token_index}, packed as the segment index)
  it('keeps two identical replies as two finals with their provider identities', () => withRig(SONIOX, async (rig) => {
    const stream = await rig.soniox.waitForStream(1);
    stream.emitFinalWords(['yes'], 0);
    stream.emitFinalWords(['yes'], 2000);
    await waitFor(() => rig.sink.finals().length === 2, 5000, 'both finals');
    const keys = finalsKeys(rig.journal);
    assert.equal(new Set(keys).size, 2);
    const indexes = keys.map((key) => (iface.parseFinalKey(key.slice('final:'.length)) as Record<string, unknown>).provider_segment_index);
    assert.ok(indexes.every((index) => typeof index === 'number'), `identities ${JSON.stringify(indexes)}`);
    assert.equal(new Set(indexes).size, 2);
  }));

  // catches: terminal message processed before its payload
  it('commits tokens that arrive together with the finished flag, with the identity of that message', () => withRig(SONIOX, async (rig) => {
    const stream = await rig.soniox.waitForStream(1);
    stream.emitWithFinished([...wordTokens(['last', 'words'], 0), END_TOKEN]);
    await waitFor(() => rig.sink.finals().length === 1, 5000, 'the final');
    assert.deepEqual(journalTexts(rig.journal), ['last words']);
    const [key] = finalsKeys(rig.journal);
    const index = (iface.parseFinalKey(key!.slice('final:'.length)) as Record<string, unknown>).provider_segment_index as number;
    assert.equal(Math.floor(index / 2 ** 20), stream.seq, 'the final carries the sequence number of the message that finished the stream');
  }));
});

describe('a soniox reconnect loses nothing and repeats nothing', () => {
  // catches: resend from the beginning, or replay the finals again
  it('resumes after a dropped connection, resends only the missing message and delivers each final once', () => withRig({ ...SONIOX, preloadFrames: { remote: 0 } }, async (rig) => {
    const stream = await rig.soniox.waitForStream(1);
    stream.emitFinalWords(['first'], 0);
    rig.write('remote', 4800 * 5);
    await stream.waitForRequests(5, 8000);
    const nextPong = stream.pingIds.length + 1;
    await waitFor(() => stream.pongsSent >= nextPong, 8000, 'a pong after the fifth message');
    stream.reportedLastRequest = 6;
    stream.dropAtRequest = 7;
    rig.write('remote', 4800 * 2);
    await stream.waitForConnections(2, 8000);
    await waitFor(() => stream.messages.some((message) => message.connectionIndex === 1), 8000, 'the resent message');
    const resent = stream.messages.filter((message) => message.connectionIndex === 1);
    assert.equal(resent[0].n, 7);
    assert.ok(resent[0].bytes.equals(stream.messages.find((message) => message.connectionIndex === 0 && message.n === 7)!.bytes));
    stream.emitFinalWords(['second'], 3000);
    await waitFor(() => rig.sink.finals().length === 2, 8000, 'the final after reconnect');
    assert.deepEqual(rig.sink.finalTexts(), ['first', 'second']);
    assert.equal(rig.soniox.refusalCodes().includes('message_before_reconnected'), false);
    assert.equal(rig.soniox.refusalCodes().includes('client_closed_1000'), false);
    assert.equal(rig.soniox.refusalCodes().includes('empty_binary_frame'), false);
  }));
});

describe('a soniox session drains through finished at call end', () => {
  // catches: close at the first final plus 300 ms
  it('sends the ending frame, waits for the tail and finished, and keeps the tail out of the lane', () => withRig({ ...SONIOX, preloadFrames: { remote: 10000 } }, async (rig) => {
    const stream = await rig.soniox.waitForStream(1);
    await stream.waitForRequests(1, 8000);
    stream.holdFinished = true;
    const ending = rig.path.callEnd({ remote: 10000 });
    await waitFor(() => stream.messages.some((message) => message.kind === 'end'), 5000, 'the ending frame');
    stream.emitFinalWords(['tail'], 5000);
    stream.finish();
    const outcome = JSON.stringify(await ending);
    assert.match(outcome, /complete/);
    assert.equal(Buffer.concat(stream.audioBytes).length, 20000);
    assert.deepEqual(journalTexts(rig.journal), ['tail']);
    assert.deepEqual(rig.sink.finalTexts(), []);
  }));

  // catches: a timeout reported as complete
  it('journals the drain timeout as a fault with the uncovered interval and does not claim completion', () => withRig({ ...SONIOX, preloadFrames: { remote: 10000 }, callEndDrainMs: 1000 }, async (rig) => {
    const stream = await rig.soniox.waitForStream(1);
    await stream.waitForRequests(1, 8000);
    stream.holdFinished = true;
    const outcome = await rig.path.callEnd({ remote: 10000 }) as { source_kind: string; drained: string }[];
    assert.equal(outcome.find((entry) => entry.source_kind === 'remote')?.drained, 'timeout', JSON.stringify(outcome));
    assert.ok(rig.journal.keysWithPrefix('gap:remote:').some((key) => key.endsWith('call_end_drain_timeout')));
  }));
});
