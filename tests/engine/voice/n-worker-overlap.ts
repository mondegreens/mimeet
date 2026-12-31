// Two people talking over each other with both translations on, in real time, through the real worker process. Failures a person
// meets: the translation of a long speaker starts only when they stop, or falls further and further behind; an interruption is
// translated only after the other side's queue; the voice talks on over the one who interrupts, stops at a mere "yes", or does not go on;
// words are lost, repeated or cut when both speak at once.
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { AnthropicMock } from './mock-vendors/anthropic.ts';
import { DialogueServer } from './mock-vendors/dialogue.ts';
import { ScribeMock } from './mock-vendors/scribe.ts';
import { FakeCapture, parseParentKey } from './fixtures/fake-capture.ts';
import { Hearer, Player, Speaker, speak, wordsOf, type Played } from './fixtures/live-talk.ts';
import { makeSourceRef } from './fixtures/pcm.ts';
import { RingWriter } from './fixtures/ring-writer.ts';
import { waitFor } from './fixtures/wait.ts';
import { CALL, CAPTURE, CLOSED, WorkerPeer, spawnWorker, workerHome } from './fixtures/worker-process.ts';

const KEYS = { anthropic: 'test-anthropic-key', elevenlabs: 'test-elevenlabs-key' };
/** The voice needs about a fifth more time than the person. */
const VOICE_FRAMES_PER_CHAR = 3200, TRANSLATION_MS = 500, VOICE_MS = 350;
/** What the listener is promised. */
const SHORT_REPLY_MS = 2000, FIRST_WORDS_MS = 10_000, AFTER_THE_LAST_WORD_MS = 9000, GIVES_WAY_MS = 2500, GOES_ON_MS = 2500;

const LONG = { at_ms: 1000, words: 60, clause: 7, breath_ms: 450 };
// `mine` speaks for about half a minute without a full stop; the other side comes in twice on top of it, and at the end both answer at once
const mine = new Speaker({ rate: 48000, language: 'de', firstWord: 0 }, [LONG, { at_ms: 38_000, words: 4 }]);
const theirs = new Speaker({ rate: 24000, language: 'en', firstWord: 300 }, [{ at_ms: 9000, words: 5 }, { at_ms: 19_000, words: 1 }, { at_ms: 38_300, words: 5 }]);

type Heard = Played & { words: string[] };
const cleanup: (() => unknown)[] = [];
after(async () => { for (const step of cleanup.reverse()) await step(); });

describe('two people talk over each other with both translations on', () => {
  const heard: Record<'speak' | 'listen', Heard[]> = { speak: [], listen: [] };
  let started = 0, fake: FakeCapture, capture: WorkerPeer, held: Player['held'] = [];
  before(async () => {
    const scribe = new ScribeMock({ apiKey: KEYS.elevenlabs });
    const anthropic = new AnthropicMock({ apiKey: KEYS.anthropic, chunkChars: 12, chunkMs: 30,
      script: async (call) => { await new Promise((r) => setTimeout(r, TRANSLATION_MS)); return { kind: 'translated', target_text: call.source ?? '' }; } });
    const dialogue = new DialogueServer({ apiKey: KEYS.elevenlabs, framesPerChar: VOICE_FRAMES_PER_CHAR, fragmentSizes: [9600], delayMs: () => VOICE_MS });
    await Promise.all([scribe.listen(), anthropic.listen(), dialogue.listen()]);
    cleanup.push(() => scribe.close(), () => anthropic.close(), () => dialogue.close());
    // without the notice to the other side: the times below are of what the two people say
    const home = workerHome({
      voice_out: { notice: false, transport: 'api', urls: { dialogue: dialogue.endpoint, dialogue_http: CLOSED.http, anthropic: anthropic.endpoint } },
      speech: { urls: { elevenlabs: scribe.endpoint, soniox: CLOSED.ws, deepgram: CLOSED.ws }, mic_primary: 'elevenlabs', remote_primary: 'elevenlabs' },
    });
    cleanup.push(() => home.remove());
    const ringOf = (kind: 'mic' | 'remote', rate: number) => new RingWriter({ file: path.join(home.mc, 'run', 'voice-master', `${kind}.ring`), kind, sampleRate: rate, capacityFrames: rate * 60 });
    const rings = { mic: ringOf('mic', mine.rate), remote: ringOf('remote', theirs.rate) };
    cleanup.push(() => rings.mic.close(), () => rings.remote.close());
    const worker = spawnWorker(home);
    cleanup.push(() => { if (worker.child.exitCode === null && worker.child.signalCode === null) worker.child.kill('SIGKILL'); });
    const main = await WorkerPeer.connect(home.sock);
    cleanup.push(() => main.close());
    main.onMessage = (m) => { if (m.type === 'keys_request') main.send({ type: 'keys_reply', request_id: m.request_id, keys: KEYS }); };
    main.send({ type: 'main_hello', request_id: 'main-1', consumer: 'main', after_cursor: 0 });

    capture = await WorkerPeer.connect(home.sock);
    cleanup.push(() => capture.close());
    fake = new FakeCapture();
    fake.attach({ receipt: (m) => capture.send(m), progress: (m) => capture.send(m), cancelStatusReply: (m) => capture.send(m), pinResult: (m) => capture.send(m) },
      { callId: CALL, captureInstance: CAPTURE });
    const player = new Player((key, frames) => { void fake.deliverTerminal(key, { rendered: frames }); }, (key, frames) => { void fake.deliverProgress(key, { rendered: frames }); });
    held = player.held;
    cleanup.push(() => player.stop());
    capture.onMessage = (m) => { fake.send(m); player.message(m); };
    const own = { mode: 'own', target: null, target_generation: 0, cut: null, voice_plan_id: null };
    const views = { mic: makeSourceRef({ kind: 'mic', rate: mine.rate, callId: CALL, captureInstance: CAPTURE }), remote: makeSourceRef({ kind: 'remote', rate: theirs.rate, callId: CALL, captureInstance: CAPTURE }) };
    const sources = Object.fromEntries((['mic', 'remote'] as const).map((kind) => [kind, { source_generation: views[kind].source_generation, capture_epoch: rings[kind].captureEpoch,
      processing_generation: rings[kind].processingGenerationNow, view: views[kind], start_sample: 0, start_host_ns: views[kind].anchor.host_ns }]));
    capture.send({ type: 'capture_hello', request_id: 'hello-1', sources, views: [views.mic, views.remote], lanes: { speak: own, listen: own },
      inventory: { complete: true, parents: [] }, receipts: [], command_intervals: [], privacy_stopped: false, call_ended: false });
    const hello = await capture.waitForReply('hello-1');
    assert.equal(hello.ok, true, JSON.stringify(hello));
    capture.startHeartbeat();
    for (const [lane, kind, target] of [['speak', 'mic', 'en'], ['listen', 'remote', 'de']] as const) {
      capture.send({ type: 'device_route', request_id: `route-${lane}`, lane, output_epoch: 1, state: 'ready', uid: `uid-${lane}`,
        format: { sample_rate: 48000, channels: 1, encoding: 's16le' }, latency_frames: 480 });
      capture.send({ type: 'lane_prepare', request_id: `prepare-${lane}`, control_id: `control-${lane}`, lane, target, target_generation: 1, voice_plan: null });
      const prepared = (await capture.waitForReply(`prepare-${lane}`)).value as { pending?: true } | undefined;
      if (prepared?.pending) await waitFor(() => capture.ofType('lane_ready').some((m) => m.lane === lane), 8000, `the prepared ${lane} lane`);
      capture.send({ type: 'lane_commit', request_id: `commit-${lane}`, control_id: `control-${lane}`, cut: { lane, target_generation: 1, source_kind: kind,
        capture_epoch: rings[kind].captureEpoch, processing_generation: rings[kind].processingGenerationNow, cut_sample: 0, host_ns: String(process.hrtime.bigint()),
        requested_target: target, control_id: `control-${lane}` } });
      assert.equal((await capture.waitForReply(`commit-${lane}`)).ok, true);
    }
    const hearer = new Hearer(scribe, [mine, theirs]);
    cleanup.push(() => hearer.stop());
    const talk = speak([{ speaker: mine, ring: rings.mic }, { speaker: theirs, ring: rings.remote }]);
    cleanup.push(() => talk.stop());
    started = talk.started_ms;
    const total = mine.words.length + theirs.words.length;
    const collect = () => {
      const texts = new Map(dialogue.mock.allContexts().map((c) => [c.id.split(':')[0]!, c.texts.join('')]));
      for (const lane of ['speak', 'listen'] as const) heard[lane] = player.played.filter((p) => p.lane === lane).map((p) => ({ ...p, words: wordsOf(texts.get(parseParentKey(p.key).parentId) ?? '') }));
      return heard.speak.concat(heard.listen).reduce((n, p) => n + p.words.length, 0);
    };
    const end = Math.max(mine.words.at(-1)!.to_ms, theirs.words.at(-1)!.to_ms);
    await waitFor(() => collect() >= total && Date.now() - started > end + 2000, 100_000, 'every word heard').catch(() => undefined);
    if (process.env.R9_SHOW) for (const lane of ['speak', 'listen'] as const) for (const p of heard[lane]) {
      console.log(`# ${lane} ${((p.from_ms - started) / 1000).toFixed(1)}-${((p.to_ms - started) / 1000).toFixed(1)} s x${p.speed} ${p.words[0]}..${p.words.at(-1)} (${p.words.length})`);
    }
  }, { timeout: 130_000 });

  const at = (ms: number) => ms - started;
  /** when the first and the last word of a turn were heard in translation */
  const turn = (lane: 'speak' | 'listen', words: string[]) => {
    const parts = heard[lane].filter((p) => p.words.some((w) => words.includes(w)));
    assert.ok(parts.length, `nothing of "${words[0]}…" was heard`);
    return { from: at(parts[0]!.from_ms), to: at(parts.at(-1)!.to_ms), parts };
  };

  it('says every word of both once and in order', () => {
    for (const [lane, speaker] of [['speak', mine], ['listen', theirs]] as const) assert.deepEqual(heard[lane].flatMap((p) => p.words), speaker.words.map((w) => wordsOf(w.text)[0]), lane);
    assert.deepEqual(fake.of('cancel_lane'), [], 'a voice was cut');
  });
  it('starts the translation of a long speaker while they still speak, and ends soon after them', () => {
    const said = mine.turns[0]!, voice = turn('speak', said.words);
    assert.ok(voice.from - said.from_ms <= FIRST_WORDS_MS, `the first words came ${voice.from - said.from_ms} ms after they were begun`);
    assert.ok(voice.to - said.to_ms <= AFTER_THE_LAST_WORD_MS, `the voice went on for ${voice.to - said.to_ms} ms after the speaker stopped`);
  });
  it('translates an interruption at once', () => {
    for (const said of theirs.turns.slice(0, 2)) {
      const voice = turn('listen', said.words);
      assert.ok(voice.from - said.to_ms <= SHORT_REPLY_MS, `"${said.words[0]}…" came ${voice.from - said.to_ms} ms after it was said`);
    }
  });
  it('gives way to the one who interrupts and then goes on, and never to a single word or on the side of the listener', () => {
    const [interruption, oneWord] = theirs.turns, first = held[0];
    assert.ok(first, 'the voice talked on over the interruption');
    assert.ok(at(first.from_ms) > interruption!.from_ms && at(first.from_ms) - interruption!.from_ms <= GIVES_WAY_MS, `it gave way ${at(first.from_ms) - interruption!.from_ms} ms after the interruption began`);
    assert.ok(at(first.to_ms) - interruption!.to_ms <= GOES_ON_MS, `it went on ${at(first.to_ms) - interruption!.to_ms} ms after the interruption ended`);
    assert.ok(held.every((h) => h.lane === 'speak'), 'the listener waited for a translation');
    assert.ok(!held.some((h) => at(h.from_ms) > oneWord!.from_ms && at(h.from_ms) < oneWord!.to_ms + 3000), 'it stopped for a single word');
  });
  it('translates both when they answer at the same moment', () => {
    for (const [lane, said] of [['speak', mine.turns[1]!], ['listen', theirs.turns[2]!]] as const) {
      const voice = turn(lane, said.words);
      assert.ok(voice.from - said.to_ms <= SHORT_REPLY_MS, `${lane} came ${voice.from - said.to_ms} ms after it was said`);
    }
  });
});
