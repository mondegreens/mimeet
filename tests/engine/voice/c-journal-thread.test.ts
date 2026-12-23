import assert from 'node:assert/strict';
import fs from 'node:fs';
import { afterEach, describe, it } from 'node:test';
import { rejectionOf } from './fixtures/bind.ts';
import { measureLag } from './fixtures/lag.ts';
import { commitOf, openRealJournal, type RealJournalHandle } from './fixtures/real-journal.ts';
import { reasonOf, waitFor } from './fixtures/wait.ts';

const handles: RealJournalHandle[] = [];
const LANE_BYTES = 24 * 1024 * 1024;
const SHARED_BYTES = 8 * 1024 * 1024;
const TOTAL_BYTES = 64 * 1024 * 1024;

async function journal(options: Parameters<typeof openRealJournal>[0] = {}): Promise<RealJournalHandle> {
  const handle = await openRealJournal(options);
  handles.push(handle);
  return handle;
}

function physicalBytes(file: string): number {
  return ['', '-wal', '-shm'].reduce((sum, suffix) => sum + (fs.existsSync(file + suffix) ? fs.statSync(file + suffix).size : 0), 0);
}

async function fillUntilFull(handle: RealJournalHandle, lane: string, kind: string, limit: number): Promise<number> {
  let written = 0;
  for (let i = 0; i < 200; i++) {
    const reason = await handle.journal.request(lane, commitOf(`fill-${lane}-${i}`, 4, 200_000, kind, lane)).then(() => null, (error: unknown) => reasonOf(error));
    if (reason === 'journal_lane_full') return written;
    if (reason !== null) throw new Error(`unexpected refusal ${reason}`);
    written += 800_000;
    if (written > limit * 2) break;
  }
  throw new Error(`the ${lane} lane never reported a full share`);
}

afterEach(async () => {
  while (handles.length > 0) {
    const handle = handles.pop()!;
    await Promise.resolve(handle.journal.close(500)).catch(() => undefined);
    handle.remove();
  }
});

describe('all SQLite work runs in the journal thread', () => {
  it('commits 1000 transactions without stalling the event loop', async () => {
    const handle = await journal();
    const lanes = ['speak', 'listen', 'shared'];
    const { result, lag } = await measureLag(async () => {
      const cursors: number[] = [];
      for (let batch = 0; batch < 50; batch++) {
        const requests = Array.from({ length: 20 }, (_, i) => {
          const n = batch * 20 + i;
          // records small enough that a third of the load fits the shared lane's 8 MiB share: this test is about the loop, not quotas
          return handle.journal.request(lanes[n % 3], commitOf(`load-${n}`, 8, 200, 'usage', lanes[n % 3]));
        });
        for (const reply of await Promise.all(requests)) cursors.push((reply as { cursor: number }).cursor);
      }
      return cursors;
    });
    assert.equal(result.length, 1000);
    assert.ok(lag.maxGapMs < 50, `the event loop stalled for ${lag.maxGapMs.toFixed(1)} ms`);
    assert.ok(lag.ticks >= lag.elapsedMs / 5 / 3, `only ${lag.ticks} timer ticks in ${lag.elapsedMs.toFixed(0)} ms`);
  });

  it('answers a repeated key with the same cursor and refuses a changed body', async () => {
    const handle = await journal();
    const first = await handle.journal.request('speak', { op: 'commit', records: [{ key: 'k1', lane: 'speak', kind: 'usage', payload: { a: 1, b: 2 } }] });
    const again = await handle.journal.request('speak', { op: 'commit', records: [{ key: 'k1', lane: 'speak', kind: 'usage', payload: { b: 2, a: 1 } }] });
    // a commit answers one cursor per record
    assert.deepEqual(again, first);
    const error = await rejectionOf(handle.journal.request('speak', { op: 'commit', records: [{ key: 'k1', lane: 'speak', kind: 'usage', payload: { a: 9 } }] }));
    assert.equal(reasonOf(error), 'journal_identity_conflict');
  });

  it('rejects a full mailbox for that lane only', async () => {
    const handle = await journal();
    const listen = Array.from({ length: 60 }, (_, i) => handle.journal.request('listen', commitOf(`flood-${i}`, 4, 50_000, 'usage', 'listen')).then(() => 'ok', (error: unknown) => reasonOf(error)));
    const speak = handle.journal.request('speak', commitOf('speak-one', 1, 100, 'usage', 'speak')).then(() => 'ok', (error: unknown) => reasonOf(error));
    const outcomes = await Promise.all(listen);
    assert.ok(outcomes.filter((outcome) => outcome === 'journal_mailbox_full').length >= 40, `${outcomes.filter((o) => o === 'journal_mailbox_full').length} rejected`);
    assert.equal(await speak, 'ok');
  });
});

describe('a journal thread that cannot go on rejects explicitly', () => {
  it('reports a journal that belongs to another call as fatal and rejects everything after', async () => {
    const first = await journal({ callId: 'call-A' });
    await first.journal.request('speak', commitOf('a', 1, 10));
    await first.journal.close(500);
    const second = await journal({ dir: first.dir, callId: 'call-B', start: false });
    const pending = second.journal.request('speak', commitOf('b', 1, 10));
    const started = second.journal.start().then(() => 'started', (error: unknown) => reasonOf(error));
    const outcome = reasonOf(await rejectionOf(pending));
    await started;
    assert.match(outcome, /journal_wrong_call|journal_unavailable/);
    await waitFor(() => second.fatals.length >= 1, 4000, 'the fatal event');
    assert.equal(second.fatals.length, 1);
    assert.match(second.fatals[0], /journal_wrong_call|journal_unavailable/);
    assert.equal(reasonOf(await rejectionOf(second.journal.request('speak', commitOf('c', 1, 10)))), 'journal_unavailable');
    assert.match(String(second.journal.faulted), /journal_wrong_call|journal_unavailable/, 'the journal keeps the reason it stopped');
  });

  it('keeps the records of an earlier thread readable by a later one for the same call', async () => {
    const first = await journal();
    await first.journal.request('speak', { op: 'commit', records: [{ key: 'keep-me', lane: 'speak', kind: 'usage', payload: { n: 1 } }] });
    await first.journal.close(500);
    const second = await journal({ dir: first.dir });
    const stored = await second.journal.request('speak', { op: 'record', key: 'keep-me' });
    assert.deepEqual((stored as { payload: unknown }).payload, { n: 1 });
  });
});

describe('the text journal keeps a separate share for each lane inside 64 MiB', () => {
  it('lets one lane fill its share while the other lanes keep committing', async () => {
    const handle = await journal();
    const written = await fillUntilFull(handle, 'listen', 'usage', LANE_BYTES);
    assert.ok(written <= LANE_BYTES, `the listen lane wrote ${written} bytes past its ${LANE_BYTES} share`);
    const speak = await handle.journal.request('speak', commitOf('speak-after', 1, 1000, 'usage', 'speak'));
    assert.ok(speak[0] > 0);
    const shared = await handle.journal.request('shared', commitOf('shared-after', 1, 1000, 'usage', 'shared'));
    assert.ok(shared[0] > 0);
    const terminal = await handle.journal.request('terminal', { op: 'commit', records: [{ key: 'terminal-ok', lane: 'terminal', kind: 'disposition', payload: { unit_id: 'u1' } }] });
    assert.ok(terminal[0] > 0);
  });

  // catches: only the journal's total bounds a write, so one lane can take the space the other lanes were promised
  it('refuses a lane past its own share long before the journal is full', async () => {
    const share = 4 * 1024 * 1024;
    const handle = await journal({ tunables: { 'journal.lane_bytes.listen': share } });
    // the helper counts payload characters, not the bytes the journal charges, so the bound is the order of the share, while a
    // lane bounded only by the 64 MiB total runs on to the journal's physical cap
    const written = await fillUntilFull(handle, 'listen', 'usage', TOTAL_BYTES);
    assert.ok(written <= 4 * share, `the listen lane took ${written} bytes with a ${share} share`);
  });

  it('writes nothing of a transaction that does not fit', async () => {
    const handle = await journal();
    await fillUntilFull(handle, 'listen', 'usage', LANE_BYTES);
    const error = await rejectionOf(handle.journal.request('listen', commitOf('partial', 4, 200_000, 'usage', 'listen')));
    assert.equal(reasonOf(error), 'journal_lane_full');
    assert.equal(await handle.journal.request('listen', { op: 'record', key: 'partial-0' }), null);
  });

  it('gives the terminal lane only dispositions, progress and gaps', async () => {
    const handle = await journal();
    const error = await rejectionOf(handle.journal.request('terminal', { op: 'commit', records: [{ key: 'u', lane: 'terminal', kind: 'usage', payload: {} }] }));
    assert.ok(reasonOf(error).length > 0);
  });

  // catches: commit answers with made-up cursors before the journal has written, so a refused record looks durable
  it('rejects a commit the journal refuses instead of answering with a cursor', async () => {
    const handle = await journal();
    const journalApi = handle.journal as unknown as { commit(lane: string, records: unknown[]): Promise<number[]> };
    const error = await rejectionOf(journalApi.commit('terminal', [{ key: 'u', lane: 'terminal', kind: 'usage', payload: {} }]));
    assert.ok(reasonOf(error).length > 0);
  });

  it('keeps database, log and index files inside the total cap once every share is used', async () => {
    const handle = await journal();
    await fillUntilFull(handle, 'listen', 'usage', LANE_BYTES);
    await fillUntilFull(handle, 'shared', 'usage', SHARED_BYTES);
    assert.ok(physicalBytes(handle.file) <= TOTAL_BYTES, `${physicalBytes(handle.file)} bytes on disk`);
  });
});
