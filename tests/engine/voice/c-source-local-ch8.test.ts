import assert from 'node:assert/strict';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { localViewsOf } from '../../../engine/src/voice/source-local.ts';
import { makeLocalRecovery, type LocalRecoveryLike } from './fixtures/engine-shapes.ts';
import { LineServer, type LineConnection } from './fixtures/line-server.ts';
import { makeSourceRef } from './fixtures/pcm.ts';
import { EventTape, field, makeTempDir, removeDir, waitFor } from './fixtures/wait.ts';

const CALL = 'call-1';
const RANGE = { first: 0, end_exclusive: 48000 };
const MIC_PARENT = 'mic:processed:s16le:48000';
const REMOTE_PARENT = 'remote:processed:s16le:48000';
const LOCAL_MIC = makeSourceRef({ kind: 'mic', rate: 16000, viewKind: 'converted', parentViewId: MIC_PARENT });
const LOCAL_REMOTE = makeSourceRef({ kind: 'remote', rate: 16000, viewKind: 'converted', parentViewId: REMOTE_PARENT });
const MASTER_MIC = makeSourceRef({ kind: 'mic' });
const RAW_MIC = { ...LOCAL_MIC, view_id: 'mic:raw:s16le:16000' };
const OTHER_CALL_MIC = makeSourceRef({ kind: 'mic', rate: 16000, viewKind: 'converted', parentViewId: MIC_PARENT, callId: 'call-2' });

type RecoveryWithViews = LocalRecoveryLike & { setViews(views: unknown[]): unknown };

let dir = '';
let server: LineServer;
let local: RecoveryWithViews;
let up: EventTape;
let languages: EventTape;

beforeEach(async () => {
  dir = makeTempDir('r9ch8');
  server = new LineServer(path.join(dir, 'l.sock'));
  await server.listen();
});

afterEach(async () => {
  await local?.stop();
  await server.close();
  removeDir(dir);
});

async function startLocal(views: unknown[] | null): Promise<LineConnection> {
  const made = makeLocalRecovery({ sock: server.path, callId: CALL, timeoutMs: 600, heartbeatMs: 50 });
  local = made.local as RecoveryWithViews;
  up = made.tape;
  languages = new EventTape();
  languages.attach(local, ['languages']);
  if (views !== null) local.setViews(views);
  void local.start();
  const connection = await server.waitForConnection(1, 5000);
  await up.waitForCount('up', 1, 5000);
  return connection;
}

function localHello(extra: Record<string, unknown>): Record<string, unknown> {
  return { v: 1, type: 'hello', proto: 1, pid: 4242, build_sha: 'test', role: 'local_speech', epoch: 0, ...extra };
}

function viewIds(views: unknown): string[] {
  assert.ok(Array.isArray(views), 'views is a list');
  return views.map((view) => String(field(view, 'view_id')));
}

describe('the worker side of the local speech link speaks the shared line protocol', () => {
  // Mutant: one of the messages is written without the version the shared server insists on, and the server closes the link
  it('puts the protocol version on every message it sends', async () => {
    const connection = await startLocal([LOCAL_MIC, LOCAL_REMOTE]);
    connection.socket.on('data', () => {
      for (const message of connection.ofType('transcribe_span')) {
        const record = message as Record<string, unknown>;
        if (record.answered === true) continue;
        record.answered = true;
        connection.send({ v: 1, type: 'transcribe_result', id: record.id, source_ref: LOCAL_MIC, words: [], range: RANGE, rtf: 0.1 });
      }
    });
    await connection.waitForType('heartbeat', 2, 3000);
    await connection.waitForType('views_changed', 1, 3000);
    const outcome = await local.transcribe(LOCAL_MIC, RANGE, 'tdt_v3', ['en']);
    assert.equal(outcome.ok, true);
    const types = new Set(connection.received.map((message) => message.type));
    for (const expected of ['hello', 'views_changed', 'heartbeat', 'transcribe_span']) {
      assert.ok(types.has(expected), `the worker sent a ${expected}`);
    }
    for (const message of connection.received) {
      assert.equal(message.v, 1, `a ${String(message.type)} message carries v: 1`);
    }
  });

  // Mutant: the hello names no views, or names the master and raw views local speech must never see
  it('says hello with its role, its call and only the converted local views', async () => {
    const mixed = [MASTER_MIC, LOCAL_MIC, RAW_MIC, OTHER_CALL_MIC, LOCAL_REMOTE];
    const connection = await startLocal(localViewsOf(mixed, CALL));
    const hello = connection.received[0];
    assert.equal(field(hello, 'type'), 'hello');
    assert.equal(field(hello, 'role'), 'voice_worker');
    assert.equal(field(hello, 'call_id'), CALL);
    assert.deepEqual(viewIds(field(hello, 'views')).sort(), ['mic:converted:s16le:16000', 'remote:converted:s16le:16000']);
  });

  // Mutant: views_changed goes out before the hello, and the shared server, which consumes the hello itself, refuses it
  it('sends views_changed after the hello with the same views', async () => {
    const connection = await startLocal([LOCAL_MIC, LOCAL_REMOTE]);
    await connection.waitForType('views_changed', 1, 3000);
    const helloAt = connection.received.findIndex((message) => message.type === 'hello');
    const changedAt = connection.received.findIndex((message) => message.type === 'views_changed');
    assert.equal(helloAt, 0);
    assert.ok(changedAt > helloAt, 'views_changed follows the hello');
    assert.deepEqual(viewIds(field(connection.received[changedAt], 'views')).sort(), viewIds(field(connection.received[helloAt], 'views')).sort());
  });

  // Mutant: setViews while connected only changes what the next hello says
  it('sends views_changed with the new views when they change while connected', async () => {
    const connection = await startLocal([LOCAL_MIC]);
    await connection.waitForType('views_changed', 1, 3000);
    local.setViews([LOCAL_MIC, LOCAL_REMOTE]);
    await connection.waitForType('views_changed', 2, 3000);
    const second = connection.ofType('views_changed')[1];
    assert.deepEqual(viewIds(field(second, 'views')).sort(), ['mic:converted:s16le:16000', 'remote:converted:s16le:16000']);
  });

  // Mutant: a span request is written without the version, or without the view and range it is about
  it('writes a span request with its version, view, range, model and languages', async () => {
    const connection = await startLocal([LOCAL_MIC]);
    const pending = local.transcribe(LOCAL_MIC, RANGE, 'tdt_v3', ['en', 'de']);
    const [request] = await connection.waitForType('transcribe_span', 1, 3000);
    assert.equal(field(request, 'v'), 1);
    assert.equal(typeof field(request, 'id'), 'string');
    assert.equal(field(request, 'source_ref', 'view_id'), 'mic:converted:s16le:16000');
    assert.deepEqual(field(request, 'range'), RANGE);
    assert.equal(field(request, 'model'), 'tdt_v3');
    assert.deepEqual(field(request, 'languages'), ['en', 'de']);
    connection.send({ v: 1, type: 'transcribe_result', id: field(request, 'id'), source_ref: LOCAL_MIC, words: [], range: RANGE, rtf: 0.1 });
    assert.equal((await pending).ok, true);
  });
});

describe('the languages local speech reads reach the worker', () => {
  // Mutant: the list in the hello is ignored, so the worker thinks local speech reads every language
  it('emits the languages of the hello local speech answers with', async () => {
    const connection = await startLocal([LOCAL_MIC]);
    connection.send(localHello({ model: 'tdt_v3', languages: ['en', 'de', 'uk'] }));
    await languages.waitForCount('languages', 1, 3000);
    assert.deepEqual(languages.named('languages')[0], ['en', 'de', 'uk']);
  });

  // Mutant: an empty list, which means the model failed to load, is turned into null and read as "no information"
  it('emits an empty list when local speech says its model reads nothing', async () => {
    const connection = await startLocal([LOCAL_MIC]);
    connection.send(localHello({ model: 'tdt_v3', languages: [] }));
    await languages.waitForCount('languages', 1, 3000);
    assert.deepEqual(languages.named('languages')[0], []);
  });

  const malformed: Array<[string, unknown]> = [
    ['a string', 'en'],
    ['a list with a number in it', ['en', 3]],
    ['an object', { en: true }],
  ];
  for (const [name, value] of malformed) {
    // Mutant: a malformed list is passed on and the worker reads junk as a language list
    it(`emits null when the languages are ${name}`, async () => {
      const connection = await startLocal([LOCAL_MIC]);
      connection.send(localHello({ model: 'tdt_v3', languages: value }));
      await languages.waitForCount('languages', 1, 3000);
      assert.equal(languages.named('languages')[0], null);
    });
  }

  // Mutant: the worker keeps the last list after local speech goes away and routes recovery to a recognizer that is not there
  it('emits null when local speech disconnects', async () => {
    const connection = await startLocal([LOCAL_MIC]);
    connection.send(localHello({ model: 'tdt_v3', languages: ['en'] }));
    await languages.waitForCount('languages', 1, 3000);
    connection.destroy();
    await waitFor(() => languages.count('languages') >= 2, 3000, 'the languages event after the disconnect');
    assert.equal(languages.named('languages')[1], null);
  });
});

describe('only the converted local views of this call go to local speech', () => {
  // Mutant: the filter keeps the master view, a raw view or a view of another call
  it('keeps the converted views of this call and drops processed, raw and foreign ones', () => {
    const kept = localViewsOf([MASTER_MIC, LOCAL_MIC, RAW_MIC, OTHER_CALL_MIC, LOCAL_REMOTE], CALL);
    assert.deepEqual(viewIds(kept).sort(), ['mic:converted:s16le:16000', 'remote:converted:s16le:16000']);
    for (const view of kept as unknown[]) assert.equal(field(view, 'call_id'), CALL);
  });

  // Mutant: the filter returns something even when there is nothing to give
  it('gives an empty list when no view qualifies', () => {
    assert.deepEqual(localViewsOf([MASTER_MIC, RAW_MIC, OTHER_CALL_MIC], CALL), []);
    assert.deepEqual(localViewsOf([], CALL), []);
  });
});
