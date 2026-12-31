import path from 'node:path';
import * as interfacesModule from '../../../../engine/src/voice/interfaces.ts';
import * as ringModule from '../../../../engine/src/ipc/ring.ts';
import * as clockModule from '../../../../engine/src/voice/source-clock.ts';
import * as feedModule from '../../../../engine/src/voice/source-feed.ts';
import * as scribeModule from '../../../../engine/src/speech/recognizers/scribe.ts';
import * as sonioxModule from '../../../../engine/src/speech/recognizers/soniox.ts';
import * as fluxModule from '../../../../engine/src/speech/recognizers/flux.ts';
import * as replayModule from '../../../../engine/src/speech/recognizers/wire-replay.ts';
import * as coverageModule from '../../../../engine/src/voice/source-coverage.ts';
import * as resolverModule from '../../../../engine/src/voice/source-resolver.ts';
import * as finalModule from '../../../../engine/src/voice/source-final.ts';
import * as cutsModule from '../../../../engine/src/voice/source-cuts.ts';
import * as localModule from '../../../../engine/src/voice/source-local.ts';
import * as outboxModule from '../../../../engine/src/voice/source-outbox.ts';
import * as ownerModule from '../../../../engine/src/voice/source-owner.ts';
import * as consumerModule from '../../../../engine/src/voice/source-consumer.ts';
import * as viewModule from '../../../../engine/src/voice/source-view.ts';
import * as mappingModule from '../../../../engine/src/voice/source-mapping.ts';
import * as segmentsModule from '../../../../engine/src/stores/segments.ts';
import { EventTape, field, textOf, waitFor } from './wait.ts';
import { RingWriter } from './ring-writer.ts';
import type { PcmFormat, SourceRefData } from './pcm.ts';

type AnyFn = (...args: unknown[]) => unknown;
type SampleRange = { first: number; end_exclusive: number };

function exported(module: object, name: string): AnyFn {
  const value = (module as Record<string, unknown>)[name];
  if (typeof value !== 'function') throw new Error(`the module does not export ${name}`);
  return value as AnyFn;
}

function construct<T>(module: object, name: string, ...args: unknown[]): T {
  const Constructor = exported(module, name) as unknown as new (...rest: unknown[]) => T;
  return new Constructor(...args);
}

function firstMethod(target: object, names: string[]): AnyFn {
  for (const name of names) {
    const candidate = (target as Record<string, unknown>)[name];
    if (typeof candidate === 'function') return (candidate as AnyFn).bind(target);
  }
  throw new Error(`none of ${names.join(', ')} exists on the object`);
}

export function bytesOf(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Int16Array || value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  const inner = field(value, 'pcm') ?? field(value, 'bytes') ?? field(value, 'wire') ?? field(value, 'data');
  if (inner === undefined) throw new Error('no bytes in the value');
  return bytesOf(inner);
}

function tunablesOf(config: object): unknown {
  return field(exported(interfacesModule, 'readTunables')(config, false), 'tunables');
}

export const iface = {
  finalKey: (id: unknown): string => exported(interfacesModule, 'finalKey')(id) as string,
  parseFinalKey: (key: string): unknown => exported(interfacesModule, 'parseFinalKey')(key),
  sourceEventIdOfFinal: (key: string): string => exported(interfacesModule, 'sourceEventIdOfFinal')(key) as string,
  metadataEventId: (key: string, revision: number): string => exported(interfacesModule, 'metadataEventId')(key, revision) as string,
  checkSourceRef: (ref: unknown): void => { exported(interfacesModule, 'checkSourceRef')(ref); },
  checkRange: (range: unknown): void => { exported(interfacesModule, 'checkRange')(range); },
  closedRange: (range: SampleRange): { first: number; last: number } | null => {
    const result = exported(interfacesModule, 'closedRange')(range);
    if (result === null) return null;
    return { first: Number(field(result, 'lower')), last: Number(field(result, 'upper')) };
  },
  rangeLength: (range: SampleRange): number => exported(interfacesModule, 'rangeLength')(range) as number,
  rangesOverlap: (a: SampleRange, b: SampleRange): boolean => exported(interfacesModule, 'rangesOverlap')(a, b) as boolean,
  bytesPerFrame: (format: PcmFormat): number => exported(interfacesModule, 'bytesPerFrame')(format) as number,
  samplesToMs: (samples: number, rate: number): number => exported(interfacesModule, 'samplesToMs')(samples, rate) as number,
  msToSamples: (ms: number, rate: number): number => exported(interfacesModule, 'msToSamples')(ms, rate) as number,
  parseHostNs: (text: string): bigint => exported(interfacesModule, 'parseHostNs')(text) as bigint,
  formatHostNs: (value: bigint): string => exported(interfacesModule, 'formatHostNs')(value) as string,
  /** UTF-16 offsets of the grapheme boundaries (each boundary also carries its scalar and grapheme offsets) */
  graphemeBoundaries: (text: string): number[] => (exported(interfacesModule, 'graphemeBoundaries')(text) as unknown[]).map((b) => Number(field(b, 'utf16'))),
  readTunables: (config: object, testMode: boolean): { issues: string[]; result: unknown } => {
    const result = exported(interfacesModule, 'readTunables')(config, testMode);
    const issues = field(result, 'issues');
    return { issues: Array.isArray(issues) ? issues.map(String) : [], result };
  },
  /** A commit profile from a configuration, read through the tunables as the source path reads it */
  scribeProfile: (config: object): Record<string, unknown> => exported(interfacesModule, 'scribeProfile')(tunablesOf(config)) as Record<string, unknown>,
  sonioxProfile: (config: object): Record<string, unknown> => exported(interfacesModule, 'sonioxProfile')(tunablesOf(config)) as Record<string, unknown>,
  fluxProfile: (config: object): Record<string, unknown> => exported(interfacesModule, 'fluxProfile')(tunablesOf(config)) as Record<string, unknown>,
};

export function lookupTunable(result: unknown, dotted: string): unknown {
  const containers = [result, field(result, 'values'), field(result, 'tunables'), field(result, 'config'), field(result, 'value')];
  for (const container of containers) {
    if (container === undefined || container === null) continue;
    const flat = field(container, dotted);
    if (flat !== undefined) return flat;
    const nested = field(container, ...dotted.split('.'));
    if (nested !== undefined) return nested;
  }
  return undefined;
}

export interface ClockLike {
  readonly ready: boolean;
  observe(captureNs: bigint, localNs?: bigint): void;
  now(localNs?: bigint): bigint | null;
  nowHostNs(): bigint | null;
  msSince(hostNs: bigint): number;
}

/** The clock with host times as bigints; the clock itself speaks decimal strings (HostNs) at its edges. */
export function makeClock(jumpToleranceMs: number): ClockLike {
  const clock = construct<{ ready: boolean; observe(captureNs: bigint, localNs?: bigint): void; now(localNs?: bigint): bigint | null;
    nowHostNs(): string | null; msSince(hostNs: string): number | null }>(clockModule, 'CaptureClock', jumpToleranceMs);
  return {
    get ready() { return clock.ready; },
    observe: (captureNs, localNs) => clock.observe(captureNs, localNs),
    now: (localNs) => clock.now(localNs),
    nowHostNs: () => { const n = clock.nowHostNs(); return n === null ? null : BigInt(n); },
    msSince: (hostNs) => Number(clock.msSince(hostNs.toString())),
  };
}

export type ReadResult = { ok: true; bytes: Buffer; frames: number } | { ok: false; overrun?: number; notYet?: number };
export interface RingReaderLike {
  header(): Record<string, unknown>;
  read(from: number, count: number): ReadResult;
  replaced(): boolean;
  close(): void;
}

export function openRingReader(file: string): RingReaderLike {
  return construct<RingReaderLike>(ringModule, 'RingReader', file);
}

export function toMonoS16(bytes: Buffer, format: PcmFormat): Buffer {
  return bytesOf(exported(ringModule, 'toMonoS16')(bytes, format));
}

export function headerNumber(header: Record<string, unknown>, ...names: string[]): number {
  for (const name of names) {
    const value = header[name];
    if (typeof value === 'number' || typeof value === 'bigint') return Number(value);
  }
  throw new Error(`no header field among ${names.join(', ')}`);
}

export type FeedChunk = { pcm: Buffer; ref: SourceRefData; chunk: unknown };
export type FeedStart = { capture_epoch: number; view_id: string; sample: number };
export interface FeedLike {
  begin(start: FeedStart): unknown;
  resumeAt(start: FeedStart): unknown;
  endAtSample(last: number): unknown;
  pause(): void;
  stop(): void;
  ref(): SourceRefData;
}
export type FeedOptions = { kind: 'mic' | 'remote'; file: string; callId?: string; captureInstance?: string; chunksPerPoll?: number; pollMs?: number };
export interface FeedHandle {
  feed: FeedLike;
  tape: EventTape;
  chunks(): FeedChunk[];
  framesDelivered(): number;
  firstSamples(): number[];
}

export function createFeed(o: FeedOptions): FeedHandle {
  const feed = construct<FeedLike>(feedModule, 'SourceFeed', {
    kind: o.kind, file: o.file, callId: o.callId ?? 'call-1', captureInstance: o.captureInstance ?? 'capture-instance-1',
    chunksPerPoll: o.chunksPerPoll ?? 4, pollMs: o.pollMs ?? 5,
  });
  const tape = new EventTape();
  tape.attach(feed, ['chunk', 'epoch', 'discontinuity', 'gap', 'stopped', 'fault']);
  const chunks = (): FeedChunk[] => tape.named('chunk').map((payload) => ({
    pcm: bytesOf(field(payload, 'pcm')), ref: field(payload, 'ref') as SourceRefData, chunk: field(payload, 'chunk'),
  }));
  return {
    feed, tape, chunks,
    framesDelivered: () => chunks().reduce((sum, c) => sum + c.pcm.length / 2, 0),
    firstSamples: () => chunks().map((c) => c.pcm.readInt16LE(0)),
  };
}

export type RecognizerOptions = { url: string; apiKey?: string; rate?: number; kind?: 'mic' | 'remote' };
export type ScribeProfileData = {
  strategy: 'turn_prediction'; end_of_turn_threshold: number; vad_silence_threshold_secs: number;
  safeguard_after_ms: number; safeguard_reply_timeout_ms: number;
};
export const DEFAULT_SCRIBE_PROFILE: ScribeProfileData = {
  strategy: 'turn_prediction', end_of_turn_threshold: 0.9, vad_silence_threshold_secs: 1.5, safeguard_after_ms: 20000, safeguard_reply_timeout_ms: 5000,
};
export type ScribeOptions = RecognizerOptions & { profile?: Partial<ScribeProfileData>; pieceAfterMs?: number; keyterms?: string[]; languages?: string[]; providerSession?: string };

/** The options the source owner passes a Scribe session; the session starts at sample 0 of the test ring. */
export function scribeConstructorOptions(o: ScribeOptions): Record<string, unknown> {
  return {
    url: o.url, key: o.apiKey ?? 'test-elevenlabs-key', startSample: 0, sampleRate: o.rate ?? 48000,
    profile: { ...DEFAULT_SCRIBE_PROFILE, ...o.profile }, pieceAfterMs: o.pieceAfterMs ?? 6000, keyterms: o.keyterms ?? [],
    openTimeoutMs: 5000, pingEveryMs: 5000, pendingMetadata: 64, ...(o.languages ? { languages: o.languages } : {}),
  };
}

export function scribeUrlOf(o: ScribeOptions): URL {
  return new URL(exported(scribeModule, 'scribeUrl')(scribeConstructorOptions(o)) as string);
}

export interface RecognizerRig {
  recognizer: object;
  tape: EventTape;
  ring: RingWriter;
  feed: FeedHandle;
  rate: number;
  start(): Promise<void>;
  pump(frames: number): Promise<void>;
  /** the speaker is silent for this many frames */
  quiet(frames: number): Promise<void>;
  drain(): Promise<void>;
  close(): void;
}

const RECOGNIZER_EVENTS = ['ready', 'open', 'partial', 'clause', 'paused', 'committed', 'metadata', 'health', 'drained', 'vendor_error', 'closed', 'close', 'down', 'error', 'session'];

function recognizerRig(recognizer: object, dir: string, rate: number, kind: 'mic' | 'remote'): RecognizerRig {
  const ring = new RingWriter({ file: `${dir}/${kind}.ring`, kind, sampleRate: rate, capacityFrames: rate * 120 });
  const feed = createFeed({ kind, file: ring.file });
  const tape = new EventTape();
  tape.attach(recognizer, RECOGNIZER_EVENTS);
  const startRecognizer = firstMethod(recognizer, ['start', 'connect', 'open']);
  const sendAudio = firstMethod(recognizer, ['sendAudio', 'send', 'write', 'push', 'feed']);
  const drainRecognizer = firstMethod(recognizer, ['drain']);
  const closeRecognizer = firstMethod(recognizer, ['stop', 'close', 'destroy']);
  (feed.feed as unknown as { on(name: string, listener: (payload: never) => void): unknown }).on('chunk', (event: unknown) => {
    sendAudio(field(event, 'chunk'), field(event, 'pcm'), field(event, 'ref'));
  });
  let begun = false;
  const forward = async (frames: number, append: () => void): Promise<void> => {
    const before = feed.framesDelivered();
    append();
    if (!begun) { begun = true; await feed.feed.begin({ capture_epoch: ring.captureEpoch, view_id: ring.viewId, sample: 0 }); }
    await waitFor(() => feed.framesDelivered() >= before + frames, 5000, `${frames} frames forwarded`);
  };
  // the source owner's health clock drives timed duties (safeguard commits, reply deadlines); the rig ticks the same way
  const tick = (recognizer as { tick?: (nowMs: number) => void }).tick?.bind(recognizer);
  const clock = setInterval(() => tick?.(Date.now()), 50);
  return {
    recognizer, tape, ring, feed, rate,
    start: async () => { await startRecognizer(); },
    pump: (frames: number) => forward(frames, () => ring.appendRamp(frames)),
    quiet: (frames: number) => forward(frames, () => ring.appendSilence(frames)),
    /** Asks the recognizer to finish and resolves on its own completion, never on a timer. */
    drain: async () => { drainRecognizer(); await tape.waitForCount('drained', 1, 10_000); },
    close: () => { clearInterval(clock); feed.feed.stop(); closeRecognizer(); ring.close(); },
  };
}

export function openScribeRecognizer(dir: string, o: ScribeOptions): RecognizerRig {
  const rate = o.rate ?? 48000;
  return recognizerRig(construct<object>(scribeModule, 'ScribeRecognizer', scribeConstructorOptions(o)), dir, rate, o.kind ?? 'remote');
}

export type SonioxOptions = RecognizerOptions & { idleTimeoutMs?: number; maxEndpointDelayMs?: number; languageHints?: string[]; context?: object; translateTo?: string | null; twoVoices?: boolean };

/** Wire retention of the test sessions: two 100 ms messages, so a resume can ask for messages the session no longer keeps. */
export const SONIOX_TEST_RETENTION_MS = 200;
/** The options the source owner passes a Soniox session. */
export function sonioxConstructorOptions(o: SonioxOptions): Record<string, unknown> {
  return {
    url: o.url, key: o.apiKey ?? 'test-soniox-key', startSample: 0, sampleRate: o.rate ?? 48000,
    profile: { max_endpoint_delay_ms: o.maxEndpointDelayMs ?? 500, idle_timeout_ms: o.idleTimeoutMs ?? 3000 },
    languageHints: o.languageHints ?? ['en'], context: o.context ?? null, clientReferenceId: 'call-1:remote', openTimeoutMs: 5000,
    retentionMs: SONIOX_TEST_RETENTION_MS, ...(o.translateTo === undefined ? {} : { translateTo: o.translateTo }), ...(o.twoVoices ? { twoVoices: true } : {}),
  };
}

/** The Soniox session as the source owner runs it: an unexpected close is answered with the documented resume. */
export function openSonioxRecognizer(dir: string, o: SonioxOptions): RecognizerRig {
  const rate = o.rate ?? 48000;
  const recognizer = construct<{ on(name: string, listener: (c: { expected?: boolean }) => void): unknown; resume(): Promise<boolean> }>(
    sonioxModule, 'SonioxRecognizer', sonioxConstructorOptions(o));
  recognizer.on('closed', (c) => { if (!c.expected) void recognizer.resume(); });
  return recognizerRig(recognizer as object, dir, rate, o.kind ?? 'remote');
}

export function sonioxFinalIndex(seq: number, tokenIndex: number): unknown {
  return exported(sonioxModule, 'sonioxFinalIndex')(seq, tokenIndex);
}

export type FluxOptions = RecognizerOptions & { multilingual?: boolean; eotThreshold?: number; eotTimeoutMs?: number };

/** The options the source owner passes a Flux session. */
export function fluxConstructorOptions(o: FluxOptions): Record<string, unknown> {
  return {
    url: o.url, key: o.apiKey ?? 'test-deepgram-key', startSample: 0, sampleRate: o.rate ?? 48000,
    profile: { eot_threshold: o.eotThreshold ?? 0.7, eot_timeout_ms: o.eotTimeoutMs ?? 5000 },
    model: o.multilingual ? 'flux-general-multi' : 'flux-general-en', openTimeoutMs: 5000, pingEveryMs: 5000,
  };
}

export function fluxUrlOf(o: FluxOptions): URL {
  return new URL(exported(fluxModule, 'fluxUrl')(fluxConstructorOptions(o)) as string);
}

export function openFluxRecognizer(dir: string, o: FluxOptions): RecognizerRig {
  const rate = o.rate ?? 48000;
  return recognizerRig(construct<object>(fluxModule, 'FluxRecognizer', fluxConstructorOptions(o)), dir, rate, o.kind ?? 'mic');
}

export function reasonsOf(tape: EventTape, name: string): string[] {
  return tape.named(name).map((payload) => {
    if (typeof payload === 'string') return payload;
    const reason = field(payload, 'reason') ?? field(payload, 'kind') ?? field(payload, 'code') ?? field(payload, 'type') ?? field(payload, 'health');
    return String(reason ?? JSON.stringify(payload));
  });
}

export function committedTexts(tape: EventTape): string[] {
  return tape.named('committed').map((payload) => textOf(payload));
}

export interface WireReplayLike {
  add(chunk: unknown, bytes: unknown): unknown;
  from(sample: number): unknown;
  readonly oldest: unknown;
  readonly newest: unknown;
}

export function makeWireReplay(retentionMs: number, rate: number): WireReplayLike {
  return construct<WireReplayLike>(replayModule, 'WireReplay', retentionMs, rate);
}

export function replayBytesFrom(replay: WireReplayLike, sample: number): Buffer {
  const result = replay.from(sample);
  if (result === null || result === undefined) return Buffer.alloc(0);
  if (Array.isArray(result)) return Buffer.concat(result.map(bytesOf));
  return bytesOf(result);
}

export type CoverageState = 'captured' | 'submitted' | 'alignment_pending' | 'committed' | 'conflicting' | 'uncertain' | 'admitted' | 'leased' | 'rendered';
export type CoverageSnapshot = { capture_epoch: number; view_id: string; intervals: { range: SampleRange; state: CoverageState }[] };
export interface CoverageLike {
  mark(range: SampleRange, state: CoverageState): void;
  resumeSample(fallback: number): number;
  snapshot(): CoverageSnapshot;
  reset(): void;
}

export function makeCoverage(epoch: number, view: string, max: number): CoverageLike {
  return construct<CoverageLike>(coverageModule, 'Coverage', epoch, view, max);
}

export function restoreCoverage(snapshot: CoverageSnapshot, max: number): CoverageLike {
  const Coverage = (coverageModule as Record<string, unknown>).Coverage as { restore: AnyFn };
  return Coverage.restore(snapshot, max) as CoverageLike;
}

export type ResolveInput = {
  kind: 'mic' | 'remote';
  preferred?: 'elevenlabs' | 'soniox' | 'deepgram';
  keys?: Partial<Record<'elevenlabs' | 'soniox' | 'deepgram', boolean>>;
  unavailable?: string[];
  incapable?: Partial<Record<'elevenlabs' | 'soniox' | 'deepgram', string[]>>;
  expectedLanguages?: string[];
  localLanguages?: string[] | null;
  voiceSetup?: boolean;
  config?: object;
  /** the provider that can follow the lane's translation clause by clause */
  interpreter?: string | null;
};

/** The resolver as the source path calls it: the preference in the tunables, the evidence as a capabilities object. `config` and
 *  `voiceSetup` are no input of the resolver; a test passes them only to show they change nothing. */
export function resolveSourceFor(input: ResolveInput): { provider: string | null; reason: string | null } {
  const tunables = structuredClone((interfacesModule as unknown as { DEFAULT_TUNABLES: { speech: Record<string, unknown> } }).DEFAULT_TUNABLES);
  tunables.speech[`${input.kind}_primary`] = input.preferred ?? 'elevenlabs';
  const local = input.localLanguages ?? null;
  const result = exported(resolverModule, 'resolveSource')({
    kind: input.kind, tunables, keys: { elevenlabs: true, soniox: true, deepgram: true, ...input.keys },
    languages: input.expectedLanguages ?? [], unavailable: new Set(input.unavailable ?? []), interpreter: input.interpreter ?? null,
    capabilities: {
      cloud: (provider: 'elevenlabs' | 'soniox' | 'deepgram', _kind: string, tag: string) => input.incapable?.[provider]?.includes(tag) ? 'incapable' : 'unknown',
      localLanguages: () => local,
    },
  });
  const provider = field(result, 'provider');
  const reason = field(result, 'reason');
  return { provider: typeof provider === 'string' ? provider : null, reason: typeof reason === 'string' ? reason : null };
}

export function languageOf(code: string): { bcp47: string; vendorCode: string } {
  const result = exported(finalModule, 'languageOf')(code);
  return { bcp47: String(field(result, 'bcp47')), vendorCode: String(field(result, 'vendor_code')) };
}

export function textConflicts(committed: string, enriched: string): boolean {
  return exported(finalModule, 'textConflicts')(committed, enriched) as boolean;
}

export type FinalInput = {
  id: unknown; text: string; ref: SourceRefData; timing: unknown; language: unknown; provider: string; ownerId: string; commitCause: string;
};

/** A final built the way the source path builds one: identity from the provider session and its segment index or ordinal, the
 *  language from the vendor's code. */
export function buildFinalOf(o: FinalInput): Record<string, unknown> {
  const language = o.language as { state: string; vendor_code?: string };
  return exported(finalModule, 'buildFinal')({
    ref: o.ref, provider: o.provider, ownerId: o.ownerId, providerSession: field(o.id, 'provider_session'),
    segmentIndex: field(o.id, 'provider_segment_index'), ordinal: field(o.id, 'persisted_final_ordinal'), text: o.text,
    languageCode: language.state === 'known' ? language.vendor_code ?? null : null, cause: o.commitCause, timing: o.timing,
  }) as Record<string, unknown>;
}

export type WordFrames = { text: string; start_frame: number; end_frame: number };
export type CutOutcome = { kind: string; text: string; possiblyHeard: boolean };

/** The cut as the tests read it: the words become provider words, and a final kept whole reads as its whole immutable text. */
export function cutFinalAt(final: unknown, words: WordFrames[] | null, cut: unknown): CutOutcome {
  const spoken = words?.map((word) => ({ ...word, type: 'word', speaker_id: null, logprob: null })) ?? null;
  const result = exported(cutsModule, 'cutFinal')(final, spoken, cut);
  const kind = String(field(result, 'kind'));
  const whole = kind === 'whole' || kind === 'whole_unknown_timing';
  return {
    kind,
    text: whole ? String(field(final, 'immutable_text')) : String(field(result, 'text') ?? ''),
    possiblyHeard: field(result, 'possibly_heard') === true,
  };
}

export interface OutboxPeer { send(message: Record<string, unknown>): boolean; close(): void }
export interface OutboxLike {
  attach(peer: OutboxPeer, requestId: string, afterCursor: number): unknown;
  detach(peer: OutboxPeer): void;
  published(cursor: number, event: unknown): void;
  acknowledged(cursor: number): unknown;
}

export function makeOutbox(journal: object, pageLimit: number): OutboxLike {
  return construct<OutboxLike>(outboxModule, 'SourceOutbox', journal, pageLimit);
}

export function sourceEventOf(journalEvent: unknown): unknown {
  return exported(outboxModule, 'sourceEventOf')(journalEvent);
}

export type SpeechViewHandle = { view: object; tape: EventTape; store: object; ring: RingWriter };

export function makeSpeechView(dir: string): SpeechViewHandle {
  const ring = new RingWriter({ file: `${dir}/view.ring`, kind: 'remote', sampleRate: 16000, capacityFrames: 16000 * 30 });
  const store = construct<object>(segmentsModule, 'SegmentStore');
  // the view reads only its consumer feed's anchors and position; before the feed's ring exists it has no anchors
  const feed = { sourceMap: null, position: 0 };
  const view = construct<object>(viewModule, 'SpeechView', { channel: 'remote', callId: 'call-1' }, feed, store);
  const tape = new EventTape();
  tape.attach(view, ['persist_final', 'final', 'persist_metadata', 'metadata', 'correction', 'gap', 'conflict', 'unsaid', 'usage', 'route']);
  return { view, tape, store, ring };
}

export function receiveInView(handle: SpeechViewHandle, event: unknown, cursor: number): void {
  exported(handle.view, 'receive').call(handle.view, event, cursor);
}

export function mapBetweenViews(from: SourceRefData, to: SourceRefData, sample: number): number {
  const anchorOf = exported(mappingModule, 'anchorOf');
  return Number(exported(mappingModule, 'mapViewSample')(sample, anchorOf(from), anchorOf(to)));
}

export function hostNsOfSample(ref: SourceRefData, sample: number): bigint {
  return BigInt(exported(mappingModule, 'sampleHostNs')(ref, sample) as bigint | number | string);
}

export function rawRangeOf(ref: SourceRefData, range: SampleRange): SampleRange {
  const result = exported(mappingModule, 'rawRange')(ref, range);
  return { first: Number(field(result, 'first')), end_exclusive: Number(field(result, 'end_exclusive')) };
}

export type LocalOutcome = { ok: boolean; reason?: string };

export interface LocalRecoveryLike {
  start(): unknown;
  stop(): unknown;
  transcribe(ref: unknown, range: SampleRange, model: string, languages: string[]): Promise<LocalOutcome>;
}

export function makeLocalRecovery(o: { sock: string; callId: string; queue?: number; timeoutMs?: number; heartbeatMs?: number }): { local: LocalRecoveryLike; tape: EventTape } {
  const local = construct<LocalRecoveryLike>(localModule, 'LocalRecovery', {
    socketPath: o.sock, callId: o.callId, buildSha: 'test', queue: o.queue ?? 8, replyTimeoutMs: o.timeoutMs ?? 1000,
    heartbeatMs: o.heartbeatMs ?? 250, reconnectMs: 100, maxLineBytes: 1 << 20,
  });
  const tape = new EventTape();
  tape.attach(local, ['up', 'down', 'final', 'vad', 'refused']);
  return { local, tape };
}

export interface ConsumerLike { start(): unknown; stop(): unknown }
export type ConsumerOptions = { sock: string; callId: string; captureInstance: string | (() => string); transcriptFile: string; consume: (event: unknown, cursor: number) => void;
  voiceEvent?: (lane: string, event: unknown) => void };

/** Main's consumer as main builds it: the live folder holds `transcript.jsonl`; no context terms and no keys in these tests. */
export function makeConsumer(o: ConsumerOptions): ConsumerLike {
  return construct<ConsumerLike>(consumerModule, 'VoiceSourceConsumer', {
    socketPath: o.sock, callId: o.callId, captureInstance: typeof o.captureInstance === 'function' ? o.captureInstance : () => o.captureInstance as string, liveDir: path.dirname(o.transcriptFile),
    maxLineBytes: 1 << 20, reconnectMs: 100, consume: o.consume, ...(o.voiceEvent ? { voiceEvent: o.voiceEvent } : {}),
    context: () => ({ glossary: [], context: { participants: [], meeting_terms: [] } }), keys: async () => ({}),
  });
}

export interface PathLike {
  start(hello: unknown): Promise<unknown>;
  /** the call's current views (a CH-1 `views_changed` carries them as `views`) */
  viewsChanged(views: unknown[]): unknown;
  rawMaps(maps: unknown): unknown;
  markCoverage(kind: 'mic' | 'remote', range: SampleRange, state: CoverageState): unknown;
  retryLane(kind: 'mic' | 'remote'): unknown;
  /** the glossary changed: open sessions get the new keyterms */
  keytermsChanged(): void;
  privacyStop(): void;
  callEnd(lastSamples: { mic?: number; remote?: number }): Promise<unknown>;
  shutdown(): void;
  settled(): Promise<unknown>;
}

export function createSourcePath(options: Record<string, unknown>): PathLike {
  return construct<PathLike>(ownerModule, 'SourcePath', options);
}
