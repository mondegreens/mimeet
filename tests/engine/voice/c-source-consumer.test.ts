import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { buildFinalOf, makeConsumer, type ConsumerLike } from './fixtures/engine-shapes.ts';
import { LineServer, envelope, replyTo, type LineConnection } from './fixtures/line-server.ts';
import { makeSourceRef } from './fixtures/pcm.ts';
import { field, makeTempDir, removeDir, waitFor } from './fixtures/wait.ts';

const CALL = 'call-1';
const INSTANCE = 'capture-instance-1';
let dir = '';
let server: LineServer;
let consumer: ConsumerLike | null = null;
let transcript = '';

beforeEach(async () => {
  dir = makeTempDir('voicecons');
  transcript = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(transcript, '');
  server = new LineServer(path.join(dir, 'w.sock'));
  await server.listen();
  server.onConnection = (connection) => {
    connection.socket.on('data', () => {
      for (const message of connection.ofType('main_hello')) {
        if (!(message as Record<string, unknown>).answered) { (message as Record<string, unknown>).answered = true; connection.send(replyTo(message)); }
      }
    });
  };
});

afterEach(async () => {
  if (consumer !== null) await consumer.stop();
  consumer = null;
  await server.close();
  removeDir(dir);
});

function startConsumer(consume: (event: unknown, cursor: number) => void, voiceEvent?: (lane: string, event: unknown) => void): ConsumerLike {
  consumer = makeConsumer({ sock: server.path, callId: CALL, captureInstance: INSTANCE, transcriptFile: transcript, consume, voiceEvent });
  void consumer.start();
  return consumer;
}

/** A final as the worker sends it; `segment` is its provider segment index, so its identity is derived, never chosen. */
function finalOf(segment: number): Record<string, unknown> {
  return buildFinalOf({
    id: { call_id: CALL, source_kind: 'remote', source_generation: 1, provider_session: 'session-1', provider_segment_index: segment },
    text: `text ${segment}`, ref: makeSourceRef({ kind: 'remote', rate: 48000 }), timing: { state: 'pending' }, language: { state: 'unknown' },
    provider: 'elevenlabs', ownerId: 'owner-1', commitCause: 'turn_prediction',
  });
}
const idOf = (segment: number): string => String(finalOf(segment).source_event_id);

function sourceEvent(seq: number, cursor: number, segment: number): Record<string, unknown> {
  return envelope('source_event', CALL, INSTANCE, seq, { cursor, event: { kind: 'final', source_event_id: idOf(segment), final: finalOf(segment) } });
}

async function connected(): Promise<LineConnection> {
  const connection = await server.waitForConnection(1, 5000);
  await connection.waitForType('main_hello', 1, 5000);
  return connection;
}

describe('main asks for events after its last durable line', () => {
  // catches: the cursor starts at zero or at the live edge
  it('says hello with the largest cursor stored in the transcript', async () => {
    fs.writeFileSync(transcript, [{ projection_cursor: 3, text: 'a' }, { projection_cursor: 9, text: 'b' }, { text: 'no cursor' }, { projection_cursor: 5 }].map((l) => JSON.stringify(l)).join('\n') + '\n');
    startConsumer(() => undefined);
    const connection = await connected();
    const hello = connection.ofType('main_hello')[0];
    assert.equal(field(hello, 'after_cursor'), 9);
    assert.equal(field(hello, 'consumer'), 'main');
  });
});

describe('main restarted in the middle of a call', () => {
  // failure: after a restart the rest of the call has no transcript. Main says hello before capture has told it which capture this
  // is, the worker refuses that hello, and nothing asks again
  it('says hello again once the worker refused it, and gets what was said', async () => {
    server.onConnection = (connection) => {
      connection.socket.on('data', () => {
        for (const message of connection.ofType('main_hello') as Record<string, unknown>[]) {
          if (message.answered) continue;
          message.answered = true;
          if (field(message, 'capture_instance') !== INSTANCE) { connection.send({ ...replyTo(message), ok: false, value: undefined, error: 'stale_identity' }); continue; }
          connection.send(replyTo(message));
          connection.send(sourceEvent(2, 10, 0));
        }
      });
    };
    let instance = '';
    const consumed: number[] = [];
    consumer = makeConsumer({ sock: server.path, callId: CALL, captureInstance: () => instance, transcriptFile: transcript, consume: (_event, cursor) => { consumed.push(cursor); } });
    void consumer.start();
    const refused = await connected();
    instance = INSTANCE;
    await waitFor(() => consumed.length > 0, 3000, 'the words said since the restart');
    assert.deepEqual(consumed, [10]);
    assert.equal(refused.closed, true);
  });
});

describe('main advances its cursor only after durable consumption', () => {
  it('acknowledges an event with its cursor once the consumer returned', async () => {
    const seen: number[] = [];
    startConsumer((_event, cursor) => { seen.push(cursor); });
    const connection = await connected();
    connection.send(sourceEvent(2, 10, 0));
    const acks = await connection.waitForType('consumer_ack', 1, 3000);
    assert.deepEqual(seen, [10]);
    assert.equal(field(acks[0], 'cursor'), 10);
  });

  // catches: ack before append, so a failed append still moves the cursor
  it('drops the connection and never acknowledges when consumption fails', async () => {
    startConsumer(() => { throw new Error('append failed'); });
    const connection = await connected();
    connection.send(sourceEvent(2, 10, 0));
    await waitFor(() => connection.closed, 5000, 'the connection to be dropped');
    assert.equal(connection.ofType('consumer_ack').length, 0);
  });

  // catches: an event that breaks its contract closes the link, so the same event replays at every reconnect
  it('skips an event that fails its field checks and goes on with the next one', async () => {
    const consumed: number[] = [];
    startConsumer((_event, cursor) => { consumed.push(cursor); });
    const connection = await connected();
    connection.send(envelope('source_event', CALL, INSTANCE, 2, { cursor: 10, event: { kind: 'final', source_event_id: 'final:x', final: { immutable_text: 'no identity' } } }));
    connection.send(sourceEvent(3, 11, 1));
    await connection.waitForType('consumer_ack', 1, 3000);
    assert.deepEqual(consumed, [11]);
    assert.equal(connection.closed, false);
  });

  // catches: replay repeats a transcript append
  // catches: a failing window or log consumer of a voice event tears the link down, so the source stream replays and stalls
  it('keeps the link and the cursor when a voice event consumer fails', async () => {
    const consumed: number[] = [];
    startConsumer((_event, cursor) => { consumed.push(cursor); }, () => { throw new Error('window gone'); });
    const connection = await connected();
    connection.send(envelope('voice_event', CALL, INSTANCE, 2, { lane: 'speak', event: { type: 'translation_done' } }));
    connection.send(sourceEvent(3, 11, 1));
    await connection.waitForType('consumer_ack', 1, 3000);
    assert.deepEqual(consumed, [11]);
    assert.equal(connection.closed, false);
  });

  it('skips and acknowledges an event whose identity is already in the transcript', async () => {
    fs.writeFileSync(transcript, [
      { type: 'final', source_event_id: idOf(0), projection_cursor: 1 },
      { consumed_event_id: 'gap:remote:1:0:4800', projection_cursor: 1 },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n');
    const consumed: string[] = [];
    startConsumer((event) => { consumed.push(String(field(event, 'source_event_id'))); });
    const connection = await connected();
    connection.send(sourceEvent(2, 2, 0));
    connection.send(envelope('source_event', CALL, INSTANCE, 3, { cursor: 3, event: { kind: 'gap', source_event_id: 'gap:remote:1:0:4800', source_kind: 'remote',
      interval: { first: 0, end_exclusive: 4800 }, reason: 'source_gap' } }));
    connection.send(sourceEvent(4, 4, 1));
    await waitFor(() => connection.ofType('consumer_ack').length >= 3, 3000, 'three acknowledgements');
    assert.deepEqual(consumed, [idOf(1)]);
    assert.deepEqual(connection.ofType('consumer_ack').map((ack) => field(ack, 'cursor')), [2, 3, 4]);
  });
});
