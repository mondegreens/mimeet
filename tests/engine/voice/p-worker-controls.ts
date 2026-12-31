// The person's controls as the worker carries them out (mock vendors, fake capture). Failures a person would hear or read:
// Listen Off that also stops Speak or lets late audio through, Recording Off that keeps sending or loses the record of what was not
// said, a target change that drops the old phrase or plays the new one first, a lost headphone that stops both directions, a
// receipt counted twice, a cancelled phrase shown as fully said.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { dispositions, parentKeysOf, startTranslating, withWorker, type LaneName, type WorkerRig } from './fixtures/worker-rig.ts';
import { waitFor } from './fixtures/wait.ts';
import { commitsKeyWithPrefix } from './fixtures/journal-faultable.ts';

const TRANSLATIONS = { да: 'yes', нет: 'no' };
const spoken = (rig: WorkerRig): string => rig.dialogue.textsSent().join('');
const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1;
const laneDispositions = (rig: WorkerRig, lane: string) => dispositions(rig).filter((d) => d.lane === lane);
const quiet = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
describe('Off and Own act on their own direction only', () => {
  // catches: Listen Off stops Speak, or Listen's queued phrase is still spoken after it
  it('cancels Listen\'s waiting phrase as the person\'s choice and keeps Speak speaking', () => withWorker({ translations: TRANSLATIONS }, async (rig) => {
    await startTranslating(rig, { speak: 'en', listen: 'en' });
    const release = rig.anthropic.hold();
    await rig.say('listen', 'нет');
    await rig.worker.laneStop({ control_id: 'stop-1', lane: 'listen', mode: 'off' });
    release();
    const afterStop = count(spoken(rig), 'no');
    await rig.say('speak', 'да');
    await rig.waitForText('yes');
    await waitFor(() => laneDispositions(rig, 'listen').length === 1, 5000, 'the Listen disposition');
    assert.ok(['cancelled_by_person', 'partial'].includes(String(laneDispositions(rig, 'listen')[0]!.state)));
    await quiet(300);
    assert.equal(count(spoken(rig), 'no'), afterStop, 'Listen audio was produced after Off');
    await waitFor(() => laneDispositions(rig, 'speak').some((d) => d.state === 'said'), 5000, 'Speak said');
  }));

  // catches: a lost output device faults both lanes
  it('stops Listen output when its device is lost and keeps Speak speaking', () => withWorker({ translations: TRANSLATIONS }, async (rig) => {
    await startTranslating(rig, { speak: 'en', listen: 'en' });
    await rig.worker.deviceRoute({ type: 'device_route', lane: 'listen', output_epoch: 1, state: 'lost' });
    await rig.say('listen', 'нет');
    await rig.say('speak', 'да');
    await rig.waitForText('yes');
    await quiet(300);
    assert.equal(count(spoken(rig), 'no'), 0, 'Listen spoke on a lost device');
    assert.ok(rig.capture.laneFaults('listen').some((f) => f.reason === 'device_lost'));
    assert.equal(rig.capture.laneFaults('speak').some((f) => f.reason === 'device_lost'), false);
  }));
});

describe('the languages this Mac\'s person is expected to speak', () => {
  const expected = (rig: WorkerRig): string[][] => (['speak', 'listen'] as const).map((lane) => [...rig.worker.expecting(lane, ['en'])]);
  // catches: languages are named while Speak as translates, so a phrase in another one is marked as the target and left untranslated
  it('are named only while Listen as translates and Speak as does not', () => withWorker({ translations: TRANSLATIONS }, async (rig) => {
    assert.deepEqual(expected(rig), [[], []], 'named before anything told them');
    await startTranslating(rig, { speak: null, listen: 'ru' });
    assert.deepEqual(expected(rig), [['en', 'ru'], []]);
    await rig.activate('speak', 'es');
    assert.deepEqual(expected(rig), [[], []], 'named while the person is translated');
    await rig.worker.laneStop({ control_id: 'stop-speak', lane: 'speak', mode: 'own' });
    assert.deepEqual(expected(rig), [['en', 'ru'], []]);
    await rig.worker.laneStop({ control_id: 'stop-listen', lane: 'listen', mode: 'off' });
    assert.deepEqual(expected(rig), [[], []]);
  }));
});

describe('a fault that is over leaves the window', () => {
  const faults = (rig: WorkerRig, lane: LaneName): string[] => rig.worker.lanes[lane].status().faults.map((f: { reason: string }) => f.reason);
  // catches: every new Listen as begins with a red sign, because sound skipped once at the start of the call
  it('leaves what capture tells of its own devices to capture, which knows when it is over', () => withWorker({ translations: TRANSLATIONS }, async (rig) => {
    await startTranslating(rig, { speak: 'en', listen: 'en' });
    rig.worker.captureFault({ scope: 'listen', reason: 'bridge_overflow' });
    rig.worker.captureFault({ scope: 'source_mic', reason: 'vpio_failed' });
    assert.deepEqual([faults(rig, 'listen'), faults(rig, 'speak')], [[], []]);
  }));
  // catches: the red sign stays for the rest of the call after the headphones are back
  it('takes a lost device back when the device returns', () => withWorker({ translations: TRANSLATIONS }, async (rig) => {
    await startTranslating(rig, { speak: 'en', listen: 'en' });
    rig.worker.deviceRoute({ lane: 'listen', output_epoch: 1, state: 'lost' });
    assert.deepEqual(faults(rig, 'listen'), ['device_lost']);
    rig.worker.deviceRoute({ lane: 'listen', output_epoch: 1, state: 'ready' });
    assert.deepEqual(faults(rig, 'listen'), []);
  }));
});

describe('a phrase admitted while the lane turns off', () => {
  // catches: an admission whose journal write was in flight when the lane stopped escapes the stop and is spoken later
  it('cancels a phrase whose admission was being journaled when the person turned the lane to Own', () => withWorker({ translations: TRANSLATIONS }, async (rig) => {
    await startTranslating(rig);
    const release = rig.journal.holdWhen(commitsKeyWithPrefix('admission:speak:'));
    const said = rig.say('speak', 'да');
    await quiet(50);
    await rig.worker.laneStop({ control_id: 'stop-1', lane: 'speak', mode: 'own' });
    release();
    await said;
    await waitFor(() => laneDispositions(rig, 'speak').length === 1, 5000, 'the disposition of the straddling phrase');
    assert.equal(laneDispositions(rig, 'speak')[0]!.state, 'cancelled_by_person');
    await quiet(300);
    assert.equal(rig.anthropic.translationCalls().length, 0, 'the phrase was translated after the lane stopped');
  }));
});

describe('Recording Off stops everything now and keeps the record', () => {
  // catches: the source path starts after a Recording Off that arrived while the worker was still reading its recovery state
  it('starts no recognition when Recording Off arrives while the source is starting', () => withWorker({ translations: TRANSLATIONS }, async (rig) => {
    const release = rig.journal.holdWhen((_lane, command) => command.op === 'read_snapshot' && command.key.startsWith('cursor:'));
    await rig.hello();
    await rig.worker.privacyStop();
    release();
    await quiet(300);
    assert.equal(rig.paths.length, 0, 'a source path started after Recording Off');
  }));

  // catches: Recording Off drains like a call end, or the waiting phrase disappears without a record
  it('stops the source and the output at once and journals what was not said', () => withWorker({ translations: TRANSLATIONS }, async (rig) => {
    await startTranslating(rig);
    await waitFor(() => rig.paths.length === 1, 5000, 'the source path');
    const release = rig.anthropic.hold();
    await rig.say('speak', 'нет');
    await rig.worker.privacyStop();
    release();
    const afterStop = rig.dialogue.textsSent().length;
    assert.equal(rig.paths[0]!.called('privacyStop'), true);
    await waitFor(() => laneDispositions(rig, 'speak').length >= 1, 5000, 'the disposition of the waiting phrase');
    assert.ok(laneDispositions(rig, 'speak').every((d) => d.state !== 'said'));
    await rig.say('speak', 'да');
    await quiet(300);
    assert.equal(rig.dialogue.textsSent().length, afterStop, 'speech was synthesized after Recording Off');
  }));
});

describe('a target change keeps the old phrase and plays the new one after it', () => {
  // catches: the old target's phrase is dropped at the switch, or the new target speaks first
  it('speaks the phrase admitted under the old target, then the new one under the new target', () => withWorker({ translations: TRANSLATIONS }, async (rig) => {
    await rig.hello();
    await rig.activate('speak', 'en', 1);
    await rig.say('speak', 'да');
    await rig.activate('speak', 'de', 2);
    await rig.say('speak', 'нет');
    await waitFor(() => count(spoken(rig), 'yes') === 1 && count(spoken(rig), 'no') === 1, 8000, 'both phrases');
    assert.ok(spoken(rig).indexOf('yes') < spoken(rig).indexOf('no'), 'the new target spoke before the old one');
    const generations = rig.journal.eventsOfKind('output_lease').map((e) => (e.payload as { target_generation: number }).target_generation);
    assert.deepEqual(generations, [1, 2]);
  }));
});

describe('capture\'s terminal evidence settles a phrase once and as it was heard', () => {
  // catches: a repeated receipt is journaled twice, or a repeat is not acknowledged and capture keeps resending it
  it('journals a terminal receipt once and acknowledges every copy', () => withWorker({ translations: TRANSLATIONS, autoRender: false }, async (rig) => {
    await startTranslating(rig);
    await rig.say('speak', 'да');
    await rig.waitForParents(1);
    const key = parentKeysOf(rig)[0]!;
    const frames = Number(rig.capture.parentEnds()[0]!.final_frame_count);
    const receipt = rig.capture.terminalReceipt(key, { rendered: frames });
    await rig.worker.receipt({ type: 'receipt', request_id: 'r-1', receipt });
    await rig.worker.receipt({ type: 'receipt', request_id: 'r-2', receipt });
    assert.equal(rig.journal.eventsOfKind('progress').filter((e) => e.key === `progress:${receipt.receipt_id}`).length, 1);
    assert.equal(rig.capture.of('receipt_ack').filter((a) => a.receipt_id === receipt.receipt_id).length, 2);
    assert.equal(laneDispositions(rig, 'speak').filter((d) => d.state === 'said').length, 1);
  }));

  // catches: a cancel fence counts the discarded tail as rendered, so a cut phrase is shown as said
  it('settles a fenced parent as partial with only the rendered frames', () => withWorker({ translations: TRANSLATIONS, autoRender: false }, async (rig) => {
    await startTranslating(rig);
    await rig.say('speak', 'да');
    await rig.waitForParents(1);
    const key = parentKeysOf(rig)[0]!;
    const frames = Number(rig.capture.parentEnds()[0]!.final_frame_count);
    assert.ok(frames > 480, 'the parent is too short to cut');
    await rig.capture.deliverTerminal(key, { rendered: 480, fence: { kind: 'cancel', complete: true } });
    await waitFor(() => laneDispositions(rig, 'speak').length === 1, 5000, 'the disposition');
    const settled = laneDispositions(rig, 'speak')[0]!;
    assert.equal(settled.state, 'partial');
    assert.deepEqual(settled.frames, { first: 0, end_exclusive: 480 });
  }));
});

describe('the call ends while translated speech is still playing', () => {
  // catches: the worker exits at call end without waiting for capture's receipt, so a heard phrase keeps no disposition
  it('settles a playing phrase from the receipt capture sends during the drain', () => withWorker({ translations: TRANSLATIONS, autoRender: false, tunables: { 'worker.call_end_drain_ms': 2000 } }, async (rig) => {
    await startTranslating(rig);
    await rig.say('speak', 'да');
    await rig.waitForParents(1);
    const key = parentKeysOf(rig)[0]!;
    const frames = Number(rig.capture.parentEnds()[0]!.final_frame_count);
    await rig.capture.deliverProgress(key, { rendered: 480 });
    rig.worker.callEnd({ last_samples: {} });
    await quiet(100);
    assert.deepEqual(rig.finished, [], 'the worker finished before the playing phrase settled');
    await rig.capture.deliverTerminal(key, { rendered: frames, fence: { kind: 'none', complete: true } });
    await waitFor(() => rig.finished.includes('call_end'), 5000, 'the call end to finish');
    assert.equal(laneDispositions(rig, 'speak')[0]!.state, 'said');
  }));

  // catches: a phrase capture never reports on is left without a disposition when the drain bound passes
  it('records a phrase with no receipt by the end of the drain as uncertain over the audio it published', () => withWorker({ translations: TRANSLATIONS, autoRender: false, tunables: { 'worker.call_end_drain_ms': 1000 } }, async (rig) => {
    await startTranslating(rig);
    await rig.say('speak', 'да');
    await rig.waitForParents(1);
    await rig.capture.deliverProgress(parentKeysOf(rig)[0]!, { rendered: 480 });
    rig.worker.callEnd({ last_samples: {} });
    await waitFor(() => rig.finished.includes('call_end'), 5000, 'the call end to finish');
    const [d] = laneDispositions(rig, 'speak');
    assert.equal(d?.state, 'uncertain');
    assert.equal(d?.reason, 'call_end');
  }));
});
