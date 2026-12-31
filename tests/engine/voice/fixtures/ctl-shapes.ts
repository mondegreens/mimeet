// Adapters between the controls-and-product tests and the engine modules they exercise. Names and shapes that
// the interface does not fix sit in this one file, so a change of spelling is one edit here and never one in each test.
import * as routesModule from '../../../../engine/src/voice/route-resolver.ts';
import * as queueModule from '../../../../engine/src/voice/control-queue.ts';
import * as capabilitiesModule from '../../../../engine/src/keys/capabilities.ts';
import * as resolverModule from '../../../../engine/src/voice/source-resolver.ts';
import { DEFAULT_TUNABLES, REASONS, fluxProfile, scribeProfile, sonioxProfile } from '../../../../engine/src/voice/interfaces.ts';
import type { VoiceTunables } from '../../../../engine/src/voice/interfaces.ts';
import { field } from './wait.ts';

export type Dict = Record<string, unknown>;
type AnyFn = (...args: unknown[]) => unknown;

export { REASONS, DEFAULT_TUNABLES, fluxProfile, scribeProfile, sonioxProfile };

function exported(module: object, name: string): unknown {
  const value = (module as Dict)[name];
  if (value === undefined) throw new Error(`the module does not export ${name}`);
  return value;
}
function fn(module: object, name: string): AnyFn {
  const value = exported(module, name);
  if (typeof value !== 'function') throw new Error(`${name} is not a function`);
  return value as AnyFn;
}

// ------------------------------------------------------------------------------------------------------------------ small helpers

export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value as Dict)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

/** True when any own field of the object holds exactly this string (a refusal or resolution names its reason under one of several keys). */
export function carries(value: unknown, code: string): boolean {
  return value !== null && typeof value === 'object' && Object.values(value as Dict).includes(code);
}

/** Every object anywhere inside the value that has all the given keys. */
export function findObjects(value: unknown, keys: readonly string[]): Dict[] {
  const found: Dict[] = [];
  const visit = (node: unknown): void => {
    if (node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    const record = node as Dict;
    if (keys.every((key) => key in record)) found.push(record);
    Object.values(record).forEach(visit);
  };
  visit(value);
  return found;
}

export function hasFunction(value: unknown): boolean {
  if (typeof value === 'function') return true;
  if (value === null || typeof value !== 'object') return false;
  return Object.values(value as Dict).some(hasFunction);
}

// ------------------------------------------------------------------------------------------------------------------------ routes

export const manifestDate = (): string => String(exported(routesModule, 'MANIFEST_DATE'));
export const manifest = (): unknown => exported(routesModule, 'ROUTE_MANIFEST');
export type ParsedTarget = { bcp47: string; base: string; script: string | null; region: string | null };
export const parseTarget = (code: string): ParsedTarget | null => fn(routesModule, 'parseTarget')(code) as ParsedTarget | null;
export type Capability = { status: string; vendor: string | null; evidence: string };
export const recognitionCapability = (provider: string, tag: string): Capability => fn(routesModule, 'recognitionCapability')(provider, tag) as Capability;
export const synthesisRoute = (tag: string): Dict => fn(routesModule, 'synthesisRoute')(tag) as Dict;
export const isSelectable = (status: string): boolean => fn(routesModule, 'isSelectable')(status) as boolean;
export type Option = { bcp47: string; label: string; lanes: string[]; status: string; reason: string | null; manifest_date: string };
export const targetOptionsFrom = (input: { priced: (model: string) => boolean; saved: string[] }): Option[] =>
  fn(routesModule, 'targetOptionsFrom')(input) as Option[];
export const targetOptions = (config: Dict): Option[] => fn(routesModule, 'targetOptions')(config) as Option[];
export const apiConsent = (config: Dict, buildDefault: () => string): boolean => fn(routesModule, 'apiConsent')(config, buildDefault) as boolean;

export type CloudCapability = 'capable' | 'incapable' | 'unknown';
export type Capabilities = { cloud(provider: string, kind: string, tag: string): CloudCapability; localLanguages(): readonly string[] | null };
/** The local recognizer's own list when none is given: what local speech would report live. */
export function manifestCapabilities(localList: (() => readonly string[] | null) = () => null): Capabilities {
  const Constructor = exported(routesModule, 'ManifestCapabilities') as new (provider: () => readonly string[] | null) => Capabilities;
  return new Constructor(localList);
}

/** The route's own synthesis output format, checked for shape only: the manifest decides which one. */
export const OUTPUT_FORMAT = /^pcm_\d+/;

/** The twenty-five languages of the local recognizer's model card. */
export const LOCAL_LANGUAGES: readonly string[] = ['bg', 'hr', 'cs', 'da', 'nl', 'en', 'et', 'fi', 'fr', 'de', 'el', 'hu', 'it', 'lv', 'lt', 'mt',
  'pl', 'pt', 'ro', 'sk', 'sl', 'es', 'sv', 'ru', 'uk'];

export type SourceChoice = { provider: string | null; reason: string };
export function chooseSource(input: { kind: 'mic' | 'remote'; preferred?: string; keys: Dict; languages: string[]; capabilities: Capabilities }): SourceChoice {
  const tunables: VoiceTunables = structuredClone(DEFAULT_TUNABLES);
  if (input.preferred) {
    tunables.speech.remote_primary = input.preferred as 'elevenlabs';
    tunables.speech.mic_primary = input.preferred as 'elevenlabs';
  }
  return fn(resolverModule, 'resolveSource')({ kind: input.kind, tunables, keys: input.keys, languages: input.languages,
    unavailable: new Set<string>(), capabilities: input.capabilities }) as SourceChoice;
}

// --------------------------------------------------------------------------------------------------------------- plan settings

export const readPlanSettings = (config: Dict): { settings: Dict; issues: { key: string; reason: string }[] } =>
  fn(routesModule, 'readPlanSettings')(config) as { settings: Dict; issues: { key: string; reason: string }[] };

/** The names of an economical cost policy, in a saved setting and in the settings read from it. */
export const COST_LIMIT_FIELD = 'limit_usd_per_call_hour';
export const COST_CHANGES_FIELD = 'allowed_optional_changes';
export const OBSERVE = { mode: 'observe', limit_usd_per_call_hour: null, allowed_optional_changes: [] as string[] };

export const DEFAULT_SETTINGS = (): Dict => ({ translator_model: 'claude-sonnet-5-5', translator_effort: 'high', cost_policy: structuredClone(OBSERVE) });

/** ElevenLabs' Default voices, which it withdraws on 31 December 2026 (its help page "What are default voices", read 26 December 2026),
 *  and the older premade ones it already answers with another voice. */
export const WITHDRAWN_VOICES: readonly string[] = [
  'CwhRBWXzGAHq8TQ4Fs17', 'EXAVITQu4vr4xnSDxMaL', 'FGY2WhTYpPnrIDTdsKH5', 'IKne3meq5aSn9XLyUdCD', 'JBFqnCBsd6RMkjVDRZzb', 'N2lVS1w4EtoT3dr4eOWO',
  'SAz9YHcvj6GT2YYXdXww', 'SOYHLrjzK2X1ezoPC6cr', 'TX3LPaxmHKxFdv7VOQHJ', 'Xb7hH8MSUJpSbSDYk0k2', 'XrExE9yKIg1WjnnlVkGX', 'bIHbv24MWmeRgasZH58o',
  'cgSgspJ2msm6clMCkdW9', 'cjVigY5qzO86Huf0OWal', 'iP95p4xoKVk53GoZ742B', 'nPczCjzI2devNBz1zQrb', 'onwK4e9ZLuTAKqWW03F9', 'pFZP5JQG7iQjIQuC4Bku',
  'pqHfZKP75CvOlQylNhV4', 'pNInz6obpgDQGcFmaJgB', '21m00Tcm4TlvDq8ikWAM', 'ErXwobaYiN019PkySvjV',
];
export const STOCK_LOWER_VOICE = 'eGSd0uV8dNQnZuEEX9lu';
export const STOCK_HIGHER_VOICE = 'OZ0L6eISlOejga3XjDFt';

export function tunablesWith(speech: Dict = {}): VoiceTunables {
  const tunables: VoiceTunables = structuredClone(DEFAULT_TUNABLES);
  Object.assign(tunables.speech, speech);
  return tunables;
}

/** Input of the entry point that reads configuration: the person chose the API route unless the config says otherwise. */
export function resolveInput(overrides: Dict = {}): Dict {
  return { lane: 'speak', target: 'de', target_generation: 3, config: { voice_out: { transport: 'api' } }, tunables: tunablesWith(), persisted: null,
    source_view_id: 'view-1', ...overrides };
}

export function planInput(overrides: Dict = {}): Dict {
  return {
    lane: 'speak', target: 'de', voice_plan_id: 'plan-1',
    source_plan: { provider: 'elevenlabs', model: 'scribe_v3_live', view_id: 'mic:processed:s16le:48000',
      commit: { strategy: 'turn_prediction', end_of_turn_threshold: 0.9, vad_silence_threshold_secs: 1.5, safeguard_after_ms: 20000, safeguard_reply_timeout_ms: 5000 } },
    voice: { voice_id: 'voice-test-1', preset: 'own_clone' },
    settings: DEFAULT_SETTINGS(), persisted: null, priced: () => true, api_consent: true,
    ...overrides,
  };
}
/** The builder that takes every input explicitly. */
export const buildVoicePlan = (input: Dict): Dict => fn(routesModule, 'buildVoicePlan')(input) as Dict;
/** The entry point that reads configuration and tunables. */
export const resolveVoicePlan = (input: Dict): Dict => fn(routesModule, 'resolveVoicePlan')(input) as Dict;
export const planOf = (result: Dict): Dict => field(result, 'plan') as Dict;

/** A plan saved by an earlier activation, with values no catalog or setting would produce today. */
export function savedPlan(overrides: Dict = {}): Dict {
  return {
    voice_plan_id: 'plan-saved', lane: 'speak',
    source_plan: { provider: 'soniox', model: 'stt-rt-v6', view_id: 'mic:processed:s16le:48000', commit: { max_endpoint_delay_ms: 500, idle_timeout_ms: 20000 } },
    translation_mode: 'translate', translator_model: 'claude-opus-5-5', translator_profile_id: 'claude-opus-5-5:low',
    synthesis: { endpoint: 'dialogue_ws', model: 'eleven_v4_turbo', voice_id: 'voice-saved-9', preset: 'higher', output_format: 'pcm_24000' },
    target: { bcp47: 'de', script: null, region: null },
    cost_policy: structuredClone(OBSERVE), evidence: { route_status: 'documented', manifest_date: '2026-01-01' },
    ...overrides,
  };
}

// -------------------------------------------------------------------------------------------------------------- control queue

export type Identity = { call_id: string | null; capture_instance: string | null };
export const CALL_1: Identity = { call_id: 'call-1', capture_instance: 'cap-1' };
export const CALL_2: Identity = { call_id: 'call-2', capture_instance: 'cap-1' };
export const CAPTURE_RESTARTED: Identity = { call_id: 'call-1', capture_instance: 'cap-2' };
export const NO_CALL: Identity = { call_id: null, capture_instance: 'cap-1' };
export const NO_CAPTURE: Identity = { call_id: null, capture_instance: null };

/** Both spellings of the command field, because the window path and the wire both exist. */
export const request = (cmd: string, args: Dict = {}): Dict => ({ cmd, name: cmd, args });
export const speak = (target: string): Dict => request('voice_speak', { target });
export const listen = (target: string): Dict => request('voice_listen', { target });
export const own = (): Dict => request('voice_own');
export const off = (lane: 'speak' | 'listen'): Dict => request('voice_off', { lane });
export const press = (): Dict => request('voice_ptt', { on: true });
export const release = (): Dict => request('voice_ptt', { on: false });
export const stop = (): Dict => request('recording_stop');
export const replay = (lane: string, intervalId: string): Dict => request('voice_replay', { lane, interval_id: intervalId });
export const CALL_BOUND_REQUESTS: readonly Dict[] = [speak('de'), listen('de'), own(), off('speak'), press(), replay('speak', 'unit-1')];

type QueueApi = {
  submit(request: Dict, identity: Identity, nowMs: number): Dict;
  ready(): Dict[];
  acknowledge(id: string): Dict | null | undefined;
  connectionLost(): unknown;
  expire(nowMs: number): unknown;
  identityChanged(identity: Identity): unknown;
};
export const QUEUE_TIMEOUT_MS = 6000;
type RealQueue = {
  submit(request: Dict, identity: Identity | null, nowMs: number): Dict;
  ready(): Dict[]; acknowledge(id: string): Dict | null; connectionLost(): void; expire(nowMs: number): Dict[]; identityChanged(identity: Identity): Dict[];
};
/** A resolution as the tests read it: the control's id beside the resolution's own fields. */
const flat = (resolution: Dict): Dict => ({ ...resolution, id: field(resolution, 'control', 'id') });
/** The queue with capture never reached spelled as an identity of nulls; the queue itself takes null for it. A refusal is read under
 *  `result` and every resolution carries its control's id. */
export function makeQueue(options: { timeoutMs?: number; capacity?: number } = {}): QueueApi {
  let counter = 0;
  const Constructor = exported(queueModule, 'VoiceControlQueue') as new (settings: Dict) => RealQueue;
  const queue = new Constructor({ timeoutMs: options.timeoutMs ?? QUEUE_TIMEOUT_MS, capacity: options.capacity ?? 256, newId: () => `id-${++counter}` });
  return {
    submit(request, identity, nowMs) {
      const out = queue.submit({ cmd: request.cmd, args: request.args }, identity.capture_instance === null ? null : identity, nowMs);
      return field(out, 'ok') === true
        ? { ok: true, control: field(out, 'control'), superseded: (field(out, 'superseded') as Dict[]).map(flat) }
        : { ok: false, result: flat(field(out, 'resolution') as Dict) };
    },
    ready: () => queue.ready(),
    acknowledge: (id) => queue.acknowledge(id),
    connectionLost: () => queue.connectionLost(),
    expire: (nowMs) => queue.expire(nowMs).map(flat),
    identityChanged: (identity) => queue.identityChanged(identity).map(flat),
  };
}

export const idOf = (control: unknown): string => String(field(control, 'id') ?? field(control, 'control_id'));
export const cmdOf = (control: unknown): string => String(field(control, 'cmd') ?? field(control, 'name'));

/** The resolutions a call returned: the array itself, or the first array of objects it carries. */
export function resolutionsOf(value: unknown): Dict[] {
  if (Array.isArray(value)) return value as Dict[];
  if (value === null || typeof value !== 'object') return [];
  for (const entry of Object.values(value as Dict)) {
    if (Array.isArray(entry) && entry.every((item) => item !== null && typeof item === 'object')) return entry as Dict[];
  }
  return [];
}

export function accepted(result: Dict): Dict {
  if (field(result, 'ok') !== true) throw new Error(`the control was refused: ${JSON.stringify(result)}`);
  return field(result, 'control') as Dict;
}

// ------------------------------------------------------------------------------------------------------------------ capabilities

export type Present = { anthropic: boolean; elevenlabs: boolean; deepgram: boolean; soniox: boolean; pokee: boolean };
export const NO_KEYS: Present = { anthropic: false, elevenlabs: false, deepgram: false, soniox: false, pokee: false };
export const keys = (...names: (keyof Present)[]): Present => ({ ...NO_KEYS, ...Object.fromEntries(names.map((name) => [name, true])) });
export const can = (feature: string, have: Present): boolean => fn(capabilitiesModule, 'can')(feature, have) as boolean;
export const voiceStages = (have: Present): Dict[] => fn(capabilitiesModule, 'voiceStages')(have) as Dict[];
export const voiceStageList = (): unknown[] => Object.values((capabilitiesModule as unknown as { VOICE_STAGES: Record<string, unknown> }).VOICE_STAGES);
export const voiceReasonText = (reason: string): string => fn(capabilitiesModule, 'voiceReasonText')(reason) as string;
export const reasonWords = (): Dict => exported(capabilitiesModule, 'VOICE_REASON_WORDS') as Dict;
export const reasonPrefixWords = (): Dict => exported(capabilitiesModule, 'VOICE_REASON_PREFIX_WORDS') as Dict;
export function missingKeysOf(stage: Dict): string[] {
  const value = field(stage, 'missing') ?? field(stage, 'missing_keys') ?? field(stage, 'missingKeys');
  if (!Array.isArray(value)) throw new Error(`a stage names no missing keys: ${JSON.stringify(stage)}`);
  return value.map(String);
}

/** Things a person must never read in a reason's words. */
export const LEAKS: readonly [string, RegExp][] = [
  ['a Claude model id', /claude-/i],
  ['an ElevenLabs model id', /eleven_|scribe_v|stt-rt/i],
  ['a price', /\$\s?\d|\bUSD\b|\bcents?\b/i],
  ['an HTTP word or status', /\bHTTP\b|\b(?:400|401|402|403|404|408|409|413|422|429|500|502|503|504)\b/],
  ['a code with an underscore', /[a-z]+_[a-z_]+/],
  ['an internal word', /\b(?:engine|capture|worker|journal|spool|session|socket|cls|setup)\b/i],
  ['the first person', /\bI\b|\bI['’]/],
];

/** What it would take for the words to tell the person they are muted on the call app's own microphone. */
export const MUTED_CLAIMS: readonly RegExp[] = [
  /you(?:'re|’re| are) (?:now )?muted/i,
  /\bmuted (?:in|on|for|from) /i,
  /(?:call|conference|meeting) app (?:can(?:not|'t|’t)|cannot|will not|won't) hear/i,
  /(?:no one|nobody|others) (?:can|will) hear you/i,
];

/** Reasons that carry a vendor detail after a colon, with a detail that must never reach the person. */
export const PREFIXED_REASONS: readonly { prefix: string; reason: string; detail: string }[] = [
  { prefix: 'recognizer_refused:', reason: 'recognizer_refused:invalid_credentials', detail: 'invalid_credentials' },
  { prefix: 'synthesis_refused:', reason: 'synthesis_refused:auth_error', detail: 'auth_error' },
  { prefix: 'return_echo_bypassed:', reason: 'return_echo_bypassed:no_reference', detail: 'no_reference' },
];
