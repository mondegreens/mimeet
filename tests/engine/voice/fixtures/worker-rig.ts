import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as workerModule from '../../../../engine/src/voice/worker.ts';
import * as languagesModule from '../../../../engine/src/voice/languages.ts';
import * as keysModule from '../../../../engine/src/keys/provider.ts';
import * as interfacesModule from '../../../../engine/src/voice/interfaces.ts';
import * as clockModule from '../../../../engine/src/voice/source-clock.ts';
import * as outboxModule from '../../../../engine/src/voice/source-outbox.ts';
import { construct, exported } from './bind.ts';
import { RIG_TUNABLES, tunablesWith } from './tunables.ts';
import { makeSourceRef, type SourceRefData } from './pcm.ts';
import { FakeCapture, ZERO_OUTPUT, type CancelPolicy } from './fake-capture.ts';
import { WorkerJournal } from './journal-faultable.ts';
import { makeTempDir, removeDir, waitFor } from './wait.ts';
import { AnthropicMock, SONNET, type AnthropicOptions } from '../mock-vendors/anthropic.ts';
import { DialogueMock, type DialogueMockOptions } from '../mock-vendors/dialogue.ts';
import { DialogueHttpMock, type DialogueHttpOptions } from '../mock-vendors/dialogue-http.ts';

type Message = Record<string, any>;
export type LaneName = 'speak' | 'listen';
export const KIND_OF: Record<LaneName, 'mic' | 'remote'> = { speak: 'mic', listen: 'remote' };
export const CALL_ID = 'call-1';
export const CAPTURE_INSTANCE = 'capture-instance-1';
export const WORKER_INSTANCE = 'worker-1';
export const HTTP_ONLY_TARGETS = ['ny', 'ln'];
export const SAMPLE_RATE = 48000;

export type WorkerRigOptions = {
  config?: Record<string, unknown>;
  tunables?: Record<string, unknown>;
  translations?: Record<string, string>;
  anthropic?: Omit<AnthropicOptions, 'timeline'>;
  dialogue?: Omit<DialogueMockOptions, 'timeline'>;
  http?: Omit<DialogueHttpOptions, 'timeline'>;
  journal?: WorkerJournal;
  dir?: string;
  autoRender?: boolean;
  engineKeys?: Record<string, string>;
  planChanges?: (input: Message) => Message;
  cancelPolicy?: CancelPolicy | null;
  /** pronunciation dictionaries the person configured */
  dictionaries?: { pronunciation_dictionary_id: string; version_id: string }[];
};

export type SaidFinal = { final: Message; key: string; cursor: number };

export type WorkerRig = {
  dir: string;
  journal: WorkerJournal;
  timeline: string[];
  anthropic: AnthropicMock;
  dialogue: DialogueMock;
  http: DialogueHttpMock;
  capture: FakeCapture;
  voiceEvents: { lane: string; event: Message }[];
  worker: any;
  paths: FakeSourcePath[];
  tunables: Record<string, unknown>;
  settings: Record<string, unknown>;
  refs: Record<'mic' | 'remote', SourceRefData>;
  /** the worker's diagnostic log lines */
  logLines: Message[];
  /** reasons the worker said its call work is over */
  finished: string[];
  hello(over?: Message): Promise<Message>;
  routeReady(lane: LaneName, epoch?: number): Promise<void>;
  activate(lane: LaneName, target: string, generation?: number): Promise<void>;
  say(lane: LaneName, text: string, o?: SayOptions): Promise<SaidFinal>;
  waitForParents(count: number, boundMs?: number): Promise<void>;
  waitForText(fragment: string, boundMs?: number): Promise<void>;
  /** A new worker for the same call: `lanes` is capture's persisted desired state, `dropSnapshots` the snapshots the old worker never
   *  made durable (removed after it closed, before the new one starts). */
  restart(over?: { captureInstance?: string; inventory?: Message[]; receipts?: Message[]; journal?: WorkerJournal; lanes?: Message; dropSnapshots?: string[] }): Promise<Message>;
  stop(): Promise<void>;
};

export type SayOptions = {
  cause?: string;
  language?: string | null;
  timing?: Message;
  excluded?: unknown;
  provider?: string;
};

export class FakeSourcePath {
  readonly calls: { method: string; args: unknown[] }[] = [];
  readonly sink: unknown;

  constructor(sink: unknown) {
    this.sink = sink;
  }

  private note(method: string, args: unknown[]): void {
    this.calls.push({ method, args });
  }

  async start(...args: unknown[]): Promise<void> { this.note('start', args); }
  viewsChanged(...args: unknown[]): void { this.note('viewsChanged', args); }
  rawMaps(...args: unknown[]): void { this.note('rawMaps', args); }
  markCoverage(...args: unknown[]): void { this.note('markCoverage', args); }
  keytermsChanged(...args: unknown[]): void { this.note('keytermsChanged', args); }
  retryLane(...args: unknown[]): void { this.note('retryLane', args); }
  async privacyStop(...args: unknown[]): Promise<void> { this.note('privacyStop', args); }
  async callEnd(lastSamples: Record<string, number>): Promise<{ source_kind: string; drained: string }[]> {
    this.note('callEnd', [lastSamples]);
    return Object.keys(lastSamples).map((source_kind) => ({ source_kind, drained: 'complete' }));
  }
  async shutdown(...args: unknown[]): Promise<void> { this.note('shutdown', args); }
  async settled(): Promise<void> {}
  called(method: string): boolean { return this.calls.some((call) => call.method === method); }
}

export function laneDesired(mode = 'own', target: string | null = null, generation = 0, voicePlanId: string | null = null): Message {
  return { mode, target, target_generation: generation, cut: null, voice_plan_id: voicePlanId };
}

export function planFor(input: Message, voiceId: string, changes: Message = {}): Message {
  const http = HTTP_ONLY_TARGETS.includes(String(input.target).split('-')[0]);
  return {
    voice_plan_id: `plan-${input.lane}-${input.target_generation}`, lane: input.lane,
    source_plan: { provider: 'elevenlabs', model: 'scribe_v3_live', view_id: `${KIND_OF[input.lane as LaneName]}:processed:s16le:${SAMPLE_RATE}`, commit: { strategy: 'turn_prediction', end_of_turn_threshold: 0.9, vad_silence_threshold_secs: 1.5, safeguard_after_ms: 20000, safeguard_reply_timeout_ms: 5000 } },
    translation_mode: 'translate', translator_model: SONNET, translator_profile_id: `${SONNET}:high`,
    synthesis: { endpoint: http ? 'dialogue_http_stream' : 'dialogue_ws', model: http ? 'eleven_v3' : 'eleven_v4_turbo', voice_id: voiceId, preset: 'auto', output_format: 'pcm_48000' },
    target: { bcp47: input.target, script: 'Latn', region: null },
    cost_policy: { mode: 'observe', limit_usd_per_call_hour: null, allowed_optional_changes: [] },
    evidence: { route_status: 'documented', manifest_date: '2026-12-20' },
    ...changes,
  };
}

export function deepMerge(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(over)) {
    const current = out[key];
    out[key] = value !== null && typeof value === 'object' && !Array.isArray(value) && current !== null && typeof current === 'object' ? deepMerge(current as Record<string, unknown>, value as Record<string, unknown>) : value;
  }
  return out;
}

export async function startWorkerRig(o: WorkerRigOptions = {}): Promise<WorkerRig> {
  const dir = o.dir ?? makeTempDir('voiceworker');
  const timeline: string[] = [];
  // the engine answers for every vendor, so no test falls back to the Keychain of the Mac it runs on
  const keysByEngine = { elevenlabs: 'test-elevenlabs-key', anthropic: 'test-anthropic-key', soniox: 'test-soniox-key', deepgram: 'test-deepgram-key', ...o.engineKeys };
  const anthropic = new AnthropicMock({ ...o.anthropic, translations: o.translations ?? o.anthropic?.translations, timeline });
  const dialogue = new DialogueMock({ ...o.dialogue, timeline });
  const http = new DialogueHttpMock({ ...o.http, timeline });
  // the notice to the other side has its own tests (p-worker-notice.ts): elsewhere it would be one more phrase in front of the test's own
  const config = deepMerge({ voice_out: { notice: false } }, o.config ?? {});
  const settings = (exported(languagesModule, 'readVoiceSettings')(config) as { settings: Record<string, unknown> }).settings;
  const tunables = tunablesWith({ ...RIG_TUNABLES, ...o.tunables });
  const refs = { mic: makeSourceRef({ kind: 'mic', rate: SAMPLE_RATE }), remote: makeSourceRef({ kind: 'remote', rate: SAMPLE_RATE }) };
  const voiceEvents: { lane: string; event: Message }[] = [];
  const paths: FakeSourcePath[] = [];
  const counters = { cursor: 0, segment: 0, control: 0, hello: 0 };
  let journal = o.journal ?? new WorkerJournal(timeline);
  let capture = new FakeCapture(timeline);
  capture.autoRender = o.autoRender ?? true;
  capture.cancelPolicy = o.cancelPolicy === undefined ? () => ZERO_OUTPUT : o.cancelPolicy;
  /** the worker's diagnostic log lines, for assertions on what it reported */
  const logLines: Message[] = [];
  const finished: string[] = [];

  const build = (captureInstance: string, workerInstance: string): any => {
    const outbox = construct<any>(outboxModule, 'SourceOutbox', journal, 64);
    const keys = construct<any>(keysModule, 'WorkerKeys', async () => Object.assign({}, keysByEngine, { keys: keysByEngine }));
    const clock = construct<any>(clockModule, 'CaptureClock', 250);
    clock.observe(process.hrtime.bigint());
    // a restarted worker's predecessor is a dead process in a real call: capture closed its connection and reads nothing more from it
    let current = true;
    const worker = construct<any>(workerModule, 'VoiceWorker', {
      callId: CALL_ID, captureInstance, workerInstance, mc: dir, liveDir: path.join(dir, 'live'), tunables, settings, config, journal, outbox,
      capture: { send: (message: Message) => current && capture.send(message) },
      main: { voiceEvent: (lane: string, event: Message) => { voiceEvents.push({ lane, event }); } },
      keys, consent: () => true,
      resolvePlan: (input: Message) => ({ ok: true, plan: planFor(input, `stock-voice-${String(input.lane)}`, o.planChanges?.(input)) }),
      targetOptions: () => [],
      translatorCall: anthropic.callFn,
      endpoints: { dialogue: 'ws://mock-dialogue', dialogueHttp: 'http://mock-dialogue-http' },
      connect: (url: string, headers: Record<string, string>) => dialogue.connect(url, headers),
      fetchFn: http.fetchFn,
      dictionaries: o.dictionaries ?? [],
      clock,
      createSourcePath: (sink: unknown) => { const created = new FakeSourcePath(sink); paths.push(created); return created; },
      log: (event: Message) => { logLines.push(event); },
      finished: (reason: string) => { finished.push(reason); },
    });
    capture.attach(worker, { callId: CALL_ID, captureInstance });
    const close = worker.close.bind(worker);
    worker.close = (...args: unknown[]) => { current = false; return close(...args); };
    return worker;
  };

  const rig: WorkerRig = {
    dir, journal, timeline, anthropic, dialogue, http, capture, voiceEvents, worker: null, paths, tunables, settings, refs, logLines, finished,
    hello: async (over = {}) => {
      counters.hello += 1;
      const sources: Message = {};
      for (const kind of ['mic', 'remote'] as const) sources[kind] = { source_generation: 1, capture_epoch: 1, processing_generation: 1, view: refs[kind], start_sample: 0, start_host_ns: refs[kind].anchor.host_ns };
      const message = {
        v: 1, type: 'capture_hello', call_id: CALL_ID, capture_instance: CAPTURE_INSTANCE, worker_instance: null, seq: counters.hello, request_id: `hello-${counters.hello}`,
        sources, views: [refs.mic, refs.remote], lanes: { speak: laneDesired(), listen: laneDesired() },
        inventory: { complete: true, parents: [] }, receipts: [], command_intervals: [], privacy_stopped: false, call_ended: false, ...over,
      };
      return (await rig.worker.captureHello(message)) as Message;
    },
    routeReady: async (lane, epoch = 1) => {
      await rig.worker.deviceRoute({ type: 'device_route', lane, output_epoch: epoch, state: 'ready', uid: `uid-${lane}`, format: { sample_rate: SAMPLE_RATE, channels: 1, encoding: 's16le' }, latency_frames: 480 });
    },
    activate: async (lane, target, generation = 1) => {
      counters.control += 1;
      const controlId = `control-${counters.control}`;
      await rig.routeReady(lane);
      await rig.worker.lanePrepare({ type: 'lane_prepare', request_id: `prepare-${controlId}`, control_id: controlId, lane, target, target_generation: generation, voice_plan: null });
      const kind = KIND_OF[lane];
      await rig.worker.laneCommit({
        type: 'lane_commit', request_id: `commit-${controlId}`, control_id: controlId,
        cut: { lane, target_generation: generation, source_kind: kind, capture_epoch: 1, processing_generation: 1, cut_sample: 0, host_ns: String(process.hrtime.bigint()), requested_target: target, control_id: controlId },
      });
    },
    say: async (lane, text, say = {}) => {
      counters.cursor += 1;
      counters.segment += 1;
      const kind = KIND_OF[lane];
      const id = { call_id: CALL_ID, source_kind: kind, source_generation: 1, provider_session: `session-${lane}`, provider_segment_index: counters.segment };
      const key = exported(interfacesModule, 'finalKey')(id) as string;
      const language = say.language === undefined || say.language === null ? { state: 'unknown' } : { state: 'known', bcp47: say.language, vendor_code: say.language.split('-')[0] };
      const first = counters.segment * SAMPLE_RATE;
      const final = {
        id, source_event_id: `final:${key}`, immutable_text: text, source_ref: refs[kind], timing: say.timing ?? { state: 'known', range: { first, end_exclusive: first + SAMPLE_RATE / 2 } },
        language, provider: say.provider ?? 'elevenlabs', owner_id: 'owner-1', commit_cause: say.cause ?? 'turn_prediction',
      };
      await Promise.resolve(rig.worker.final(lane, final, counters.cursor, say.excluded ?? null));
      return { final, key, cursor: counters.cursor };
    },
    waitForParents: (count, boundMs = 8000) => waitFor(() => capture.parentEnds().length >= count, boundMs, `${count} finished parents`),
    waitForText: (fragment, boundMs = 8000) => waitFor(() => dialogue.textsSent().join('').includes(fragment) || http.accepted().some((request) => request.text.includes(fragment)), boundMs, `text "${fragment}" at the synthesis service`),
    restart: async (over = {}) => {
      await rig.worker.close();
      if (over.journal !== undefined) journal = over.journal;
      rig.journal = journal;
      for (const key of over.dropSnapshots ?? []) journal.dropSnapshot(key);
      counters.hello = 0;
      capture.hold((over.inventory ?? []).map((parent) => String(parent.parent_key)));
      const instance = over.captureInstance ?? CAPTURE_INSTANCE;
      rig.worker = build(instance, `worker-${paths.length + 2}`);
      const hello = await rig.hello({ capture_instance: instance, inventory: { complete: true, parents: over.inventory ?? [] }, receipts: over.receipts ?? [],
        ...(over.lanes ? { lanes: over.lanes } : {}) });
      return hello;
    },
    stop: async () => {
      await Promise.resolve(rig.worker.close()).catch(() => undefined);
      dialogue.disposeAll();
      await anthropic.close();
      await http.close();
      removeDir(dir);
    },
  };
  rig.worker = build(CAPTURE_INSTANCE, WORKER_INSTANCE);
  fs.mkdirSync(path.join(dir, 'run'), { recursive: true });
  return rig;
}

export async function withWorker(options: WorkerRigOptions, body: (rig: WorkerRig) => Promise<void>): Promise<void> {
  const rig = await startWorkerRig(options);
  try {
    await body(rig);
    // real capture refuses a block it cannot read as described (VoicePlayback.swift): any such block fails the test that sent it
    assert.deepEqual(rig.capture.readErrors, [], 'capture could not read a PCM block as described');
  } finally { await rig.stop(); }
}

export async function startTranslating(rig: WorkerRig, lanes: Record<LaneName, string | null> = { speak: 'en', listen: null }): Promise<void> {
  await rig.hello();
  for (const lane of ['speak', 'listen'] as const) {
    const target = lanes[lane];
    if (target !== null) await rig.activate(lane, target);
  }
}

export function parentKeysOf(rig: WorkerRig): string[] {
  return rig.journal.keysWithPrefix('lease:').map((key) => key.slice('lease:'.length));
}

export function dispositions(rig: WorkerRig, state?: string): Message[] {
  return rig.journal.eventsOfKind('disposition').map((event) => event.payload as Message).filter((payload) => state === undefined || payload.state === state);
}

export function keysOf(rig: WorkerRig, prefix: string): string[] {
  return rig.journal.keysWithPrefix(prefix);
}
