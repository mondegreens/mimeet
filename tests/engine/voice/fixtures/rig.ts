import path from 'node:path';
import { MemoryJournal } from './journal-memory.ts';
import { RecordingSink } from './recording-sink.ts';
import { RingWriter } from './ring-writer.ts';
import { makeSourceRef, type SourceRefData } from './pcm.ts';
import { createSourcePath, makeOutbox, type OutboxLike, type PathLike } from './engine-shapes.ts';
import { readTunables } from '../../../../engine/src/voice/interfaces.ts';
import { CaptureClock } from '../../../../engine/src/voice/source-clock.ts';
import { OpenCapabilities } from '../../../../engine/src/voice/source-resolver.ts';
import { FluxMock, type FluxMockOptions } from '../mock-vendors/flux.ts';
import { ScribeMock, type ScribeMockOptions, type ScribeSession } from '../mock-vendors/scribe.ts';
import { SonioxMock, type SonioxMockOptions } from '../mock-vendors/soniox.ts';
import { makeTempDir, removeDir, waitForValue } from './wait.ts';

export type Kind = 'mic' | 'remote';
export type Provider = 'elevenlabs' | 'soniox' | 'deepgram';
export const CALL_ID = 'call-1';
export const CAPTURE_INSTANCE = 'capture-instance-1';
export const KEYS = { elevenlabs: 'test-elevenlabs-key', soniox: 'test-soniox-key', deepgram: 'test-deepgram-key' };

export type RigOptions = {
  kinds?: Kind[];
  rates?: Partial<Record<Kind, number>>;
  providers?: Partial<Record<Kind, Provider>>;
  config?: Record<string, unknown>;
  scribe?: ScribeMockOptions;
  soniox?: SonioxMockOptions;
  flux?: FluxMockOptions;
  keys?: Partial<typeof KEYS>;
  preloadFrames?: Partial<Record<Kind, number>>;
  startSample?: number;
  metadataWaitMs?: number;
  callEndDrainMs?: number;
  capacitySeconds?: number;
  journal?: MemoryJournal;
  outbox?: OutboxLike;
  dir?: string;
  startPath?: boolean;
  lanes?: Record<string, unknown>;
  /** the glossary as recognizer keyterms, read by the path whenever it opens a session or is told the glossary changed */
  keyterms?: () => string[];
  /** what the worker says each lane is being interpreted into */
  interpretingInto?: (lane: string) => string | null;
  /** the languages the worker expects of each lane */
  expecting?: (lane: string) => readonly string[];
};

export type Rig = {
  dir: string;
  journal: MemoryJournal;
  sink: RecordingSink;
  timeline: string[];
  scribe: ScribeMock;
  soniox: SonioxMock;
  flux: FluxMock;
  rings: Partial<Record<Kind, RingWriter>>;
  refs: Partial<Record<Kind, SourceRefData>>;
  rates: Record<Kind, number>;
  config: Record<string, unknown>;
  hello: Record<string, unknown>;
  path: PathLike;
  write(kind: Kind, frames: number): void;
  scribeSession(kind: Kind, nth?: number): Promise<ScribeSession>;
  scribeSessionsOf(kind: Kind): ScribeSession[];
  restart(over?: { sink?: RecordingSink; startSample?: number }): Promise<PathLike>;
  close(): Promise<void>;
};

function merge(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(over)) {
    const current = out[key];
    out[key] = value !== null && typeof value === 'object' && !Array.isArray(value) && current !== null && typeof current === 'object'
      ? merge(current as Record<string, unknown>, value as Record<string, unknown>) : value;
  }
  return out;
}

function laneDesired(): Record<string, unknown> {
  return { mode: 'own', target: null, target_generation: 0, cut: null, voice_plan_id: null };
}

function helloFor(kinds: Kind[], rings: Partial<Record<Kind, RingWriter>>, refs: Partial<Record<Kind, SourceRefData>>, startSample: number, lanes?: Record<string, unknown>): Record<string, unknown> {
  const sources: Record<string, unknown> = {};
  for (const kind of kinds) {
    const ref = refs[kind] as SourceRefData;
    const ring = rings[kind] as RingWriter;
    sources[kind] = {
      source_generation: ref.source_generation, capture_epoch: ring.captureEpoch, processing_generation: ring.processingGenerationNow,
      view: ref, start_sample: startSample, start_host_ns: ref.anchor.host_ns,
    };
  }
  return {
    v: 1, type: 'capture_hello', call_id: CALL_ID, capture_instance: CAPTURE_INSTANCE, worker_instance: null, seq: 1, request_id: 'hello-1',
    sources, views: kinds.map((kind) => refs[kind]), lanes: lanes ?? { speak: laneDesired(), listen: laneDesired() },
    inventory: { complete: true, parents: [] }, receipts: [], command_intervals: [], privacy_stopped: false, call_ended: false,
  };
}

export async function startRig(o: RigOptions = {}): Promise<Rig> {
  const kinds = o.kinds ?? ['remote'];
  const rates: Record<Kind, number> = { mic: o.rates?.mic ?? 48000, remote: o.rates?.remote ?? (kinds.length > 1 ? 24000 : 48000) };
  const dir = o.dir ?? makeTempDir('voicesrc');
  const timeline: string[] = [];
  const journal = o.journal ?? new MemoryJournal(timeline);
  const sink = new RecordingSink(journal.timeline);
  const scribe = new ScribeMock({ apiKey: o.keys?.elevenlabs ?? KEYS.elevenlabs, ...o.scribe });
  const soniox = new SonioxMock({ apiKey: o.keys?.soniox ?? KEYS.soniox, ...o.soniox });
  const flux = new FluxMock({ apiKey: o.keys?.deepgram ?? KEYS.deepgram, ...o.flux });
  await Promise.all([scribe.listen(), soniox.listen(), flux.listen()]);
  process.env.COPILOT_TEST = '1';
  process.env.MC_HOME = dir;
  const rings: Partial<Record<Kind, RingWriter>> = {};
  const refs: Partial<Record<Kind, SourceRefData>> = {};
  for (const kind of kinds) {
    rings[kind] = new RingWriter({ file: path.join(dir, 'run', 'voice-master', `${kind}.ring`), kind, sampleRate: rates[kind], capacityFrames: rates[kind] * (o.capacitySeconds ?? 60) });
    refs[kind] = makeSourceRef({ kind, rate: rates[kind], callId: CALL_ID, captureInstance: CAPTURE_INSTANCE });
    const preload = o.preloadFrames?.[kind] ?? 0;
    if (preload > 0) rings[kind]!.appendRamp(preload);
  }
  const config = merge({
    speech: {
      urls: { elevenlabs: scribe.endpoint, soniox: soniox.endpoint, deepgram: flux.endpoint },
      remote_primary: o.providers?.remote ?? 'elevenlabs', mic_primary: o.providers?.mic ?? 'elevenlabs',
      soniox: { idle_timeout_ms: 3000 },
    },
    source: { metadata_wait_ms: o.metadataWaitMs ?? 300 },
    worker: { call_end_drain_ms: o.callEndDrainMs ?? 1500 },
  }, o.config ?? {});
  const keys = { ...KEYS, ...o.keys };
  const hello = helloFor(kinds, rings, refs, o.startSample ?? 0, o.lanes);
  // the configuration is read as the worker reads it (test endpoints are honoured under COPILOT_TEST); an issue is a rig mistake
  const read = readTunables(config, true);
  if (read.issues.length) throw new Error(`the rig configuration has invalid keys: ${read.issues.join(', ')}`);
  const tunables = read.tunables;
  const outbox = o.outbox ?? makeOutbox(journal, 64);
  const build = (target: RecordingSink): PathLike => createSourcePath({
    callId: CALL_ID, captureInstance: CAPTURE_INSTANCE, mc: dir, buildSha: 'test', tunables, journal, outbox, sink: target,
    keys: () => keys, capabilities: new OpenCapabilities(), clock: new CaptureClock(tunables.source.clock_jump_tolerance_ms),
    keyterms: o.keyterms ?? (() => []), context: () => null, ...(o.interpretingInto ? { interpretingInto: o.interpretingInto } : {}),
    ...(o.expecting ? { expecting: o.expecting } : {}),
  });
  let path_ = build(sink);
  if (o.startPath !== false) await path_.start(hello);
  const rig: Rig = {
    dir, journal, sink, timeline, scribe, soniox, flux, rings, refs, rates, config, hello,
    get path(): PathLike { return path_; },
    write: (kind, frames) => { rings[kind]!.appendRamp(frames); },
    scribeSessionsOf: (kind) => scribe.sessions.filter((session) => session.rate === rates[kind]),
    scribeSession: (kind, nth = 1) => waitForValue(() => rig.scribeSessionsOf(kind)[nth - 1], 8000, `scribe session ${nth} for ${kind}`),
    restart: async (over = {}) => {
      await path_.shutdown();
      path_ = build(over.sink ?? sink);
      const again = over.startSample === undefined ? hello : helloFor(kinds, rings, refs, over.startSample, o.lanes);
      await path_.start(again);
      return path_;
    },
    close: async () => {
      await path_.shutdown();
      for (const ring of Object.values(rings)) ring?.close();
      await Promise.all([scribe.close(), soniox.close(), flux.close()]);
      removeDir(dir);
    },
  };
  return rig;
}

export function finalsKeys(journal: MemoryJournal): string[] {
  return journal.eventsOfKind('source_final').map((event) => event.key);
}

export async function withRig(options: RigOptions, body: (rig: Rig) => Promise<void>): Promise<void> {
  const rig = await startRig(options);
  try { await body(rig); } finally { await rig.close(); }
}

export function finalPayloads(journal: MemoryJournal): Record<string, unknown>[] {
  return journal.eventsOfKind('source_final').map((event) => event.payload as Record<string, unknown>);
}

export function journalTexts(journal: MemoryJournal): string[] {
  return finalPayloads(journal).map((payload) => String(payload.immutable_text));
}

export const SPOKEN = [{ text: 'we', start: 0, end: 0.3 }, { text: 'agree', start: 0.4, end: 1 }];
