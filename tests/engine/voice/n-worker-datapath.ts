// One phrase along the whole voice path with every hop a real process or socket: capture's ring file, the worker process,
// the recognizer, the translator and the synthesis service over local sockets, capture reading the published audio from the spool
// and acknowledging what it played, the engine receiving the timing. Failure a person would meet: each part passes on its own, yet
// the phrase never arrives, arrives altered, or is never recorded as said, because two processes disagree about a message or a file.
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { AnthropicMock } from './mock-vendors/anthropic.ts';
import { DialogueServer } from './mock-vendors/dialogue.ts';
import { ScribeMock } from './mock-vendors/scribe.ts';
import { matchesPattern } from './fixtures/audio.ts';
import { FakeCapture } from './fixtures/fake-capture.ts';
import { makeSourceRef } from './fixtures/pcm.ts';
import { RingWriter } from './fixtures/ring-writer.ts';
import { waitFor, waitForValue } from './fixtures/wait.ts';
import { CALL, CAPTURE, CLOSED, WorkerPeer, spawnWorker, workerHome, type Spawned, type WorkerHome } from './fixtures/worker-process.ts';

const RATE = 48000;
const KEYS = { anthropic: 'test-anthropic-key', elevenlabs: 'test-elevenlabs-key' };
const SOURCE_TEXT = 'we agree on the date';
const TARGET_TEXT = 'wir einigen uns auf das Datum';
const cleanup: (() => unknown)[] = [];
after(async () => { for (const step of cleanup.reverse()) await step(); });

type Path = { home: WorkerHome; worker: Spawned; capture: WorkerPeer; main: WorkerPeer; fake: FakeCapture; ring: RingWriter;
  scribe: ScribeMock; anthropic: AnthropicMock; dialogue: DialogueServer };

/** Mock services on local ports, a worker process pointed at them, capture's ring, and peers playing capture and the engine. */
async function startPath(): Promise<Path> {
  const scribe = new ScribeMock({ apiKey: KEYS.elevenlabs });
  const anthropic = new AnthropicMock({ apiKey: KEYS.anthropic, translations: { [SOURCE_TEXT]: TARGET_TEXT } });
  const dialogue = new DialogueServer({ apiKey: KEYS.elevenlabs });
  await Promise.all([scribe.listen(), anthropic.listen(), dialogue.listen()]);
  cleanup.push(() => scribe.close(), () => anthropic.close(), () => dialogue.close());
  const home = workerHome({
    voice_out: { transport: 'api', urls: { dialogue: dialogue.endpoint, dialogue_http: CLOSED.http, anthropic: anthropic.endpoint } },
    speech: { urls: { elevenlabs: scribe.endpoint, soniox: CLOSED.ws, deepgram: CLOSED.ws }, mic_primary: 'elevenlabs' },
  });
  cleanup.push(() => home.remove());
  const ring = new RingWriter({ file: path.join(home.mc, 'run', 'voice-master', 'mic.ring'), kind: 'mic', sampleRate: RATE, capacityFrames: RATE * 30 });
  cleanup.push(() => ring.close());
  const worker = spawnWorker(home);
  cleanup.push(() => { if (worker.child.exitCode === null && worker.child.signalCode === null) worker.child.kill('SIGKILL'); });

  const main = await WorkerPeer.connect(home.sock);
  cleanup.push(() => main.close());
  main.onMessage = (m) => { if (m.type === 'keys_request') main.send({ type: 'keys_reply', request_id: m.request_id, keys: KEYS }); };
  main.send({ type: 'main_hello', request_id: 'main-1', consumer: 'main', after_cursor: 0 });

  const capture = await WorkerPeer.connect(home.sock);
  cleanup.push(() => capture.close());
  const fake = new FakeCapture();
  fake.autoRender = true;
  fake.attach({ receipt: (m) => capture.send(m), progress: (m) => capture.send(m), cancelStatusReply: (m) => capture.send(m), pinResult: (m) => capture.send(m) },
    { callId: CALL, captureInstance: CAPTURE });
  capture.onMessage = (m) => { fake.send(m); };
  const view = makeSourceRef({ kind: 'mic', rate: RATE, callId: CALL, captureInstance: CAPTURE });
  const own = { mode: 'own', target: null, target_generation: 0, cut: null, voice_plan_id: null };
  capture.send({
    type: 'capture_hello', request_id: 'hello-1',
    sources: { mic: { source_generation: view.source_generation, capture_epoch: ring.captureEpoch, processing_generation: ring.processingGenerationNow, view, start_sample: 0, start_host_ns: view.anchor.host_ns } },
    views: [view], lanes: { speak: own, listen: own }, inventory: { complete: true, parents: [] }, receipts: [], command_intervals: [],
    privacy_stopped: false, call_ended: false,
  });
  const hello = await capture.waitForReply('hello-1');
  assert.equal(hello.ok, true, `capture hello refused: ${JSON.stringify(hello)}`);
  capture.startHeartbeat();
  return { home, worker, capture, main, fake, ring, scribe, anthropic, dialogue };
}

/** Speak set to translate into German from the start of the microphone source, the way the window's control reaches capture. */
async function translateSpeak(p: Path): Promise<void> {
  p.capture.send({ type: 'device_route', request_id: 'route-1', lane: 'speak', output_epoch: 1, state: 'ready', uid: 'uid-speak',
    format: { sample_rate: RATE, channels: 1, encoding: 's16le' }, latency_frames: 480 });
  p.capture.send({ type: 'lane_prepare', request_id: 'prepare-1', control_id: 'control-1', lane: 'speak', target: 'de', target_generation: 1, voice_plan: null });
  await waitFor(() => p.capture.ofType('lane_ready').length + p.capture.ofType('lane_prepare_failed').length >= 1, 8000, 'the prepared lane');
  assert.equal(p.capture.ofType('lane_prepare_failed').length, 0, JSON.stringify(p.capture.ofType('lane_prepare_failed')));
  p.capture.send({ type: 'lane_commit', request_id: 'commit-1', control_id: 'control-1', cut: { lane: 'speak', target_generation: 1, source_kind: 'mic',
    capture_epoch: p.ring.captureEpoch, processing_generation: p.ring.processingGenerationNow, cut_sample: 0, host_ns: String(process.hrtime.bigint()),
    requested_target: 'de', control_id: 'control-1' } });
  assert.equal((await p.capture.waitForReply('commit-1')).ok, true);
}

describe('a phrase crosses every process boundary of the voice path', () => {
  // catches: any hop drops or alters the phrase: the ring read, the recognizer final, the translation request, the synthesis
  // request, the block descriptor or its bytes, the terminal receipt, or the timing sent to the engine
  it('turns microphone audio in the ring into German speech capture plays intact, and the engine learns it was said', async () => {
    const p = await startPath();
    await translateSpeak(p);
    // the notice to the other side needs nothing from the person: it is said, and played whole, before they speak
    const notice = await waitForValue(() => p.main.ofType('voice_event').map((m) => m.event as Record<string, unknown>).find((e) => e.type === 'notice'), 10_000, 'the notice at the engine');
    await waitFor(() => p.capture.ofType('parent_end').length === 1, 10_000, 'the end of the notice');
    assert.equal(p.dialogue.mock.textsSent().join('').trim(), `${notice.text} (translated)`);
    p.ring.appendRamp(RATE);
    const session = await waitForValue(() => p.scribe.sessions[0], 10_000, 'the recognizer session for the microphone');
    p.ring.appendRamp(RATE / 2);
    await waitFor(() => session.chunks.length > 0, 10_000, 'audio from the ring at the recognizer');
    const committed = session.commit(SOURCE_TEXT);
    // the service's word timing follows the commit; a final after a cut waits for it to be placed against the cut
    session.timestamps(committed, SOURCE_TEXT, SOURCE_TEXT.split(' ').map((text, i) => ({ text, start: 0.1 + i * 0.2, end: 0.25 + i * 0.2 })));

    await waitFor(() => p.anthropic.translationCalls().some((call) => call.source === SOURCE_TEXT), 10_000, 'the translation request');
    await waitFor(() => p.dialogue.mock.textsSent().join('').includes(TARGET_TEXT), 10_000, 'the translated text at the synthesis service');
    const timing = await waitForValue(() => p.main.ofType('voice_event').map((m) => m.event as Record<string, unknown>).find((e) => e.type === 'unit_timing' && e.admission_id !== notice.admission_id),
      10_000, 'the said phrase\'s timing at the engine');
    for (const step of ['admitted_ns', 'translated_ns', 'first_pcm_ns', 'first_render_ns', 'last_render_ns']) assert.equal(typeof timing[step], 'string', `${step} missing`);

    const ends = p.capture.ofType('parent_end');
    assert.equal(ends.length, 2);
    assert.deepEqual(ends.map((e) => e.generation), ['complete', 'complete']);
    const parentId = (JSON.parse(String(ends[1]!.parent_key)) as unknown[])[2] as string;
    const frames = Number(ends[1]!.final_frame_count);
    assert.ok(frames > 0, 'no audio was synthesized');
    assert.equal(p.fake.framesWritten(parentId), frames, 'capture was not handed every frame the worker generated');
    assert.equal(matchesPattern(p.fake.pcmOf(parentId), 0, 2), true, 'the audio capture read differs from what the service sent');
    assert.deepEqual(p.fake.readErrors, []);
    // this hello names only the microphone, so Listen reports its source unacknowledged; Speak carried the phrase
    const speakFaults = p.capture.ofType('lane_fault').filter((m) => m.lane === 'speak');
    assert.equal(speakFaults.length, 0, JSON.stringify(speakFaults));
  });
});
