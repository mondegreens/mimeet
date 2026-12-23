// Recovery of the worker's output after capture died or the worker restarted (mock vendors, fake capture). Failures a person
// would hear: a phrase spoken twice because a restarted worker synthesized it again, new speech that never comes because old
// parents still hold the lane, a possibly heard phrase relabelled as heard or as never said.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { dispositions, keysOf, laneDesired, parentKeysOf, withWorker, startTranslating, type WorkerRig } from './fixtures/worker-rig.ts';
import { UNKNOWN_STATUS, ZERO_OUTPUT, type CancelResultBody } from './fixtures/fake-capture.ts';
import { waitFor } from './fixtures/wait.ts';
import { commitsKeyWithPrefix } from './fixtures/journal-faultable.ts';

const PHRASES: Record<string, string> = { один: 'one', два: 'two', три: 'three', четыре: 'four', пять: 'five', шесть: 'six', семь: 'seven', восемь: 'eight' };
const spoken = (rig: WorkerRig): string => rig.dialogue.textsSent().join('');
const occurrences = (haystack: string, needle: string): number => haystack.split(needle).length - 1;
const PARTIAL: CancelResultBody = { fenced_at_frame: 2400, irrevocable_frames: 2400, effect_state_revoked: true, status: 'partial' };

/** The parent's durable spool snapshot: once it records the final frame count, a restarted worker knows the generation completed. */
async function generationDurable(rig: WorkerRig, key: string): Promise<void> {
  await waitFor(() => {
    const snap = rig.journal.snapshotOf(`parent:${key}`)?.payload as { final_frame_count?: number | null } | undefined;
    return typeof snap?.final_frame_count === 'number';
  }, 8000, 'the parent snapshot with its final frame count');
}

describe('parents capture no longer holds never hold the lane', () => {
  // catches: quarantined parents count against the synthesis slots, so the lane waits for ever after a rebuild
  it('quarantines eight absent parents as uncertain and lets new speech flow', () => withWorker({ translations: { ...PHRASES, новое: 'fresh words' }, autoRender: false }, async (rig) => {
    await startTranslating(rig);
    for (const source of Object.keys(PHRASES)) await rig.say('speak', source);
    await rig.waitForParents(8, 15_000);
    const before = rig.dialogue.textsSent().length;
    await rig.restart({ inventory: [] });
    await waitFor(() => dispositions(rig, 'uncertain').length === 8, 8000, 'eight uncertain dispositions');
    assert.equal(rig.dialogue.textsSent().length, before, 'an absent parent was synthesized again');
    await rig.activate('speak', 'en', 2);
    await rig.say('speak', 'новое');
    await rig.waitForText('fresh words');
    assert.equal(occurrences(spoken(rig), 'one'), 1);
  }));
});

describe('a terminal receipt whose disposition could not be journaled', () => {
  // catches: the resent receipt is taken as a repeat and acknowledged, so the phrase never gets its disposition
  it('settles the phrase when capture sends the unacknowledged receipt again', () => withWorker({ translations: { да: 'yes' }, autoRender: false }, async (rig) => {
    await startTranslating(rig);
    await rig.say('speak', 'да');
    await rig.waitForParents(1);
    const key = parentKeysOf(rig)[0]!;
    const frames = Number(rig.capture.parentEnds()[0]!.final_frame_count);
    const receipt = rig.capture.terminalReceipt(key, { rendered: frames, written: frames });
    rig.journal.failWhen(commitsKeyWithPrefix('disposition:speak:'), 'journal_timeout', 1);
    await rig.worker.receipt({ type: 'receipt', request_id: 'receipt-a', receipt }).catch(() => undefined);
    assert.equal(dispositions(rig).length, 0);
    const acked = () => rig.capture.of('receipt_ack').filter((m) => m.receipt_id === receipt.receipt_id).length;
    assert.equal(acked(), 0, 'a receipt was acknowledged before its disposition was journaled');
    await rig.worker.receipt({ type: 'receipt', request_id: 'receipt-b', receipt });
    assert.equal(dispositions(rig, 'said').length, 1);
    assert.equal(acked(), 1);
  }));
});

describe('a phrase translated again after a restart', () => {
  // catches: the new translation reuses the old usage ids, the journal refuses the different counts and the phrase is faulted
  it('meters the second translation as its own request and speaks the phrase', () => withWorker({
    translations: { да: 'yes' }, anthropic: { usageOf: (call) => ({ input_tokens: 100 + call.index, output_tokens: 10 }) },
  }, async (rig) => {
    await startTranslating(rig);
    const refuseRange = rig.journal.failWhen(commitsKeyWithPrefix('range:speak:'), 'journal_timeout');
    await rig.say('speak', 'да');
    await waitFor(() => rig.anthropic.translationCalls().length === 1, 8000, 'the first translation');
    await new Promise((resolve) => setTimeout(resolve, 100));
    rig.journal.stopFailing(refuseRange);
    await rig.restart({ inventory: [], lanes: { speak: laneDesired('translate', 'en', 1, 'plan-speak-1'), listen: laneDesired() } });
    await waitFor(() => dispositions(rig).length === 1, 8000, 'the phrase settled after the restart');
    assert.equal(dispositions(rig)[0]!.state, 'said');
    assert.equal(rig.anthropic.translationCalls().length, 2);
    const ids = rig.journal.recordsOfKind('usage').map((r) => (r.payload as { usage_id: string; kind: string; provider: string }))
      .filter((u) => u.provider === 'anthropic' && u.kind === 'translation').map((u) => u.usage_id);
    assert.equal(new Set(ids.map((id) => id.split(':').slice(0, -1).join(':'))).size, 2, `usage of two requests expected: ${ids.join(', ')}`);
  }));
});

describe('capture death never leads to resynthesis', () => {
  // catches: after capture comes back the last durable index is taken as emitted and the rest is synthesized again
  it('stops output when authority is lost and quarantines the parent the new capture does not hold', () => withWorker({ translations: { да: 'yes' }, autoRender: false }, async (rig) => {
    await startTranslating(rig);
    await rig.say('speak', 'да');
    await rig.waitForParents(1);
    rig.worker.authorityLost();
    rig.capture.kill();
    rig.capture.revive();
    await rig.restart({ captureInstance: 'capture-instance-2', inventory: [] });
    await waitFor(() => dispositions(rig, 'uncertain').length === 1, 8000, 'the uncertain disposition');
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(occurrences(spoken(rig), 'yes'), 1, 'the possibly heard phrase was synthesized again');
    assert.equal(dispositions(rig, 'said').length, 0, 'a phrase nobody confirmed was relabelled as said');
  }));
});

describe('a worker restarted while capture lives reconciles with what capture still plays', () => {
  // catches: a parent capture still renders is synthesized again by the new worker
  it('keeps a complete parent capture still holds and settles it from capture\'s terminal receipt', () => withWorker({ translations: { да: 'yes' }, autoRender: false }, async (rig) => {
    await startTranslating(rig);
    await rig.say('speak', 'да');
    await rig.waitForParents(1);
    const key = parentKeysOf(rig)[0]!;
    await generationDurable(rig, key);
    const frames = Number(rig.capture.parentEnds()[0]!.final_frame_count);
    const half = Math.floor(frames / 2);
    await rig.restart({ inventory: [{ parent_key: key, counters: { written_through: frames, durable_through: 0, queued_through: frames, device_accepted_through: half, rendered_through: half }, pages: [], state: 'rendering' }] });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(occurrences(spoken(rig), 'yes'), 1, 'a parent capture still plays was synthesized again');
    await rig.capture.deliverTerminal(key, { rendered: frames });
    await waitFor(() => dispositions(rig, 'said').length === 1, 5000, 'the said disposition after the terminal receipt');
  }));

  // catches: a phrase appended to an open parent is not journaled with it, so the new worker synthesizes it again
  it('settles a phrase appended to a parent with that parent and never synthesizes it again', () => withWorker({ translations: { да: 'yes', нет: 'no' }, autoRender: false }, async (rig) => {
    await startTranslating(rig);
    await rig.say('speak', 'да', { cause: 'safeguard' });
    await rig.waitForText('yes');
    await rig.say('speak', 'нет');
    await rig.waitForParents(1);
    assert.equal(keysOf(rig, 'lease:').length, 1, 'the second phrase opened its own parent, so nothing was appended');
    const key = parentKeysOf(rig)[0]!;
    await generationDurable(rig, key);
    const frames = Number(rig.capture.parentEnds()[0]!.final_frame_count);
    await rig.restart({ inventory: [{ parent_key: key, counters: { written_through: frames, durable_through: 0, queued_through: frames, device_accepted_through: 0, rendered_through: 0 }, pages: [], state: 'queued' }] });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(occurrences(spoken(rig), 'no'), 1, 'the appended phrase was synthesized again');
    await rig.capture.deliverTerminal(key, { rendered: frames });
    await waitFor(() => dispositions(rig, 'said').length === 2, 5000, 'both phrases said from the one terminal receipt');
  }));

  // catches: a cut-short parent whose audio already reached the device is offered to capture as safe to retry, so it can be heard twice
  it('never offers a cut-short parent the device already took audio from as safe to retry', () => withWorker({ translations: { да: 'yes' }, autoRender: false, cancelPolicy: () => PARTIAL }, async (rig) => {
    await startTranslating(rig);
    await rig.say('speak', 'да');
    await waitFor(() => keysOf(rig, 'lease:').length === 1, 8000, 'the parent lease');
    await rig.waitForText('yes');
    const key = parentKeysOf(rig)[0]!;
    const hello = await rig.restart({ inventory: [{ parent_key: key, counters: { written_through: 960, durable_through: 0, queued_through: 960, device_accepted_through: 480, rendered_through: 0 }, pages: [], state: 'queued' }],
      dropSnapshots: [`parent:${key}`], lanes: { speak: laneDesired('translate', 'en', 1, 'plan-speak-1'), listen: laneDesired() } }) as { restored?: { speak?: { retry_eligible?: string[] } } };
    assert.deepEqual(hello.restored?.speak?.retry_eligible, []);
    await waitFor(() => dispositions(rig).some((d) => d.state === 'partial' || d.state === 'uncertain'), 8000, 'the exposed disposition');
    assert.equal(keysOf(rig, 'lease:').length, 1, 'a parent the device took audio from was retried');
  }));

  // failure: the old worker went away before capture read the end of the phrase; the parent never ends and the side stays silent
  it('tells capture again where a complete parent ends', () => withWorker({ translations: { да: 'yes' }, autoRender: false }, async (rig) => {
    await startTranslating(rig);
    await rig.say('speak', 'да');
    await rig.waitForParents(1);
    const key = parentKeysOf(rig)[0]!;
    await generationDurable(rig, key);
    const frames = Number(rig.capture.parentEnds()[0]!.final_frame_count), told = rig.capture.parentEnds().length;
    await rig.restart({ inventory: [{ parent_key: key, counters: { written_through: frames, durable_through: 0, queued_through: frames, device_accepted_through: 0, rendered_through: 0 }, pages: [], state: 'queued' }] });
    await waitFor(() => rig.capture.parentEnds().length === told + 1, 5000, 'the end of the parent told again');
    const again = rig.capture.parentEnds().at(-1)!;
    assert.deepEqual([again.parent_key, again.final_frame_count, again.generation], [key, frames, 'complete']);
    assert.equal(occurrences(spoken(rig), 'yes'), 1, 'a parent capture still plays was synthesized again');
  }));

  // failure: the last audio of a finished phrase never reached capture; it waits for frames nobody will send and the side stays silent
  it('says a finished phrase again when capture holds only its beginning and played none of it', () => withWorker({ translations: { да: 'yes' }, autoRender: false, cancelPolicy: () => ZERO_OUTPUT }, async (rig) => {
    await startTranslating(rig);
    await rig.say('speak', 'да');
    await rig.waitForParents(1);
    const key = parentKeysOf(rig)[0]!;
    await generationDurable(rig, key);
    const part = Math.floor(Number(rig.capture.parentEnds()[0]!.final_frame_count) / 2);
    await rig.restart({ inventory: [{ parent_key: key, counters: { written_through: part, durable_through: 0, queued_through: part, device_accepted_through: 0, rendered_through: 0 }, pages: [], state: 'queued' }],
      lanes: { speak: laneDesired('translate', 'en', 1, 'plan-speak-1'), listen: laneDesired() } });
    await waitFor(() => occurrences(spoken(rig), 'yes') === 2, 8000, 'the phrase said again');
  }));

  for (const [label, status, retried] of [['proven zero output', ZERO_OUTPUT, true], ['partial output', PARTIAL, false], ['an unknown status', UNKNOWN_STATUS, false]] as const) {
    // catches: a cut-short parent is retried without capture's proof that nothing of it was output
    it(`retries a parent whose generation was cut short only on ${label}`, () => withWorker({ translations: { да: 'yes' }, autoRender: false, cancelPolicy: () => status }, async (rig) => {
      await startTranslating(rig);
      await rig.say('speak', 'да');
      await waitFor(() => keysOf(rig, 'lease:').length === 1, 8000, 'the parent lease');
      // the generation started: its text reached synthesis before the old worker went away
      await rig.waitForText('yes');
      const key = parentKeysOf(rig)[0]!;
      // the generation never reached its end in the old worker's spool: the new worker finds no final frame count
      await rig.restart({ inventory: [{ parent_key: key, counters: { written_through: 0, durable_through: 0, queued_through: 0, device_accepted_through: 0, rendered_through: 0 }, pages: [], state: 'queued' }],
        dropSnapshots: [`parent:${key}`], lanes: { speak: laneDesired('translate', 'en', 1, 'plan-speak-1'), listen: laneDesired() } });
      if (retried) {
        await waitFor(() => keysOf(rig, 'lease:').length === 2, 8000, 'the retry lease');
        await waitFor(() => occurrences(spoken(rig), 'yes') === 2, 8000, 'the retry spoken');
      } else {
        await waitFor(() => dispositions(rig).some((d) => d.state === 'partial' || d.state === 'uncertain'), 8000, 'the exposed disposition');
        assert.equal(keysOf(rig, 'lease:').length, 1, 'a parent without zero-output proof was retried');
        assert.equal(occurrences(spoken(rig), 'yes'), 1);
      }
    }));
  }
});
