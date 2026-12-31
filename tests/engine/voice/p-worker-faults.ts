// What a side of the translation reports now (mock vendors, fake capture). Failures a person would see: the red sign stays for the
// rest of the call after one lost phrase or one dropped connection that was over in a second; the delay shown is seconds short.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { startTranslating, withWorker, type WorkerRig } from './fixtures/worker-rig.ts';
import { waitFor } from './fixtures/wait.ts';

/** The reasons in the lane's newest status, which is what the window shows. */
const shown = (rig: WorkerRig): string[] => ((rig.capture.of('lane_status').filter((m) => m.lane === 'speak').at(-1)?.faults ?? []) as { reason: string }[]).map((f) => f.reason);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('a fault leaves the window when it is over', () => {
  // catches: the reasons recognition takes back are ignored
  it('drops what recognition takes back and keeps the rest', () => withWorker({}, async (rig) => {
    await startTranslating(rig);
    rig.worker.fault('speak', 'recognizer_down');
    rig.worker.fault('speak', 'config_value_invalid');
    await waitFor(() => shown(rig).includes('recognizer_down'), 3000, 'the fault in the status');
    rig.worker.recovered('speak', ['recognizer_down']);
    await waitFor(() => !shown(rig).includes('recognizer_down'), 3000, 'the fault gone from the status');
    assert.deepEqual(shown(rig), ['config_value_invalid']);
  }));

  // catches: a stretch of sound that was missed is shown for the rest of the call
  it('drops a fault about one stretch of sound after its time, and not before', () => withWorker({ tunables: { 'voice.passing_fault_ms': 700 } }, async (rig) => {
    await startTranslating(rig);
    rig.worker.fault('speak', 'source_gap', { first: 0, end_exclusive: 48000 });
    await waitFor(() => shown(rig).includes('source_gap'), 3000, 'the fault in the status');
    await pause(300);
    rig.worker.fault('speak', 'source_gap', { first: 48000, end_exclusive: 96000 });
    await pause(500);
    assert.ok(shown(rig).includes('source_gap'), 'a second stretch did not get its own time');
    await waitFor(() => !shown(rig).includes('source_gap'), 3000, 'the fault gone from the status');
  }));
});

describe('the delay the window shows', () => {
  // catches: counted from the moment the words were recognized, which is seconds after they were said
  it('is counted from when the words were said', () => withWorker({}, async (rig) => {
    await startTranslating(rig);
    const ref = rig.refs.mic, agoMs = 3000;
    // one second of speech that ended that long ago
    ref.anchor.host_ns = String(process.hrtime.bigint() - BigInt(agoMs + 1000) * 1_000_000n);
    await rig.say('speak', 'We start on Monday.', { language: 'ru', timing: { state: 'known', range: { first: ref.anchor.sample, end_exclusive: ref.anchor.sample + ref.sample_rate } } });
    const timing = () => rig.capture.of('lane_status').filter((m) => m.lane === 'speak').at(-1)?.timing as { first_pcm_ms: number | null } | undefined;
    await waitFor(() => (timing()?.first_pcm_ms ?? null) !== null, 5000, 'the delay in the status');
    const shownMs = timing()!.first_pcm_ms!;
    assert.ok(shownMs >= agoMs && shownMs < agoMs + 3000, `${shownMs} ms shown for words said ${agoMs} ms before they were recognized`);
  }));
});
