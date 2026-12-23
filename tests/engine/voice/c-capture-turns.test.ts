import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CaptureTurns, turnOf, type Turn } from '../../../engine/src/voice/capture-turns.ts';

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));
function rig() {
  const done: string[] = [], open = new Map<string, () => void>();
  const turns = new CaptureTurns((error) => done.push(`failed:${String((error as Error).message)}`));
  const slow = (turn: Turn, name: string) => turns.run(turn, () => new Promise((resolve) => { open.set(name, () => { done.push(name); resolve(); }); }));
  const quick = (turn: Turn, name: string) => turns.run(turn, async () => { done.push(name); });
  return { turns, done, slow, quick, finish: async (name: string) => { open.get(name)!(); await settle(); } };
}

describe('the order in which capture\'s messages are handled', () => {
  // catches: one queue for both sides; the other side's speech stands still while this side's receipt waits for the disk
  it('one side waiting for the disk does not hold the other', async () => {
    const r = rig();
    r.slow('speak', 'speak receipt'); r.quick('speak', 'speak next'); r.quick('listen', 'listen receipt');
    await settle();
    assert.deepEqual(r.done, ['listen receipt']);
    await r.finish('speak receipt');
    assert.deepEqual(r.done, ['listen receipt', 'speak receipt', 'speak next']);
  });

  // catches: the reply waits behind the very work that asked for it, times out, and a phrase nobody heard is not said again
  it('an answer the worker waits for, and recording turned off, pass a side that waits', async () => {
    const r = rig();
    r.slow('listen', 'listen receipt'); r.quick('now', 'cancel reply'); r.quick('after_hello', 'privacy stop');
    await settle();
    assert.deepEqual(r.done, ['cancel reply', 'privacy stop']);
    await r.finish('listen receipt');
  });

  // catches: recording is turned off while a hello waits, and the hello, handled after it, turns recognition on again
  it('a hello runs alone, and nothing sent after it runs before it', async () => {
    const r = rig();
    r.slow('speak', 'receipt'); r.slow('alone', 'hello'); r.quick('after_hello', 'privacy stop'); r.quick('listen', 'route');
    await settle();
    assert.deepEqual(r.done, []);
    await r.finish('receipt');
    assert.deepEqual(r.done, ['receipt']);
    await r.finish('hello');
    assert.deepEqual(r.done, ['receipt', 'hello', 'privacy stop', 'route']);
  });

  it('a failure is reported and the side goes on', async () => {
    const r = rig();
    r.turns.run('speak', async () => { throw new Error('broken'); }); r.quick('speak', 'next');
    await settle();
    assert.deepEqual(r.done, ['failed:broken', 'next']);
  });

  it('names the side of every message that belongs to one', () => {
    const of = (m: object): Turn => turnOf(m as never);
    assert.equal(of({ type: 'lane_commit', cut: { lane: 'listen' } }), 'listen');
    assert.equal(of({ type: 'receipt', receipt: { lane: 'speak' } }), 'speak');
    assert.equal(of({ type: 'capture_fault', scope: 'source_remote' }), 'listen');
    assert.equal(of({ type: 'capture_fault', scope: 'capture' }), 'after_hello');
    assert.equal(of({ type: 'cancel_status_reply' }), 'now');
  });
});
