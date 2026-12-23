import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { makeOutbox, sourceEventOf, type OutboxPeer } from './fixtures/engine-shapes.ts';
import { MemoryJournal, type JournalKind } from './fixtures/journal-memory.ts';
import { field, waitFor } from './fixtures/wait.ts';

class CapturePeer implements OutboxPeer {
  readonly messages: Record<string, unknown>[] = [];
  closed = false;
  refuseAfter = Number.POSITIVE_INFINITY;
  send(message: Record<string, unknown>): boolean {
    if (this.closed || this.messages.length >= this.refuseAfter) return false;
    this.messages.push(message);
    return true;
  }
  close(): void { this.closed = true; }
  cursors(): number[] { return this.messages.filter((m) => m.type === 'source_event').map((m) => Number(m.cursor)); }
  pageEnds(): Record<string, unknown>[] { return this.messages.filter((m) => m.type === 'replay_page_end'); }
}

function finalPayload(i: number): Record<string, unknown> {
  return { source_event_id: `final:k${i}`, immutable_text: `text ${i}` };
}

function seeded(count: number): MemoryJournal {
  const journal = new MemoryJournal();
  for (let i = 1; i <= count; i++) journal.seedEvent('listen', { key: `final:k${i}`, lane: 'listen', kind: 'source_final', payload: finalPayload(i) });
  return journal;
}

describe('main replays from its cursor in pages, then live, in journal order', () => {
  // catches: replay in one unbounded burst, or from cursor zero
  it('replays after the given cursor in pages with a page end after each, then goes live', async () => {
    const outbox = makeOutbox(seeded(10), 4);
    const peer = new CapturePeer();
    await outbox.attach(peer, 'request-1', 3);
    await waitFor(() => peer.pageEnds().length >= 2, 3000, 'two replay pages');
    assert.deepEqual(peer.cursors(), [4, 5, 6, 7, 8, 9, 10]);
    const ends = peer.pageEnds();
    assert.equal(ends[0].through_cursor, 7);
    assert.equal(ends[0].more, true);
    assert.equal(ends[ends.length - 1].more, false);
    assert.equal(ends[ends.length - 1].through_cursor, 10);
    outbox.published(11, { cursor: 11, key: 'final:k11', lane: 'listen', kind: 'source_final', payload: finalPayload(11) });
    await waitFor(() => peer.cursors().includes(11), 3000, 'the live event');
    assert.deepEqual(peer.cursors().slice(-2), [10, 11]);
  });

  // catches: ack before append lets the cursor pass a failed event
  it('writes the journal consumers table only when main acknowledges', async () => {
    const journal = seeded(5);
    const outbox = makeOutbox(journal, 10);
    const peer = new CapturePeer();
    await outbox.attach(peer, 'request-1', 0);
    await waitFor(() => peer.cursors().length === 5, 3000, 'the replay');
    assert.equal(journal.consumerCursorNow('main'), 0);
    await outbox.acknowledged(3);
    assert.equal(journal.consumerCursorNow('main'), 3);
  });

  it('starts after the larger of the journal cursor and the cursor main reports', async () => {
    const journal = seeded(10);
    await journal.consumerAck('main', 8);
    const outbox = makeOutbox(journal, 10);
    const peer = new CapturePeer();
    await outbox.attach(peer, 'request-1', 3);
    await waitFor(() => peer.pageEnds().length >= 1, 3000, 'the replay page');
    assert.deepEqual(peer.cursors(), [9, 10]);
  });

  // catches: a live event overtakes the replay
  it('buffers events committed during the replay and sends them after it, in cursor order', async () => {
    const outbox = makeOutbox(seeded(10), 4);
    const peer = new CapturePeer();
    const attaching = outbox.attach(peer, 'request-1', 0);
    outbox.published(11, { cursor: 11, key: 'final:k11', lane: 'listen', kind: 'source_final', payload: finalPayload(11) });
    outbox.published(12, { cursor: 12, key: 'final:k12', lane: 'listen', kind: 'source_final', payload: finalPayload(12) });
    await attaching;
    await waitFor(() => peer.cursors().length === 12, 3000, 'the replay and the buffered events');
    assert.deepEqual(peer.cursors(), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });

  // catches: a refused send is ignored and the stream continues with a hole
  it('closes the peer when a send is refused so main replays from its acknowledged cursor', async () => {
    const outbox = makeOutbox(seeded(6), 10);
    const peer = new CapturePeer();
    peer.refuseAfter = 3;
    await outbox.attach(peer, 'request-1', 0);
    await waitFor(() => peer.closed, 3000, 'the peer to be closed');
    outbox.published(7, { cursor: 7, key: 'final:k7', lane: 'listen', kind: 'source_final', payload: finalPayload(7) });
    assert.equal(peer.cursors().includes(7), false);
    assert.ok(peer.cursors().every((cursor, i) => cursor === i + 1), 'a hole appeared in the stream');
  });

  it('stops delivering to a peer that detached', async () => {
    const outbox = makeOutbox(seeded(2), 10);
    const peer = new CapturePeer();
    await outbox.attach(peer, 'request-1', 0);
    await waitFor(() => peer.pageEnds().length >= 1, 3000, 'the replay page');
    outbox.detach(peer);
    outbox.published(3, { cursor: 3, key: 'final:k3', lane: 'listen', kind: 'source_final', payload: finalPayload(3) });
    assert.deepEqual(peer.cursors(), [1, 2]);
  });
});

describe('an event confirmed late, under a cursor main has already passed', () => {
  const late = { cursor: 2, key: 'final:k2', lane: 'listen' as const, kind: 'source_final' as const, payload: finalPayload(2) };

  // catches: live events at or before the last one sent are dropped
  it('reaches main at once while main listens', async () => {
    const outbox = makeOutbox(seeded(5), 10);
    const peer = new CapturePeer();
    await outbox.attach(peer, 'request-1', 3);
    assert.deepEqual(peer.cursors(), [4, 5]);
    outbox.published(2, late);
    assert.deepEqual(peer.cursors(), [4, 5, 2]);
  });

  // catches: what is confirmed while main is away is left to the replay, which starts after it
  it('reaches main when it connects again', async () => {
    const outbox = makeOutbox(seeded(5), 10);
    const first = new CapturePeer();
    await outbox.attach(first, 'request-1', 0);
    outbox.detach(first);
    outbox.published(2, late);
    const second = new CapturePeer();
    await outbox.attach(second, 'request-2', 5);
    assert.deepEqual(second.cursors(), [2]);
  });
});

describe('every journal event reaches main with its durable identity', () => {
  const cases: [JournalKind, string, string][] = [
    ['source_final', 'final:[k]', 'final'],
    ['metadata', 'meta:[k]:2', 'metadata'],
    ['conflict', 'conflict:[k]:2', 'conflict'],
  ];

  for (const [kind, key, expected] of cases) {
    // catches: a new id per revision
    it(`maps a ${kind} record to a ${expected} event that keeps the journal key as its id`, () => {
      const event = sourceEventOf({ cursor: 7, key, lane: 'listen', kind, payload: { source_event_id: key, revision: 2, final: '[k]' } });
      assert.equal(field(event, 'kind'), expected);
      assert.equal(field(event, 'source_event_id') ?? field(event, expected, 'source_event_id') ?? field(event, 'revision', 'source_event_id'), key);
    });
  }
});
