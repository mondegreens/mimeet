import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { buildFinalOf, iface, makeConsumer, type ConsumerLike } from './fixtures/engine-shapes.ts';
import { makeSourceRef } from './fixtures/pcm.ts';
import { MemoryJournal } from './fixtures/journal-memory.ts';
import { startOutboxServer, type OutboxServer } from './fixtures/outbox-server.ts';
import { field, makeTempDir, quietFor, removeDir, waitFor } from './fixtures/wait.ts';

const CALL = 'call-1';
const INSTANCE = 'capture-instance-1';
let dir = '';
let journal: MemoryJournal;
let outbox: OutboxServer;
let transcript = '';
let consumer: ConsumerLike | null = null;

function keyOf(index: number): string {
  return iface.finalKey({ call_id: CALL, source_kind: 'remote', source_generation: 1, provider_session: 'session-1', provider_segment_index: index });
}

/** A final as the worker journals it, so it passes main's field checks on the way out. */
function seedFinal(index: number): void {
  const final = buildFinalOf({
    id: { call_id: CALL, source_kind: 'remote', source_generation: 1, provider_session: 'session-1', provider_segment_index: index },
    text: `line ${index}`, ref: makeSourceRef({ kind: 'remote', rate: 48000, callId: CALL, captureInstance: INSTANCE }), timing: { state: 'pending' },
    language: { state: 'unknown' }, provider: 'elevenlabs', ownerId: 'owner-1', commitCause: 'turn_prediction',
  });
  journal.seedEvent('listen', { key: `final:${keyOf(index)}`, lane: 'listen', kind: 'source_final', payload: final });
}

function lines(): Record<string, unknown>[] {
  return fs.readFileSync(transcript, 'utf8').split('\n').filter((line) => line.length > 0).map((line) => JSON.parse(line) as Record<string, unknown>);
}

function startConsumer(failOnce: number | null = null): ConsumerLike {
  let failed = false;
  consumer = makeConsumer({
    sock: outbox.server.path, callId: CALL, captureInstance: INSTANCE, transcriptFile: transcript,
    consume: (event, cursor) => {
      if (failOnce === cursor && !failed) { failed = true; throw new Error('append failed'); }
      const id = field(event, 'source_event_id') ?? field(event, 'final', 'source_event_id') ?? field(event, 'revision', 'source_event_id');
      fs.appendFileSync(transcript, `${JSON.stringify({ type: field(event, 'kind'), source_event_id: id, projection_cursor: cursor })}\n`);
    },
  });
  void consumer.start();
  return consumer;
}

beforeEach(async () => {
  dir = makeTempDir('voicemain');
  transcript = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(transcript, '');
  journal = new MemoryJournal();
  outbox = await startOutboxServer(dir, journal, 3);
});

afterEach(async () => {
  if (consumer !== null) await consumer.stop();
  consumer = null;
  await outbox.close();
  removeDir(dir);
});

describe('main reads replayed source events and loses none and repeats none', () => {
  // catches: ack before append
  it('replays an event whose append failed and writes every final to the transcript once, in order', async () => {
    for (let i = 0; i < 5; i++) seedFinal(i);
    startConsumer(3);
    await waitFor(() => lines().length >= 5, 20000, 'five transcript lines');
    await waitFor(() => journal.consumerCursorNow('main') === 5, 5000, 'the last acknowledgement');
    assert.deepEqual(lines().map((line) => line.projection_cursor), [1, 2, 3, 4, 5]);
    assert.equal(new Set(lines().map((line) => line.source_event_id)).size, 5);
  });

  // catches: replay repeats a transcript append
  it('starts after its last durable line when it restarts and appends nothing twice', async () => {
    for (let i = 0; i < 4; i++) seedFinal(i);
    startConsumer();
    await waitFor(() => journal.consumerCursorNow('main') === 4, 8000, 'all acknowledged');
    await consumer!.stop();
    consumer = null;
    seedFinal(4);
    startConsumer();
    await waitFor(() => lines().length >= 5, 8000, 'the fifth line');
    await quietFor(300);
    assert.equal(lines().length, 5);
    assert.equal(new Set(lines().map((line) => line.source_event_id)).size, 5);
    const hellos = outbox.server.connections.map((connection) => field(connection.ofType('main_hello')[0], 'after_cursor'));
    assert.equal(hellos[hellos.length - 1], 4);
  });

  // catches: a metadata revision becomes a new line
  it('hands a metadata revision to main as the same identity, not a second final', async () => {
    seedFinal(0);
    const key = keyOf(0);
    journal.seedEvent('listen', { key: `meta:${key}:1`, lane: 'listen', kind: 'metadata', payload: { source_event_id: `meta:${key}:1`, final: key, revision: 1, kind: 'timestamps', words: [], received_host_ns: '1000000000' } });
    startConsumer();
    await waitFor(() => journal.consumerCursorNow('main') === 2, 8000, 'both acknowledged');
    assert.equal(lines().filter((line) => line.type === 'final').length, 1);
    assert.equal(lines().filter((line) => line.type === 'metadata').length, 1);
  });
});
