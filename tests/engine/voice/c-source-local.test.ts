import assert from 'node:assert/strict';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { makeLocalRecovery, type LocalRecoveryLike } from './fixtures/engine-shapes.ts';
import { LineServer, type LineConnection } from './fixtures/line-server.ts';
import { EventTape, field, makeTempDir, quietFor, removeDir, waitFor } from './fixtures/wait.ts';
import { makeSourceRef } from './fixtures/pcm.ts';

const CALL = 'call-1';
const RANGE = { first: 0, end_exclusive: 48000 };
const REF = makeSourceRef({ kind: 'remote', rate: 16000, viewKind: 'converted', parentViewId: 'remote:processed:s16le:48000' });
const RAW_REF = { ...REF, view_id: 'remote:raw:s16le:16000' };

let dir = '';
let server: LineServer;
let local: LocalRecoveryLike;
let tape: EventTape;

beforeEach(async () => {
  dir = makeTempDir('voicelocal');
  server = new LineServer(path.join(dir, 'l.sock'));
  await server.listen();
});

afterEach(async () => {
  await local?.stop();
  await server.close();
  removeDir(dir);
});

async function startLocal(options: { queue?: number; timeoutMs?: number } = {}): Promise<LineConnection> {
  const made = makeLocalRecovery({ sock: server.path, callId: CALL, queue: options.queue, timeoutMs: options.timeoutMs ?? 600, heartbeatMs: 50 });
  local = made.local;
  tape = made.tape;
  void local.start();
  const connection = await server.waitForConnection(1, 5000);
  await tape.waitForCount('up', 1, 5000);
  return connection;
}

/** Answers every span request: with a result, or with local speech's refusal message `err` when `refusal` is given. */
function answerSpans(connection: LineConnection, outcome: (id: unknown) => Record<string, unknown>, refusal?: string): void {
  connection.socket.on('data', () => {
    for (const message of connection.ofType('transcribe_span')) {
      const record = message as Record<string, unknown>;
      if (record.answered === true) continue;
      record.answered = true;
      connection.send(refusal ? { type: 'err', id: record.id, err: refusal } : { type: 'transcribe_result', id: record.id, ...outcome(record.id) });
    }
  });
}

describe('local recovery speaks to local speech as the voice worker of this call', () => {
  // catches: hello without the call id
  it('says hello with its role and call, then keeps a heartbeat', async () => {
    const connection = await startLocal();
    await waitFor(() => connection.ofType('hello').length > 0, 3000, 'the hello at local speech');
    const hello = connection.ofType('hello')[0];
    assert.equal(field(hello, 'role'), 'voice_worker');
    assert.equal(field(hello, 'call_id'), CALL);
    assert.equal(field(hello, 'epoch'), 0);
    await waitFor(() => connection.ofType('heartbeat').length >= 2, 3000, 'two heartbeats');
  });

  // the shared socket server of local speech sends every peer a transport heartbeat four times a second; refusing it would log a line
  // each time, about 14,000 lines an hour of a call
  it('takes the socket server\'s transport heartbeat silently and still refuses a malformed message', async () => {
    const connection = await startLocal();
    for (let i = 0; i < 5; i++) connection.send({ type: 'hb' });
    await quietFor(200);
    assert.equal(tape.count('refused'), 0, 'a transport heartbeat is not a refused message');
    connection.send({ type: 'asr_final' });
    await tape.waitForCount('refused', 1, 3000);
  });

  // catches: resume at the live edge, or a hello for no call
  it('reports down when local speech goes away and subscribes again for the same call when it returns', async () => {
    const connection = await startLocal();
    connection.destroy();
    await tape.waitForCount('down', 1, 3000);
    await server.waitForConnection(2, 8000);
    await tape.waitForCount('up', 2, 8000);
    await waitFor(() => server.connections[1].received.length > 0, 3000, 'the second hello');
    assert.equal(field(server.connections[1].received[0], 'call_id'), CALL);
  });
});

describe('local recovery refuses what local speech must never see', () => {
  // catches: a raw view is allowed as a fallback
  it('refuses a raw view without sending anything, then serves a processed view', async () => {
    const connection = await startLocal();
    answerSpans(connection, () => ({ source_ref: REF, words: [], range: RANGE, rtf: 0.1 }));
    const refused = await local.transcribe(RAW_REF, RANGE, 'parakeet', ['en']);
    assert.deepEqual(refused, { ok: false, reason: 'bad_view' });
    const served = await local.transcribe(REF, RANGE, 'parakeet', ['en']);
    assert.equal(served.ok, true);
    assert.equal(connection.ofType('transcribe_span').length, 1);
  });

  it('turns a language the local model does not list into a refusal, never into text', async () => {
    const connection = await startLocal();
    answerSpans(connection, () => ({}), 'language_unsupported');
    const outcome = await local.transcribe(REF, RANGE, 'parakeet', ['sq']);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.reason, 'language_unsupported');
  });

  it('says local_unavailable when local speech is down', async () => {
    const connection = await startLocal();
    connection.destroy();
    await tape.waitForCount('down', 1, 3000);
    const outcome = await local.transcribe(REF, RANGE, 'parakeet', ['en']);
    assert.deepEqual(outcome, { ok: false, reason: 'local_unavailable' });
  });

  it('says local_timeout when local speech never answers', async () => {
    await startLocal({ timeoutMs: 200 });
    const outcome = await local.transcribe(REF, RANGE, 'parakeet', ['en']);
    assert.deepEqual(outcome, { ok: false, reason: 'local_timeout' });
  });

  // catches: unbounded request queue
  it('says busy for a request beyond the queue bound', async () => {
    await startLocal({ queue: 2, timeoutMs: 2000 });
    const first = local.transcribe(REF, RANGE, 'parakeet', ['en']);
    const second = local.transcribe(REF, RANGE, 'parakeet', ['en']);
    const third = await local.transcribe(REF, RANGE, 'parakeet', ['en']);
    assert.deepEqual(third, { ok: false, reason: 'busy' });
    void first;
    void second;
  });

  it('ignores a final for a raw view and accepts one for a processed view', async () => {
    const connection = await startLocal();
    const words = [{ text: 'hello', first: 0, end_exclusive: 8000 }];
    connection.send({ type: 'asr_final', source_ref: RAW_REF, job_id: 'j1', words, range: RANGE, model: 'parakeet', language: 'en' });
    connection.send({ type: 'asr_final', source_ref: REF, job_id: 'j2', words, range: RANGE, model: 'parakeet', language: 'en' });
    await tape.waitForCount('final', 1, 3000);
    await quietFor(100);
    assert.equal(tape.count('final'), 1);
    assert.equal(field(tape.named('final')[0], 'job_id'), 'j2');
  });
});
