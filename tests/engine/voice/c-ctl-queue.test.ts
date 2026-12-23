import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { field } from './fixtures/wait.ts';
import {
  CALL_1, CALL_2, CALL_BOUND_REQUESTS, CAPTURE_RESTARTED, NO_CALL, NO_CAPTURE, QUEUE_TIMEOUT_MS,
  accepted, carries, cmdOf, idOf, listen, makeQueue, off, own, press, release, replay, resolutionsOf, speak, stop,
} from './fixtures/ctl-shapes.ts';

const readyIds = (queue: ReturnType<typeof makeQueue>): string[] => queue.ready().map(idOf);
const resolvedAs = (resolutions: unknown, id: string, code: string): boolean =>
  resolutionsOf(resolutions).some((item) => String(field(item, 'id')) === id && carries(item, code));

describe('every control carries the identity it was meant for', () => {
  // catches: ids reused or taken from the request, control numbers that skip or repeat, expected call left out
  it('gives each control its own id, the next number and the call and capture it was made for', () => {
    const queue = makeQueue();
    const first = accepted(queue.submit(speak('de'), CALL_1, 1000));
    const second = accepted(queue.submit(listen('uk'), CALL_1, 1001));
    assert.equal(idOf(first), 'id-1');
    assert.equal(idOf(second), 'id-2');
    assert.equal(field(first, 'control_seq'), 1);
    assert.equal(field(second, 'control_seq'), 2);
    for (const control of [first, second]) {
      assert.equal(field(control, 'expected_call_id'), 'call-1');
      assert.equal(field(control, 'expected_capture_instance'), 'cap-1');
    }
    assert.equal(cmdOf(first), 'voice_speak');
    assert.deepEqual(field(first, 'args'), { target: 'de' });
    assert.deepEqual(field(second, 'args'), { target: 'uk' });
  });

  // catches: a repeated request is merged into the earlier control and gets its id
  it('gives two identical presses two different ids', () => {
    const queue = makeQueue();
    const first = accepted(queue.submit(press(), CALL_1, 0));
    const second = accepted(queue.submit(press(), CALL_1, 1));
    assert.notEqual(idOf(first), idOf(second));
    assert.equal(Number(field(second, 'control_seq')) - Number(field(first, 'control_seq')), 1);
  });

  // catches: the privacy stop is left unbound, or refused when no call is known
  it('binds the privacy stop to the current call, and still accepts it when there is none', () => {
    const queue = makeQueue();
    const during = accepted(queue.submit(stop(), CALL_1, 0));
    assert.equal(field(during, 'expected_call_id'), 'call-1');
    assert.equal(field(during, 'expected_capture_instance'), 'cap-1');
    const between = accepted(makeQueue().submit(stop(), NO_CALL, 0));
    assert.equal(field(between, 'expected_call_id'), null);
    assert.equal(field(between, 'expected_capture_instance'), 'cap-1');
  });
});

describe('a control without a known call is refused and never kept for a later call', () => {
  // catches: the control is queued and acts on the next call
  it('refuses every call-bound control as stale when capture is reached but no call is known', () => {
    for (const control of CALL_BOUND_REQUESTS) {
      const queue = makeQueue();
      const result = queue.submit(control, NO_CALL, 0);
      assert.equal(field(result, 'ok'), false, `${cmdOf(control)} must be refused`);
      assert.ok(carries(field(result, 'result'), 'stale_call'), `${cmdOf(control)} must be refused as stale_call`);
      assert.deepEqual(queue.ready(), [], `${cmdOf(control)} must not stay queued`);
    }
  });

  // catches: a control chosen before capture was reached is refused, dropped, or kept unbound and sent to whatever capture says next
  it('binds a control chosen before capture was reached to capture\'s first identity', () => {
    const queue = makeQueue();
    const early = accepted(queue.submit(speak('de'), NO_CAPTURE, 0));
    assert.equal(field(early, 'expected_capture_instance'), null);
    assert.deepEqual(resolutionsOf(queue.identityChanged(CALL_1)), []);
    const [sent] = queue.ready();
    assert.equal(field(sent, 'expected_call_id'), 'call-1');
    assert.equal(field(sent, 'expected_capture_instance'), 'cap-1');
  });

  // catches: capture's first identity has no call, and the early call-bound control waits for the next call instead of being refused
  it('refuses an early call-bound control as stale when capture\'s first identity names no call', () => {
    for (const control of CALL_BOUND_REQUESTS) {
      const queue = makeQueue();
      const early = accepted(queue.submit(control, NO_CAPTURE, 0));
      assert.ok(resolvedAs(queue.identityChanged(NO_CALL), idOf(early), 'stale_call'), `${cmdOf(control)} must be refused as stale_call`);
      assert.deepEqual(queue.ready(), []);
    }
  });

  // catches: an early control waits for ever when capture never answers
  it('expires an early control, priority or not, when capture is never reached', () => {
    const queue = makeQueue();
    accepted(queue.submit(off('speak'), NO_CAPTURE, 0));
    assert.equal(resolutionsOf(queue.expire(QUEUE_TIMEOUT_MS + 1)).length, 1);
    assert.deepEqual(queue.ready(), []);
  });

  // catches: a refused control is remembered and delivered once a call starts
  it('does not deliver a refused control when a call starts afterwards', () => {
    const queue = makeQueue();
    queue.submit(speak('de'), NO_CALL, 0);
    const resolutions = queue.identityChanged(CALL_1);
    assert.deepEqual(resolutionsOf(resolutions), []);
    assert.deepEqual(queue.ready(), []);
  });
});

describe('a newer target change replaces an unsent one and says so', () => {
  // catches: the older target change is dropped without a resolution
  it('resolves the replaced Speak target as superseded and sends only the newer one', () => {
    const queue = makeQueue();
    accepted(queue.submit(speak('de'), CALL_1, 0));
    const second = queue.submit(speak('uk'), CALL_1, 1);
    assert.ok(resolvedAs(second, 'id-1', 'prepare_superseded'), 'the replaced control must be resolved visibly');
    assert.deepEqual(readyIds(queue), ['id-2']);
  });

  // catches: Own and Off do not replace an unsent target change of their lane
  it('lets Own replace an unsent Speak target and Off replace an unsent Listen target', () => {
    const queue = makeQueue();
    accepted(queue.submit(speak('de'), CALL_1, 0));
    accepted(queue.submit(listen('uk'), CALL_1, 1));
    const ownResult = queue.submit(own(), CALL_1, 2);
    const offResult = queue.submit(off('listen'), CALL_1, 3);
    assert.ok(resolvedAs(ownResult, 'id-1', 'prepare_superseded'));
    assert.ok(resolvedAs(offResult, 'id-2', 'prepare_superseded'));
    assert.deepEqual(readyIds(queue).sort(), ['id-3', 'id-4']);
  });

  // catches: one slot for both lanes
  it('keeps unsent target changes of different lanes side by side', () => {
    const queue = makeQueue();
    accepted(queue.submit(speak('de'), CALL_1, 0));
    const second = queue.submit(listen('uk'), CALL_1, 1);
    assert.deepEqual(resolutionsOf(second), []);
    assert.deepEqual(readyIds(queue).sort(), ['id-1', 'id-2']);
  });

  // catches: a target change that was already sent is cancelled by the next one
  it('does not replace a target change that was already sent', () => {
    const queue = makeQueue();
    accepted(queue.submit(speak('de'), CALL_1, 0));
    assert.deepEqual(readyIds(queue), ['id-1']);
    const second = queue.submit(speak('uk'), CALL_1, 1);
    assert.deepEqual(resolutionsOf(second), []);
    assert.deepEqual(readyIds(queue), ['id-2']);
  });

  // catches: key presses are treated as target changes and replace each other
  it('never replaces a key press or a release', () => {
    const queue = makeQueue();
    accepted(queue.submit(press(), CALL_1, 0));
    accepted(queue.submit(release(), CALL_1, 1));
    const third = queue.submit(press(), CALL_1, 2);
    assert.deepEqual(resolutionsOf(third), []);
    assert.deepEqual(readyIds(queue).sort(), ['id-1', 'id-2', 'id-3']);
  });
});

describe('what is sent first, and what is sent again', () => {
  // catches: submission order only, so Off, key controls and the privacy stop wait behind ordinary controls
  it('sends Off, key controls and the privacy stop before ordinary controls, each group in submission order', () => {
    const queue = makeQueue();
    accepted(queue.submit(speak('de'), CALL_1, 0));
    accepted(queue.submit(listen('uk'), CALL_1, 1));
    accepted(queue.submit(stop(), CALL_1, 2));
    accepted(queue.submit(press(), CALL_1, 3));
    accepted(queue.submit(off('listen'), CALL_1, 4));
    assert.deepEqual(readyIds(queue), ['id-3', 'id-4', 'id-5', 'id-1']);
  });

  // catches: a key release jumps ahead of its own press
  it('keeps key presses and releases in the order they were made', () => {
    const queue = makeQueue();
    accepted(queue.submit(press(), CALL_1, 0));
    accepted(queue.submit(release(), CALL_1, 1));
    accepted(queue.submit(press(), CALL_1, 2));
    accepted(queue.submit(release(), CALL_1, 3));
    assert.deepEqual(readyIds(queue), ['id-1', 'id-2', 'id-3', 'id-4']);
  });

  // catches: a control is listed again before the connection is lost
  it('lists a control once and nothing the second time', () => {
    const queue = makeQueue();
    accepted(queue.submit(speak('de'), CALL_1, 0));
    assert.deepEqual(readyIds(queue), ['id-1']);
    assert.deepEqual(readyIds(queue), []);
  });

  // catches: a resend gets a new id or a new number, so capture applies the change twice
  it('sends the same control again with the same id and number after the connection is lost', () => {
    const queue = makeQueue();
    accepted(queue.submit(speak('de'), CALL_1, 0));
    accepted(queue.submit(off('listen'), CALL_1, 1));
    const before = queue.ready().map((control) => JSON.stringify(control));
    queue.connectionLost();
    const after = queue.ready().map((control) => JSON.stringify(control));
    assert.equal(before.length, 2);
    assert.deepEqual(after, before);
  });

  // catches: an acknowledged control comes back after the next reconnect
  it('does not send an acknowledged control again, and hands it back once', () => {
    const queue = makeQueue();
    accepted(queue.submit(speak('de'), CALL_1, 0));
    queue.ready();
    const acknowledged = queue.acknowledge('id-1');
    assert.equal(idOf(acknowledged), 'id-1');
    assert.equal(queue.acknowledge('id-1') == null, true);
    queue.connectionLost();
    assert.deepEqual(readyIds(queue), []);
  });
});

describe('a control of an earlier call is resolved as stale', () => {
  // catches: queued and sent controls survive a call change and act on the new call
  it('resolves unsent, sent and priority controls of the old call when the call changes', () => {
    const queue = makeQueue();
    accepted(queue.submit(speak('de'), CALL_1, 0));
    queue.ready();
    accepted(queue.submit(listen('uk'), CALL_1, 1));
    accepted(queue.submit(stop(), CALL_1, 2));
    const resolutions = queue.identityChanged(CALL_2);
    for (const id of ['id-1', 'id-2', 'id-3']) assert.ok(resolvedAs(resolutions, id, 'stale_call'), `${id} must be resolved as stale_call`);
    assert.equal(resolutionsOf(resolutions).length, 3);
    assert.deepEqual(readyIds(queue), []);
  });

  // catches: only the call id is compared, so a restarted capture keeps old controls
  it('resolves controls of the same call when capture restarted', () => {
    const queue = makeQueue();
    accepted(queue.submit(speak('de'), CALL_1, 0));
    const resolutions = queue.identityChanged(CAPTURE_RESTARTED);
    assert.ok(resolvedAs(resolutions, 'id-1', 'stale_call'));
    assert.deepEqual(readyIds(queue), []);
  });

  // catches: the end of a call leaves its controls waiting
  it('resolves controls when the call ends', () => {
    const queue = makeQueue();
    accepted(queue.submit(own(), CALL_1, 0));
    const resolutions = queue.identityChanged(NO_CALL);
    assert.ok(resolvedAs(resolutions, 'id-1', 'stale_call'));
    assert.deepEqual(readyIds(queue), []);
  });

  // catches: every identity report clears the queue
  it('keeps controls when the identity is the same', () => {
    const queue = makeQueue();
    accepted(queue.submit(speak('de'), CALL_1, 0));
    assert.deepEqual(resolutionsOf(queue.identityChanged({ ...CALL_1 })), []);
    assert.deepEqual(readyIds(queue), ['id-1']);
  });

  // catches: a control made for the new call after a change is also marked stale
  it('binds a control made after the change to the new call', () => {
    const queue = makeQueue();
    accepted(queue.submit(speak('de'), CALL_1, 0));
    queue.identityChanged(CALL_2);
    const next = accepted(queue.submit(speak('uk'), CALL_2, 10));
    assert.equal(field(next, 'expected_call_id'), 'call-2');
    assert.deepEqual(readyIds(queue), [idOf(next)]);
  });
});

describe('controls that wait too long are resolved visibly, except the ones that must not be lost', () => {
  // catches: no expiry, or expiry that is silent
  it('resolves an unsent ordinary control as expired after the timeout, once', () => {
    const queue = makeQueue();
    accepted(queue.submit(speak('de'), CALL_1, 1000));
    assert.deepEqual(resolutionsOf(queue.expire(1000 + QUEUE_TIMEOUT_MS - 1)), []);
    const expired = queue.expire(1000 + QUEUE_TIMEOUT_MS + 1);
    assert.ok(resolvedAs(expired, 'id-1', 'control_expired'));
    assert.equal(resolutionsOf(expired).length, 1);
    assert.deepEqual(resolutionsOf(queue.expire(1000 + 10 * QUEUE_TIMEOUT_MS)), []);
    assert.deepEqual(readyIds(queue), []);
  });

  // catches: only unsent controls expire, so a sent control with no answer waits forever
  it('resolves a sent ordinary control that was never answered as expired', () => {
    const queue = makeQueue();
    accepted(queue.submit(listen('uk'), CALL_1, 0));
    queue.ready();
    assert.ok(resolvedAs(queue.expire(QUEUE_TIMEOUT_MS + 1), 'id-1', 'control_expired'));
    queue.connectionLost();
    assert.deepEqual(readyIds(queue), []);
  });

  // catches: Own, Off, a key press, a key release or the privacy stop expires like any other control
  it('never expires Own, Off, key presses, key releases or the privacy stop while their call stands', () => {
    const queue = makeQueue();
    accepted(queue.submit(own(), CALL_1, 0));
    accepted(queue.submit(off('listen'), CALL_1, 1));
    accepted(queue.submit(release(), CALL_1, 2));
    accepted(queue.submit(stop(), CALL_1, 3));
    accepted(queue.submit(press(), CALL_1, 4));
    accepted(queue.submit(replay('speak', 'unit-3'), CALL_1, 5));
    const expired = queue.expire(100 * QUEUE_TIMEOUT_MS);
    assert.deepEqual(resolutionsOf(expired).map((item) => String(field(item, 'id'))), ['id-6']);
    assert.ok(resolvedAs(expired, 'id-6', 'control_expired'));
    assert.deepEqual(readyIds(queue).sort(), ['id-1', 'id-2', 'id-3', 'id-4', 'id-5']);
  });

  // catches: priority controls are dropped while the connection is down
  it('still has the priority controls after a long disconnect', () => {
    const queue = makeQueue();
    accepted(queue.submit(off('speak'), CALL_1, 0));
    accepted(queue.submit(stop(), CALL_1, 1));
    queue.ready();
    queue.connectionLost();
    assert.deepEqual(resolutionsOf(queue.expire(1000 * QUEUE_TIMEOUT_MS)), []);
    assert.deepEqual(readyIds(queue), ['id-1', 'id-2']);
  });
});

describe('the queue stays inside its bound', () => {
  // catches: no bound, or sent controls not counted
  it('refuses a new control over capacity, counting controls already sent', () => {
    const queue = makeQueue({ capacity: 3 });
    accepted(queue.submit(press(), CALL_1, 0));
    accepted(queue.submit(release(), CALL_1, 1));
    accepted(queue.submit(press(), CALL_1, 2));
    queue.ready();
    const refused = queue.submit(release(), CALL_1, 3);
    assert.equal(field(refused, 'ok'), false);
    assert.ok(carries(field(refused, 'result'), 'queue_full'));
    assert.equal(queue.acknowledge('id-1') == null, false);
    assert.equal(field(queue.submit(release(), CALL_1, 4), 'ok'), true);
  });

  // catches: a refused control is still queued behind the bound
  it('does not queue the control it refused', () => {
    const queue = makeQueue({ capacity: 1 });
    accepted(queue.submit(press(), CALL_1, 0));
    queue.submit(release(), CALL_1, 1);
    assert.deepEqual(readyIds(queue), ['id-1']);
  });

  // catches: the bound is checked before a replacement frees the room it takes
  it('lets a newer target change replace an unsent one at capacity', () => {
    const queue = makeQueue({ capacity: 1 });
    accepted(queue.submit(speak('de'), CALL_1, 0));
    const second = queue.submit(speak('uk'), CALL_1, 1);
    assert.equal(field(second, 'ok'), true);
    assert.ok(resolvedAs(second, 'id-1', 'prepare_superseded'));
    assert.deepEqual(readyIds(queue), ['id-2']);
  });

  // catches: expired controls keep holding room
  it('has room again after controls expire', () => {
    const queue = makeQueue({ capacity: 1 });
    accepted(queue.submit(replay('speak', 'unit-3'), CALL_1, 0));
    queue.expire(QUEUE_TIMEOUT_MS + 1);
    assert.equal(field(queue.submit(replay('speak', 'unit-4'), CALL_1, QUEUE_TIMEOUT_MS + 2), 'ok'), true);
  });

  // catches: a replay request is treated as a target change on its lane
  it('does not let a replay request replace an unsent target change', () => {
    const queue = makeQueue();
    accepted(queue.submit(speak('de'), CALL_1, 0));
    const second = queue.submit(replay('speak', 'unit-7'), CALL_1, 1);
    assert.deepEqual(resolutionsOf(second), []);
    assert.deepEqual(readyIds(queue).sort(), ['id-1', 'id-2']);
  });
});
