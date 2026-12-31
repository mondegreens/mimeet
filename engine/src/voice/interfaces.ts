// The frozen voice-translation interfaces: every record, message, journal record, file layout, configuration key, reason and bound shared by
// capture, the voice worker, its journal thread, the main engine, the attach child and local speech. Field names are identical in
// the Swift twin (CopilotKit/VoiceInterfaces.swift). A change here is a recorded interface decision, never a silent edit.

import { parseTarget } from './language-tag.ts';

// --------------------------------------------------------------------------------------------------------------------- conventions

/** Nanoseconds of CLOCK_UPTIME_RAW (capture's clock), as a decimal string: uptime nanoseconds pass 2^53 after 104 days. */
export type HostNs = string;
export const PROTOCOL_VERSION = 1;

export type VoiceLane = 'speak' | 'listen';
export type SourceKind = 'mic' | 'remote';
export const LANE_OF_SOURCE: Readonly<Record<SourceKind, VoiceLane>> = { mic: 'speak', remote: 'listen' };
export const SOURCE_OF_LANE: Readonly<Record<VoiceLane, SourceKind>> = { speak: 'mic', listen: 'remote' };

/** Half-open interval of samples, PCM frames, bytes or text units. */
export type SampleRange = { first: number; end_exclusive: number };
export type PCMEncoding = 's16le' | 'f32le';
export type PCMFormat = { sample_rate: number; channels: number; encoding: PCMEncoding };

export class InterfaceError extends Error {
  readonly reason: string;
  constructor(reason: string, detail?: string) { super(detail ? `${reason}: ${detail}` : reason); this.reason = reason; }
}

/** A safe non-negative integer, or a decode error (never clamped). */
export function safeCount(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new InterfaceError('decode_error', field);
  return value;
}
export function parseHostNs(value: HostNs, field = 'host_ns'): bigint {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(value)) throw new InterfaceError('decode_error', field);
  const ns = BigInt(value);
  if (ns > 0xffff_ffff_ffff_ffffn) throw new InterfaceError('decode_error', field);
  return ns;
}
export const formatHostNs = (ns: bigint): HostNs => {
  if (ns < 0n) throw new InterfaceError('decode_error', 'host_ns');
  return ns.toString(10);
};

export function checkRange(range: SampleRange, field = 'range'): SampleRange {
  safeCount(range.first, `${field}.first`); safeCount(range.end_exclusive, `${field}.end_exclusive`);
  if (range.end_exclusive < range.first) throw new InterfaceError('decode_error', field);
  return range;
}
export const rangeLength = (r: SampleRange): number => r.end_exclusive - r.first;
export const rangesOverlap = (a: SampleRange, b: SampleRange): boolean => a.first < b.end_exclusive && b.first < a.end_exclusive;
/** The one conversion to an inclusive interval, for a peer that needs one; an empty range has none. */
export function closedRange(r: SampleRange): { lower: number; upper: number } | null {
  checkRange(r);
  return r.end_exclusive > r.first ? { lower: r.first, upper: r.end_exclusive - 1 } : null;
}

export function bytesPerFrame(format: PCMFormat): number {
  const sample = format.encoding === 's16le' ? 2 : format.encoding === 'f32le' ? 4 : 0;
  if (!sample || !Number.isSafeInteger(format.channels) || format.channels < 1 || !Number.isSafeInteger(format.sample_rate) || format.sample_rate < 1) {
    throw new InterfaceError('format_unsupported', JSON.stringify(format));
  }
  return sample * format.channels;
}
export const samplesToMs = (samples: number, sampleRate: number): number => {
  if (!(sampleRate > 0)) throw new InterfaceError('format_unsupported', `rate ${sampleRate}`);
  return samples * 1000 / sampleRate;
};
export const msToSamples = (ms: number, sampleRate: number): number => {
  if (!(sampleRate > 0)) throw new InterfaceError('format_unsupported', `rate ${sampleRate}`);
  return Math.round(ms * sampleRate / 1000);
};

// -------------------------------------------------------------------------------------------------------------------- text offsets

/** One text unit in all three offset systems; a map built from these never splits a surrogate pair or a combining sequence. */
export type TextOffsets = { utf16: number; scalar: number; grapheme: number };
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
/** Offsets of every grapheme boundary of `text`, the end included. */
export function graphemeBoundaries(text: string): TextOffsets[] {
  const out: TextOffsets[] = [{ utf16: 0, scalar: 0, grapheme: 0 }];
  let scalar = 0, grapheme = 0;
  for (const part of graphemes.segment(text)) {
    scalar += [...part.segment].length; grapheme += 1;
    out.push({ utf16: part.index + part.segment.length, scalar, grapheme });
  }
  return out;
}

// -------------------------------------------------------------------------------------------------------------------- source views

export type RawMap = { view_id: string; sample_rate: number; anchor_sample: number; anchor_ns: HostNs };
export type SourceRef = {
  call_id: string; capture_instance: string; source_kind: SourceKind;
  source_generation: number; capture_epoch: number; processing_generation: number;
  /** "<kind>:<processed|converted>:<encoding>:<rate>"; raw views never reach the worker */
  view_id: string;
  sample_rate: number; format: PCMFormat;
  /** the client rate the master was captured at; a view with another rate is converted */
  capture_rate: number | null;
  /** "<capture_instance>:<capture_epoch>:<kind>" */
  host_anchor_id: string;
  anchor: { sample: number; host_ns: HostNs };
  processing_delay_frames: number;
  resampler_delay_frames: number;
  parent_view_id: string | null;
  raw_map: RawMap | null;
};
export const viewId = (kind: SourceKind, role: 'processed' | 'converted', encoding: PCMEncoding, rate: number): string =>
  `${kind}:${role}:${encoding}:${rate}`;
export const hostAnchorId = (captureInstance: string, captureEpoch: number, kind: SourceKind): string =>
  `${captureInstance}:${captureEpoch}:${kind}`;

/** Validates every field a consumer relies on; a raw view, a zero rate or a missing anchor is refused. */
export function checkSourceRef(ref: SourceRef): SourceRef {
  if (!ref.call_id || !ref.capture_instance || !ref.view_id || !ref.host_anchor_id) throw new InterfaceError('source_view_mismatch', 'identity');
  if (ref.source_kind !== 'mic' && ref.source_kind !== 'remote') throw new InterfaceError('source_view_mismatch', 'source_kind');
  for (const f of ['source_generation', 'capture_epoch', 'processing_generation', 'sample_rate', 'processing_delay_frames', 'resampler_delay_frames'] as const) safeCount(ref[f], f);
  if (ref.view_id.split(':')[1] === 'raw') throw new InterfaceError('source_view_mismatch', 'raw view');
  if (!ref.format || typeof ref.format !== 'object') throw new InterfaceError('decode_error', 'format');
  if (!ref.anchor || typeof ref.anchor !== 'object') throw new InterfaceError('decode_error', 'anchor');
  bytesPerFrame(ref.format);
  if (ref.format.sample_rate !== ref.sample_rate) throw new InterfaceError('source_view_mismatch', 'format rate');
  safeCount(ref.anchor.sample, 'anchor.sample'); parseHostNs(ref.anchor.host_ns, 'anchor.host_ns');
  if (ref.host_anchor_id !== hostAnchorId(ref.capture_instance, ref.capture_epoch, ref.source_kind)) throw new InterfaceError('source_view_mismatch', 'host_anchor_id');
  return ref;
}

// ----------------------------------------------------------------------------------------------------- finals, metadata, admission

export type FinalId = { call_id: string; source_kind: SourceKind; source_generation: number; provider_session: string }
  & ({ provider_segment_index: number; persisted_final_ordinal?: never } | { persisted_final_ordinal: number; provider_segment_index?: never });
/** JSON array [call_id, source_kind, source_generation, provider_session, "segment"|"ordinal", n] */
export type FinalKey = string;
export function finalKey(id: FinalId): FinalKey {
  const hasSegment = id.provider_segment_index !== undefined, hasOrdinal = id.persisted_final_ordinal !== undefined;
  if (hasSegment === hasOrdinal) throw new InterfaceError('decode_error', 'final id needs exactly one of segment index and ordinal');
  if (!id.call_id || !id.provider_session) throw new InterfaceError('decode_error', 'final id identity');
  safeCount(id.source_generation, 'source_generation');
  const n = hasSegment ? safeCount(id.provider_segment_index, 'provider_segment_index') : safeCount(id.persisted_final_ordinal, 'persisted_final_ordinal');
  return JSON.stringify([id.call_id, id.source_kind, id.source_generation, id.provider_session, hasSegment ? 'segment' : 'ordinal', n]);
}
export function parseFinalKey(key: FinalKey): FinalId {
  let parts: unknown;
  try { parts = JSON.parse(key); } catch { throw new InterfaceError('decode_error', 'final key'); }
  if (!Array.isArray(parts) || parts.length !== 6) throw new InterfaceError('decode_error', 'final key');
  const [call_id, source_kind, generation, provider_session, form, n] = parts;
  if (typeof call_id !== 'string' || (source_kind !== 'mic' && source_kind !== 'remote') || typeof provider_session !== 'string') throw new InterfaceError('decode_error', 'final key');
  const base = { call_id, source_kind, source_generation: safeCount(generation, 'source_generation'), provider_session } as const;
  if (form === 'segment') return { ...base, provider_segment_index: safeCount(n, 'segment') };
  if (form === 'ordinal') return { ...base, persisted_final_ordinal: safeCount(n, 'ordinal') };
  throw new InterfaceError('decode_error', 'final key form');
}
export const sourceEventIdOfFinal = (key: FinalKey): string => `final:${key}`;
export const metadataEventId = (key: FinalKey, revision: number): string => `meta:${key}:${safeCount(revision, 'revision')}`;

export type FinalTiming = { state: 'pending' } | { state: 'unknown' } | { state: 'known'; range: SampleRange };
export type FinalLanguage = { state: 'unknown' } | { state: 'known'; bcp47: string; vendor_code: string };
export type RecognizerProvider = 'elevenlabs' | 'soniox' | 'deepgram' | 'local';
export type CommitCause = 'turn_prediction' | 'vad_silence' | 'safeguard' | 'server_auto' | 'endpoint' | 'finalize' | 'drain' | 'local';
export type SourceFinal = {
  id: FinalId; source_event_id: string;
  /** may be "": a health event, never synthesized */
  immutable_text: string;
  source_ref: SourceRef;
  timing: FinalTiming;
  language: FinalLanguage;
  provider: RecognizerProvider;
  owner_id: string;
  commit_cause: CommitCause;
};
export type MetadataWord = { text: string; start_frame: number; end_frame: number; type: 'word' | 'spacing' | 'audio_event';
  speaker_id: string | null; logprob: number | null };
export type MetadataRevision = {
  final: FinalKey; revision: number;
  kind: 'timestamps' | 'diarization' | 'language' | 'speakers_merged';
  words?: MetadataWord[];
  language?: { bcp47: string; vendor_code: string };
  enriched_text?: string;
  /** kind speakers_merged: the provider merged one speaker label into another for this session */
  speakers?: { from: string; to: string };
  received_host_ns: HostNs;
};
export type ContentConflict = { final: FinalKey; revision: number; committed_text: string; enriched_text: string; audible: boolean };
export type AdmissionState = 'admitted' | 'translating' | 'translated' | 'serialized' | 'synthesizing' | 'complete' | 'faulted' | 'cancelled_by_person' | 'unsaid';
export type Admission = {
  admission_id: string; lane: VoiceLane; target_generation: number;
  source_final_ids: FinalKey[]; selected_revision: number;
  route: { kind: 'translate' | 'revoice_same_language' | 'unknown_language_broad'; translator_model: string | null };
  state: AdmissionState;
  unit_ids: string[];
  /** each unit's source text, in unit order, and the source language: a unit restored before its range was journaled is rebuilt
   *  from these, never translated from nothing */
  unit_texts: string[]; source_language: string | null;
};

// -------------------------------------------------------------------------------------------------------------- text, parents, PCM

export type RepresentationSpan = { utf16: SampleRange; grapheme: SampleRange };
export type SpeechRepresentation = {
  target_text: string; speech_text: string;
  source_final_ids: FinalKey[];
  representation_map: { target: RepresentationSpan; speech: RepresentationSpan; kind: 'verbatim' | 'literal' | 'delimiter' | 'script' | 'spoken_form' }[];
  representation_version: number;
};
export type TextRange = { range_id: string; lane: VoiceLane; target_generation: number; admission_id: string;
  final_event_ids: string[]; target_text: string; guarded_speech_text: string; representation_version: number };
export type SynthesisEndpoint = 'dialogue_ws' | 'dialogue_http_stream';
export type Parent = {
  parent_id: string; lane: VoiceLane; attempt: number; output_epoch: number; target_generation: number;
  output_lease: string;
  synthesis: { endpoint: SynthesisEndpoint; model: string; voice_id: string; context_id: string | null };
  ordered_range_ids: string[];
  input: 'open' | 'closed' | 'faulted';
  generation: 'active' | 'complete' | 'failed';
  format: PCMFormat;
};
/** JSON array [call_id, lane, parent_id, attempt, output_epoch] */
export type ParentKey = string;
export function parentKey(callId: string, lane: VoiceLane, parentId: string, attempt: number, outputEpoch: number): ParentKey {
  if (!callId || !parentId) throw new InterfaceError('decode_error', 'parent key identity');
  return JSON.stringify([callId, lane, parentId, safeCount(attempt, 'attempt'), safeCount(outputEpoch, 'output_epoch')]);
}
export type PCMBlock = {
  call_id: string; lane: VoiceLane; parent_id: string; attempt: number; output_epoch: number; target_generation: number;
  first_frame: number; frame_count: number;
  page_id: string; file: string;
  byte_offset: number; byte_count: number;
  format: PCMFormat; predecessor_first_frame: number | null;
  written: true;
};

// --------------------------------------------------------------------------------------------------------------- playback evidence

export type ProgressCounters = {
  written_through: number; durable_through: number; queued_through: number; device_accepted_through: number; rendered_through: number;
};
export type FenceKind = 'none' | 'cancel' | 'graph_rebuild' | 'privacy_stop' | 'call_end' | 'device_retired' | 'capture_exit' | 'previous_capture_exited';
export type PlaybackReceipt = {
  receipt_id: string; call_id: string; capture_instance: string; lane: VoiceLane;
  parent_key: ParentKey; parent_id: string; attempt: number; output_epoch: number;
  kind: 'progress' | 'terminal';
  counters: ProgressCounters;
  discarded: SampleRange | null;
  uncertain: SampleRange | null;
  fence: { kind: FenceKind; complete: boolean };
  origin_capture_instance: string;
  post_effect_frames_rendered: number | null;
  failure: string | null;
  host_ns: HostNs;
};

// ----------------------------------------------------------------------------------------------- controls, cuts, command intervals

export type SourceCut = { lane: VoiceLane; target_generation: number; source_kind: SourceKind;
  capture_epoch: number; processing_generation: number;
  cut_sample: number;
  host_ns: HostNs; requested_target: string; control_id: string };
export type CommandInterval = { command_generation: number; call_id: string; source_kind: 'mic';
  capture_epoch: number; first: number; end_exclusive: number | null;
  start_host_ns: HostNs; end_host_ns: HostNs | null };
export type ListenSelector = 'ORIGINAL' | 'PREPARING' | 'INTERPRETED' | 'RECOVERING';
export type ArbiterState = 'OWN' | 'TRANSLATED' | 'STOPPED';

// ------------------------------------------------------------------------------------------------------------------ voice snapshot

export type RouteStatus = 'documented' | 'metadata_eligible' | 'access_confirmed' | 'quality_observed' | 'catalog_conflict'
  | 'unavailable' | 'not_established' | 'price_unknown';
export type TargetOption = { bcp47: string; label: string; lanes: VoiceLane[]; status: RouteStatus; reason: string | null; manifest_date: string };
export type SourceHealth = 'ok' | 'degraded' | 'gap' | 'down';
export type LaneBacklog = { unsynthesized_ms: number; unsynthesized_chars: number; unrendered_ms: number; delayed: boolean };
export type LaneCounts = { said: number; unsaid: number; uncertain: number; cancelled_by_person: number };
export type LaneTiming = { first_pcm_ms: number | null; complete_pcm_ms: number | null; first_render_ms: number | null };
export type LaneFault = { reason: string; since_host_ns: HostNs };
export type LaneSnapshot = {
  lane: VoiceLane; requested_target: string | null; audible_target: string | null; target_generation: number;
  state: 'own' | 'off' | 'preparing' | 'translating' | 'recovering' | 'suspended' | 'faulted';
  selector?: ListenSelector;
  arbiter?: ArbiterState;
  pending: { control_id: string; target: string; expires_host_ns: HostNs } | null;
  cut: SourceCut | null;
  backlog: LaneBacklog;
  voice: { voice_id: string; preset: 'higher' | 'lower' | 'auto' | 'own_clone'; model: string };
  translator_model: string | null;
  source: { provider: string; owner_id: string; capture_epoch: number; health: SourceHealth };
  faults: LaneFault[];
  counts: LaneCounts;
  timing: LaneTiming;
};
export type VoiceSnapshot = {
  call_id: string | null; capture_instance: string; state_revision: number; last_control_seq: number;
  recording: 'on' | 'off';
  worker: { state: 'absent' | 'starting' | 'ready' | 'restarting' | 'draining' | 'stopped'; worker_instance: string | null; reason: string | null };
  speak: LaneSnapshot; listen: LaneSnapshot;
  uplink: { status: 'processed' | 'unavailable' | 'not_blackhole'; reason: string | null };
  headphones: { state: 'present' | 'lost' | 'unknown'; uid: string | null; route_confidence: 'observed' | 'declared' | 'unknown' };
  command: { held: boolean; command_generation: number };
  targets: TargetOption[];
  conference_input_silent: boolean;
};

// ------------------------------------------------------------------------------------------------------------- recognizer profiles

export type ScribeCommitProfile = { strategy: 'turn_prediction'; end_of_turn_threshold: number; vad_silence_threshold_secs: number;
  safeguard_after_ms: number; safeguard_reply_timeout_ms: number };
export type SonioxCommitProfile = { max_endpoint_delay_ms: number; idle_timeout_ms: number };
export type FluxCommitProfile = { eot_threshold: number; eot_timeout_ms: number };
export type CommitProfile = ScribeCommitProfile | SonioxCommitProfile | FluxCommitProfile;
/** Observe has no limit and declares no changes; economical has a positive limit per call hour and the changes the person declared. */
export type CostPolicy = { mode: 'observe' | 'economical'; limit_usd_per_call_hour: number | null; allowed_optional_changes: string[] };
export type VoicePlan = {
  voice_plan_id: string; lane: VoiceLane;
  source_plan: { provider: Exclude<RecognizerProvider, 'local'>; model: string; view_id: string; commit: CommitProfile };
  translation_mode: 'translate' | 'revoice';
  translator_model: string; translator_profile_id: string;
  synthesis: { endpoint: SynthesisEndpoint; model: string; voice_id: string; preset: 'higher' | 'lower' | 'auto' | 'own_clone'; output_format: string };
  target: { bcp47: string; script: string | null; region: string | null };
  cost_policy: CostPolicy;
  evidence: { route_status: RouteStatus; manifest_date: string };
};

// ---------------------------------------------------------------------------------------------------------- capture ↔ voice worker

export type Envelope = { v: typeof PROTOCOL_VERSION; type: string; call_id: string; capture_instance: string; worker_instance: string | null; seq: number };
export type Reply = { type: 'reply'; request_id: string; ok: true; value?: unknown } | { type: 'reply'; request_id: string; ok: false; error: string; detail?: string };
export type SourceStart = { source_generation: number; capture_epoch: number; processing_generation: number; view: SourceRef;
  start_sample: number; start_host_ns: HostNs };
export type LaneDesired = { mode: 'own' | 'off' | 'translate'; target: string | null; target_generation: number; cut: SourceCut | null; voice_plan_id: string | null };
export type ParentInventory = { parent_key: ParentKey; counters: ProgressCounters;
  pages: { page_id: string; file: string; first_frame: number; byte_count: number }[];
  state: 'queued' | 'rendering' | 'fenced' | 'released' };
export type CaptureHello = {
  request_id: string;
  sources: { mic?: SourceStart; remote?: SourceStart };
  views: SourceRef[];
  lanes: { speak: LaneDesired; listen: LaneDesired };
  inventory: { complete: true; parents: ParentInventory[] };
  receipts: PlaybackReceipt[];
  command_intervals: CommandInterval[];
  privacy_stopped: boolean;
  call_ended: boolean;
};
export type LaneRestore = { target_generation: number; next_unit_ordinal: number; quarantined_parents: ParentKey[]; retry_eligible: ParentKey[] };
export type CaptureHelloReply = { worker_instance: string; journal_ready: boolean; targets: TargetOption[]; restored: { speak: LaneRestore; listen: LaneRestore } };
export type WorkerHello = { worker_instance: string; pid: number; protocol: 1; call_id: string };
export type Discontinuity = { source_kind: SourceKind; processing_generation: number; at_sample: number };
export type CancelResult = { parent_key: ParentKey; fenced_at_frame: number; irrevocable_frames: number; effect_state_revoked: boolean;
  status: 'zero_output' | 'partial' | 'unknown' };
export type CaptureFaultScope = 'speak' | 'listen' | 'source_mic' | 'source_remote' | 'capture';

export type CaptureToWorker =
  | { type: 'capture_hello' } & CaptureHello
  /** host_ns: capture's clock when the heartbeat was sent, so the worker can map its own clock onto capture's: the two
   *  processes' clocks differ by the Mac's sleep time */
  | { type: 'heartbeat'; raw_maps: { mic?: RawMap | null; remote?: RawMap | null }; views_revision: number; host_ns: HostNs }
  | { type: 'views_changed'; request_id: string; views: SourceRef[]; discontinuity: Discontinuity[] }
  | { type: 'lane_prepare'; request_id: string; control_id: string; lane: VoiceLane; target: string; target_generation: number; voice_plan: VoicePlan | null }
  | { type: 'lane_commit'; request_id: string; control_id: string; cut: SourceCut }
  | { type: 'lane_abort'; request_id: string; control_id: string; lane: VoiceLane; reason: string }
  | { type: 'lane_stop'; request_id: string; control_id: string; lane: VoiceLane; mode: 'own' | 'off'; at_block: number }
  | { type: 'command_interval'; request_id: string; interval: CommandInterval }
  | { type: 'progress'; receipt: PlaybackReceipt }
  | { type: 'receipt'; request_id: string; receipt: PlaybackReceipt }
  | { type: 'cancel_status_reply'; request_id: string; parent_key: ParentKey; result: CancelResult }
  | { type: 'device_route'; request_id: string; lane: VoiceLane; output_epoch: number; state: 'ready' | 'lost' | 'migrating'; uid: string; format: PCMFormat; latency_frames: number }
  /** `parent_key`: the parent one of whose blocks capture refused, and the frames of it capture had accepted before */
  | { type: 'capture_fault'; scope: CaptureFaultScope; reason: string; parent_key?: ParentKey; accepted_frames?: number }
  | { type: 'privacy_stop'; request_id: string }
  | { type: 'call_end'; request_id: string; last_samples: { mic?: number; remote?: number } }
  /** a person-requested replay of an exposed interval, forwarded by capture; the worker answers with a new unit or lane status */
  | { type: 'replay_request'; lane: VoiceLane; interval_id: string; command_generation: number }
  | { type: 'source_pin_result'; pin_id: string; ok: boolean; reason?: string }
  | { type: 'shutdown'; request_id: string; reason: string };

export type SourceDrainResult = { source_kind: SourceKind; drained: 'complete' | 'timeout' | 'failed'; last_final?: FinalKey };
export type LaneStatusPayload = { lane: VoiceLane; backlog: LaneBacklog; source_health: SourceHealth; counts: LaneCounts; timing: LaneTiming; faults: LaneFault[] };
export type WorkerToCapture =
  | { type: 'worker_hello' } & WorkerHello
  | { type: 'heartbeat' }
  | { type: 'lane_ready'; control_id: string; lane: VoiceLane; target_generation: number; first_unit_ready: boolean }
  | { type: 'lane_prepare_failed'; control_id: string; lane: VoiceLane; reason: string; detail?: string }
  /** `speed`: how fast this parent is played; its first block decides for the whole parent */
  | { type: 'pcm_block'; block: PCMBlock; speed?: number }
  | { type: 'parent_end'; parent_key: ParentKey; final_frame_count: number; generation: 'complete' | 'failed'; reason?: string }
  | { type: 'cancel_status'; request_id: string; parent_key: ParentKey; reason: string }
  | { type: 'cancel_lane'; lane: VoiceLane; target_generation: number; reason: string; cancelled_parents: ParentKey[] }
  /** the lane's voice stops at the next gap between words and goes on by itself after `hold_ms`, or later when it is held again; 0 lets it go on at once */
  | { type: 'hold_voice'; lane: VoiceLane; hold_ms: number }
  | { type: 'lower_voice'; lane: VoiceLane; lower_ms: number }
  | { type: 'lane_status' } & LaneStatusPayload
  | { type: 'lane_fault'; lane: VoiceLane; reason: string; unit_ids?: string[]; interval?: SampleRange }
  | { type: 'pcm_checkpoint_ack'; parent_key: ParentKey; durable_through: number }
  | { type: 'receipt_ack'; receipt_id: string }
  | { type: 'call_end_complete'; sources: SourceDrainResult[] }
  /** keep processed frames [from_sample, to_sample) of a source until unpinned (a recovery read); capture never evicts them */
  | { type: 'source_pin'; pin_id: string; kind: SourceKind; from_sample: number; to_sample: number }
  | { type: 'source_unpin'; pin_id: string }
  | Reply;

// ------------------------------------------------------------------------------------------------------ main engine ↔ voice worker

export type GlossaryEntry = { term: string; script?: string; note?: string };
/** `meeting_terms`: words of the meeting's title, for the recognizers only: the translator translates them like any other.
 *  `goal`: the prepared meeting's goal, given to Soniox as general context (empty or absent when the meeting has none). */
export type SourceContext = { participants: string[]; meeting_terms: string[]; goal?: string };
export type ProviderName = 'elevenlabs' | 'soniox' | 'deepgram' | 'anthropic';
export type UsageRecord = {
  usage_id: string; idempotency_key: string;
  call_id: string; lane: VoiceLane | null; provider: ProviderName;
  model: string; endpoint: string; voice_id: string | null;
  kind: 'recognition' | 'keyterms' | 'translation' | 'serialization' | 'synthesis' | 'command_recognition';
  role: 'primary' | 'standby' | 'overlap' | 'reconnect' | 'dedicated_voice' | 'retry' | 'cancelled' | 'command';
  quantity: number;
  unit: 'billable_samples' | 'audio_seconds' | 'input_tokens' | 'output_tokens' | 'cache_write_tokens' | 'cache_read_tokens' | 'characters' | 'audio_tokens' | 'text_tokens';
  sample_rate?: number;
  cumulative_watermark: number;
  exact: boolean; price_version: string | null;
  connected_ms?: number;
};
export type SourceEventPayload =
  | { kind: 'final'; source_event_id: string; final: SourceFinal }
  | { kind: 'metadata'; source_event_id: string; revision: MetadataRevision }
  | { kind: 'conflict'; source_event_id: string; conflict: ContentConflict }
  | { kind: 'gap'; source_event_id: string; source_kind: SourceKind; interval: SampleRange; reason: string }
  | { kind: 'handoff'; source_event_id: string; source_kind: SourceKind; from_owner: string; to_owner: string; boundary_sample: number }
  | { kind: 'correction_interval'; source_event_id: string; source_kind: SourceKind; interval: SampleRange; reason: string; final_ids?: FinalKey[] }
  | { kind: 'unsaid'; source_event_id: string; lane: VoiceLane; admission_id: string; final_ids: FinalKey[]; reason: string; state: DispositionState }
  | { kind: 'usage'; source_event_id: string; usage: UsageRecord };
export type VoiceEventPayload =
  | { type: 'partial'; source_kind: SourceKind; text: string; language: string | null }
  | { type: 'translation_done' | 'translation_unresolved' | 'synthesis_started' | 'first_pcm' | 'parent_complete' | 'unit_timing' | 'replayed' | 'notice'
      | 'playback_fenced' | 'lane_backlog' | 'recovery_uncertain' | 'source_health'; [field: string]: unknown };
export type MainToWorker =
  | { type: 'main_hello'; request_id: string; consumer: 'main'; after_cursor: number }
  | { type: 'consumer_ack'; cursor: number }
  | { type: 'source_context'; glossary: GlossaryEntry[]; context: SourceContext }
  | { type: 'keys_reply'; request_id: string; keys: Partial<Record<ProviderName, string>> };
export type WorkerToMain =
  | { type: 'keys_request'; request_id: string; vendors: ProviderName[] }
  | { type: 'source_event'; cursor: number; event: SourceEventPayload }
  | { type: 'voice_event'; lane: VoiceLane; event: VoiceEventPayload }
  | { type: 'replay_page_end'; through_cursor: number; more: boolean }
  | Reply;

// --------------------------------------------------------------------------------------------------- voice worker ↔ journal thread

export type JournalLane = 'speak' | 'listen' | 'shared' | 'terminal';
export type JournalKind = 'source_final' | 'metadata' | 'conflict' | 'gap' | 'admission' | 'target_range' | 'output_lease'
  | 'progress' | 'disposition' | 'usage' | 'cut' | 'context';
export type JournalRecord = { key: string; lane: JournalLane; kind: JournalKind; payload: unknown };
export type JournalOperation =
  | { op: 'commit'; records: JournalRecord[] }
  | { op: 'snapshot'; key: string; lane: JournalLane; expected_revision: number; payload: unknown }
  | { op: 'read_snapshot'; key: string }
  | { op: 'record'; key: string }
  | { op: 'replay'; after: number; limit: number; kinds?: JournalKind[] }
  | { op: 'consumer_ack'; consumer: string; cursor: number }
  | { op: 'consumer_cursor'; consumer: string }
  | { op: 'close' };
export type JournalRequest = { id: number; lane: JournalLane; command: JournalOperation };
export type JournalReply = { id: number; ok: true; value: unknown } | { id: number; ok: false; error: string };
export type JournalThreadNotice = { ready: true } | { fatal: string };
export type JournalEvent = { cursor: number; key: string; lane: JournalLane; kind: JournalKind; payload: unknown };
export type JournalSnapshot = { key: string; lane: JournalLane; revision: number; payload: unknown };
/** The worker-side client of the journal thread: one method per journal operation, same names, same rules. */
export interface JournalPort {
  commit(lane: JournalLane, records: JournalRecord[]): Promise<number[]>;
  snapshot(key: string, lane: JournalLane, expectedRevision: number, payload: unknown): Promise<number>;
  readSnapshot(key: string): Promise<JournalSnapshot | null>;
  record(key: string): Promise<JournalEvent | null>;
  replay(after: number, limit: number, kinds?: JournalKind[]): Promise<JournalEvent[]>;
  consumerAck(consumer: string, cursor: number): Promise<void>;
  consumerCursor(consumer: string): Promise<number>;
}

export type CoverageState = 'captured' | 'submitted' | 'committed' | 'alignment_pending' | 'admitted' | 'conflicting' | 'leased' | 'rendered' | 'uncertain';
export const journalKeys = {
  final: (key: FinalKey) => `final:${key}`,
  metadata: (key: FinalKey, revision: number) => `meta:${key}:${revision}`,
  conflict: (key: FinalKey, revision: number) => `conflict:${key}:${revision}`,
  gap: (kind: SourceKind, epoch: number, r: SampleRange, reason: string) => `gap:${kind}:${epoch}:${r.first}:${r.end_exclusive}:${reason}`,
  handoff: (kind: SourceKind, epoch: number, boundary: number, toOwner: string) => `handoff:${kind}:${epoch}:${boundary}:${toOwner}`,
  /** one record per corrected final: the final's key makes two corrections of one interval distinct */
  correction: (kind: SourceKind, epoch: number, r: SampleRange, final: FinalKey) => `correction:${kind}:${epoch}:${r.first}:${r.end_exclusive}:${final}`,
  cut: (lane: VoiceLane, targetGeneration: number) => `cut:${lane}:${targetGeneration}`,
  admission: (lane: VoiceLane, admissionId: string) => `admission:${lane}:${admissionId}`,
  range: (lane: VoiceLane, rangeId: string) => `range:${lane}:${rangeId}`,
  lease: (parent: ParentKey) => `lease:${parent}`,
  append: (parent: ParentKey, rangeId: string) => `append:${parent}:${rangeId}`,
  progress: (receiptId: string) => `progress:${receiptId}`,
  disposition: (lane: VoiceLane, unitId: string, state: string) => `disposition:${lane}:${unitId}:${state}`,
  usage: (usageId: string) => `usage:${usageId}`,
  context: (revision: number) => `context:${revision}`,
} as const;
export const snapshotKeys = {
  lane: (lane: VoiceLane) => `lane:${lane}`,
  coverage: (kind: SourceKind) => `coverage:${kind}`,
  cursor: (kind: SourceKind, ownerId: string) => `cursor:${kind}:${ownerId}`,
  ordinal: (kind: SourceKind, providerSession: string) => `ordinal:${kind}:${providerSession}`,
  pending: (lane: VoiceLane, key: FinalKey) => `pending:${lane}:${key}`,
  parent: (parent: ParentKey) => `parent:${parent}`,
  scribe: (kind: SourceKind, providerSession: string) => `scribe:${kind}:${providerSession}`,
  soniox: (kind: SourceKind, stream: string) => `soniox:${kind}:${stream}`,
} as const;
export type CoverageSnapshot = { capture_epoch: number; view_id: string; intervals: { range: SampleRange; state: CoverageState }[] };
export type CursorSnapshot = { capture_epoch: number; view_id: string; sample: number; host_ns: HostNs };
export type ScribeSnapshot = { last_commit_host_ns: HostNs | null; outstanding_safeguard: boolean; commits_seen: number };
export type DispositionState = 'said' | 'unsaid' | 'partial' | 'uncertain' | 'cancelled_by_person' | 'faulted';

// ------------------------------------------------------------------------------------------------- capture ↔ attach child ↔ window

export type VoiceControlCommand = 'voice_status' | 'voice_speak' | 'voice_listen' | 'voice_own' | 'voice_off' | 'voice_ptt' | 'voice_live_volume'
  | 'voice_replay' | 'recording_stop';
export type VoiceControlCmd = { v: 1; type: 'cmd'; id: string; cmd: VoiceControlCommand; args: Record<string, unknown>;
  expected_call_id: string | null; expected_capture_instance: string | null; control_seq: number };
export type VoiceControlAck = { v: 1; type: 'ack'; id: string; ok: boolean; err: string | null; state_revision: number };
export type VoiceControlEnvelope = { v: 1; type: 'voice_control'; call_id: string | null; capture_instance: string; state_revision: number;
  last_control_seq: number; payload: VoiceSnapshot };

// ----------------------------------------------------------------------------------------------------- voice worker ↔ local speech

export type LocalHello = { proto: 1; pid: number; build_sha: string; role: 'voice_worker'; epoch: 0; call_id: string };
export type LocalWord = { text: string; first: number; end_exclusive: number };
export type LocalToWorker =
  | { type: 'asr_final'; source_ref: SourceRef; job_id: string; words: LocalWord[]; range: SampleRange; model: string; language: string | null }
  | { type: 'vad'; source_ref: SourceRef; range: SampleRange; speech: boolean }
  | { type: 'transcribe_result'; id: string; source_ref: SourceRef; words: LocalWord[]; range: SampleRange; rtf: number }
  | { type: 'err'; id: string; err: 'bad_view' | 'language_unsupported' | 'span_evicted' | 'busy' | string };
export type TranscribeSpan = { type: 'transcribe_span'; id: string; source_ref: SourceRef; range: SampleRange; model: string; languages: string[] };
/** Local speech's answer to the worker's hello: its model, the languages that model reads, and the configuration keys it read with an
 *  invalid value (the default applies; both lanes show it). */
export type LocalSpeechHello = { type: 'hello'; model: string; languages: string[]; issues?: string[] };
/** Every worker message to local speech carries the protocol version; the hello and `views_changed` carry the converted local views. */
export type WorkerToLocal =
  | ({ v: 1; type: 'hello' } & LocalHello & { views: SourceRef[] })
  | { v: 1; type: 'views_changed'; views: SourceRef[] }
  | { v: 1; type: 'heartbeat' }
  | ({ v: 1 } & TranscribeSpan);

// --------------------------------------------------------------------------------------------------------------------------- files

export const RING_HEADER_BYTES = 4096;
export const RING_MAGIC = 'MCRG';
export const RING_OFFSETS = {
  magic: 0, version: 4, source_kind: 6, sample_rate: 8, encoding: 12, capacity_frames: 16, capture_epoch: 24, epoch_start_host_ns: 32,
  source_generation: 40, seq: 48, write_index: 56, anchor_sample: 64, anchor_host_ns: 72, state: 80, enabled: 84, overruns: 88,
  io_cycles: 96, last_io_host_ns: 104, processing_delay_ns: 112, converter_leading_frames: 120, processing_generation: 128,
  capture_rate: 136, channels: 140, command_mask_generation: 144, discontinuity_index: 152,
} as const;
export type RingState = 'idle' | 'capturing' | 'rebuilding' | 'off';
export const RING_STATES: readonly RingState[] = ['idle', 'capturing', 'rebuilding', 'off'];
export const RING_ENCODINGS: Readonly<Record<number, PCMEncoding>> = { 1: 's16le', 2: 'f32le' };
export const ringPaths = {
  master: (mc: string, kind: SourceKind) => `${mc}/run/voice-master/${kind}.ring`,
  /** The 16 kHz local view keeps the name main, local speech and the practice reader already open. */
  localView: (mc: string, kind: SourceKind) => `${mc}/run/voice-source/${kind}.ring`,
  converted: (mc: string, kind: SourceKind, rate: number) => `${mc}/run/voice-source/${kind}-${rate}.ring`,
} as const;
/** A call's key in its socket name. A unix socket path holds at most 104 bytes and the data folder alone takes about 60, so the
 *  socket carries the last 12 characters of the call id (the random tail of a UUIDv7), not the whole id. */
export const callSocketKey = (callId: string): string => callId.replace(/-/g, '').slice(-12);
export const callPaths = {
  workerSocket: (mc: string, callId: string) => `${mc}/run/vw-${callSocketKey(callId)}.sock`,
  callDir: (mc: string, callId: string) => `${mc}/run/voice-${callId}`,
  journal: (mc: string, callId: string) => `${mc}/run/voice-${callId}/live/voice-journal.sqlite`,
  spool: (mc: string, callId: string, lane: VoiceLane) => `${mc}/run/voice-${callId}/live/voice-pcm/${lane}`,
  receipts: (mc: string, callId: string) => `${mc}/run/voice-${callId}/live/capture-receipts.json`,
  voiceState: (mc: string, callId: string) => `${mc}/run/voice-${callId}/live/capture-voice-state.json`,
  workerLog: (mc: string, callId: string) => `${mc}/run/voice-worker-${callId}.log`,
} as const;

// ------------------------------------------------------------------------------------------------------------------------- reasons

export const REASONS = [
  'protocol_version', 'stale_identity', 'stale_call', 'stale_generation', 'decode_error', 'line_too_long', 'queue_full', 'main_is_read_only',
  'worker_start_timeout', 'worker_lost', 'worker_restart_limit', 'capture_authority_lost', 'journal_unavailable', 'journal_mailbox_full',
  'journal_identity_conflict', 'journal_revision_conflict', 'journal_lane_full', 'journal_timeout',
  'key_missing', 'key_read_timeout', 'api_route_not_selected', 'route_unavailable', 'price_unknown',
  'source_not_acknowledged', 'source_epoch_changed', 'source_gap', 'source_view_mismatch', 'recognizer_down', 'commit_safeguard_unavailable',
  'drain_timeout', 'call_end_drain_timeout', 'reconnect_failed', 'retention_exhausted', 'rotation_due', 'local_language_unsupported',
  'pending_bound_reached',
  'translation_unresolved', 'translation_truncated', 'translation_refused', 'translation_invalid', 'translation_timeout', 'literal_check_failed',
  'synthesis_protocol_error', 'synthesis_timeout', 'format_unsupported', 'pcm_conflict', 'pcm_file_unavailable', 'pcm_file_short_read',
  'spool_full', 'spool_write_failed', 'generation_exceeds_reservation',
  'device_lost', 'route_changed', 'vpio_failed', 'bridge_underflow', 'bridge_overflow', 'uplink_unavailable', 'headphones_needed', 'call_app_unknown',
  'tap_failed', 'unmute_failed',
  'receipt_outbox_full', 'effect_underrun',
  'already_in_target', 'prepare_superseded', 'prepare_timeout', 'target_unsupported', 'control_expired', 'capture_unavailable', 'replay_unavailable',
  'config_value_invalid',
] as const;
export type Reason = typeof REASONS[number];
/** Reasons that carry a vendor or local detail after a colon. */
export const recognizerRefused = (vendorErrorType: string): string => `recognizer_refused:${vendorErrorType}`;
export const synthesisRefused = (code: string): string => `synthesis_refused:${code}`;
const ERROR_CODE = /^[a-z][a-z0-9_]{1,63}$/;
/** The name of a voice-service error: a numeric `code` is only the socket's close number, and the kind of error is then in `error`. */
export const vendorErrorCode = (...candidates: unknown[]): string | null =>
  candidates.find((c): c is string => typeof c === 'string' && ERROR_CODE.test(c)) ?? null;
export const returnEchoBypassed = (why: string): string => `return_echo_bypassed:${why}`;

// -------------------------------------------------------------------------------------------------------- configuration and bounds

export type VoiceTunables = {
  ipc: { max_line_bytes: number; peer_output_queue_bytes: number; unfinished_lines: number };
  capture: { worker_connect_retry_ms: number; worker_start_timeout_ms: number; worker_reply_timeout_ms: number;
    worker_restart_backoff_ms: number; worker_restart_backoff_max_ms: number; worker_restarts_per_call: number;
    prepare_ack_ms: number; control_timeout_ms: number; control_reply_cache: number; snapshot_rate_hz: number;
    receipts_max: number; command_interval_history: number; ring_seconds: number };
  worker: { capture_authority_timeout_ms: number; call_end_drain_ms: number; journal_shutdown_ms: number };
  journal: { total_bytes: number; lane_bytes: Record<JournalLane, number>; record_bytes: number; transaction_bytes: number;
    transaction_records: number; mailbox_requests: number; mailbox_bytes: number; reply_timeout_ms: number };
  spool: { page_bytes: number; disk_bytes_per_lane: number; memory_bytes_per_lane: number; device_queue_ms: number;
    checkpoint_ms: number; checkpoint_bytes: number };
  voice: { prebuffer_ms: number; flush_deadline_ms: number; context_keepalive_ms: number; contexts_per_lane: number;
    contexts_per_connection: number;
    /** parents of a lane not yet settled: below capture's sixteen queue slots, two of which may still be emptying */
    unplayed_parents_per_lane: number; translator_job_scalars: number;
    /** characters of the talk before a phrase, source and translation together, that the translator is told */
    translator_memory_scalars: number;
    translator_jobs_per_lane: number; translator_retries: number;
    translator_timeout_ms: number;
    /** a translation with no first word, and a voice with no sound after its text was flushed, have stalled after this long */
    translator_first_token_ms: number;
    /** a translation that has written nothing by then is asked for a second time, and the first to write is used */
    translator_second_ask_ms: number;
    /** open text that stood still this long gets its translation prepared before the phrase is final */
    translate_ahead_ms: number;
    /** new settled words of a phrase that are translated and said while it goes on; 0: nothing is said before it has ended */
    along_words: number;
    /** how long the recognizer must have left those words unchanged */
    along_settled_ms: number;
    /** how long the lane waits for the check of what was said that way, before it goes on without a correction */
    along_correction_ms: number;
    /** the voice keeps the speaker's pace, sped up by this much at most: above 1.2 it is heard as a sped-up voice */
    pace_max: number;
    output_deadline_ms: number; retry_attempts: number; status_rate_hz: number; passing_fault_ms: number };
  source: { wire_replay_ms: number; pending_finals: number; pending_metadata: number; pressure_retries: number;
    metadata_wait_ms: number; final_tail_ms: number;
    /** a phrase still open after this long is ended at the next pause that completes a piece of it */
    piece_after_ms: number;
    /** audio a live session was sent this long ago and answered with no text holds no words: it is finished */
    silence_settled_ms: number; progress_deadline_ms: number; unanswered_speech_ms: number; network_deadline_ms: number; reconnect_backoff_ms: number;
    reconnect_backoff_max_ms: number; open_timeout_ms: number; drain_timeout_ms: number;
    soniox_stream_cap_ms: number; rotation_margin_ms: number; quiet_boundary_ms: number;
    glossary_terms: number; glossary_chars: number; local_heartbeat_ms: number; local_queue: number; local_model: string; clock_jump_tolerance_ms: number;
    /** a new session's retained backlog is sent at most this many times faster than real time */
    backlog_speed: number };
  speech: {
    remote_primary: Exclude<RecognizerProvider, 'local'>; mic_primary: Exclude<RecognizerProvider, 'local'>;
    /** the call's expected languages as full tags; empty in an open-language call */
    languages: string[];
    scribe: { end_of_turn_threshold: number; vad_silence_threshold_secs: number; safeguard_after_ms: number; safeguard_reply_timeout_ms: number };
    soniox: { max_endpoint_delay_ms: number; idle_timeout_ms: number };
    flux: { eot_threshold: number; eot_timeout_ms: number };
    urls: { elevenlabs: string; soniox: string; deepgram: string };
  };
  bridge: { lead_min_ms: number; fifo_ms: number; reserve_ms: number };
  aec: { reference_ring_s: number; filters: number };
};
const MiB = 1024 * 1024;
export const DEFAULT_TUNABLES: VoiceTunables = {
  ipc: { max_line_bytes: MiB, peer_output_queue_bytes: 4 * MiB, unfinished_lines: 256 },
  capture: { worker_connect_retry_ms: 100, worker_start_timeout_ms: 5000, worker_reply_timeout_ms: 2000, worker_restart_backoff_ms: 1000,
    worker_restart_backoff_max_ms: 8000, worker_restarts_per_call: 20, prepare_ack_ms: 200, control_timeout_ms: 6000, control_reply_cache: 256,
    snapshot_rate_hz: 20, receipts_max: 256, command_interval_history: 64, ring_seconds: 900 },
  worker: { capture_authority_timeout_ms: 1500, call_end_drain_ms: 5000, journal_shutdown_ms: 2000 },
  journal: { total_bytes: 64 * MiB, lane_bytes: { speak: 24 * MiB, listen: 24 * MiB, shared: 8 * MiB, terminal: 8 * MiB }, record_bytes: 256 * 1024,
    transaction_bytes: MiB, transaction_records: 64, mailbox_requests: 16, mailbox_bytes: 2 * MiB, reply_timeout_ms: 5000 },
  spool: { page_bytes: 256 * 1024, disk_bytes_per_lane: 64 * MiB, memory_bytes_per_lane: 2 * MiB, device_queue_ms: 2000, checkpoint_ms: 250, checkpoint_bytes: 64 * 1024 },
  voice: { prebuffer_ms: 120, flush_deadline_ms: 1000, context_keepalive_ms: 15_000, contexts_per_lane: 2, contexts_per_connection: 5, unplayed_parents_per_lane: 14,
    translator_job_scalars: 8000, translator_memory_scalars: 8000, translator_jobs_per_lane: 2, translator_retries: 1, translator_timeout_ms: 20_000,
    translator_first_token_ms: 6000, translator_second_ask_ms: 1200, translate_ahead_ms: 500,
    along_words: 5, along_settled_ms: 600, along_correction_ms: 2500, pace_max: 1.2, output_deadline_ms: 6000, retry_attempts: 1, status_rate_hz: 10, passing_fault_ms: 30_000 },
  source: { wire_replay_ms: 30_000, pending_finals: 512, pending_metadata: 512, pressure_retries: 8, metadata_wait_ms: 10_000,
    final_tail_ms: 2500, piece_after_ms: 4500, silence_settled_ms: 3000, progress_deadline_ms: 15_000, unanswered_speech_ms: 6000, network_deadline_ms: 6000, reconnect_backoff_ms: 250, reconnect_backoff_max_ms: 30_000, open_timeout_ms: 5000,
    drain_timeout_ms: 5000, soniox_stream_cap_ms: 300 * 60_000, rotation_margin_ms: 15 * 60_000,
    quiet_boundary_ms: 1000, glossary_terms: 100, glossary_chars: 1000, local_heartbeat_ms: 250, local_queue: 8, local_model: 'tdt_v3', clock_jump_tolerance_ms: 250, backlog_speed: 2 },
  speech: {
    remote_primary: 'elevenlabs', mic_primary: 'elevenlabs', languages: [],
    scribe: { end_of_turn_threshold: 0.9, vad_silence_threshold_secs: 1, safeguard_after_ms: 20_000, safeguard_reply_timeout_ms: 5000 },
    // a shorter limit ends a phrase at every pause for breath and guesses the words around it without each other; the end of a
    // finished phrase comes as soon with this one
    soniox: { max_endpoint_delay_ms: 3000, idle_timeout_ms: 20_000 },
    // Deepgram's own default of 5000 ms shows lines 4-5 s after the last word
    flux: { eot_threshold: 0.7, eot_timeout_ms: 3000 },
    urls: { elevenlabs: 'wss://api.elevenlabs.io/v1/speech-to-text/realtime', soniox: 'wss://stt-rt.soniox.com/transcribe-websocket',
      deepgram: 'wss://api.deepgram.com/v2/listen' },
  },
  bridge: { lead_min_ms: 40, fifo_ms: 500, reserve_ms: 100 },
  aec: { reference_ring_s: 10, filters: 64 },
};

type ConfigTree = Record<string, unknown>;
const child = (tree: unknown, key: string): ConfigTree | undefined =>
  tree && typeof tree === 'object' && key in tree ? (tree as ConfigTree)[key] as ConfigTree : undefined;
function bounded(tree: unknown, key: string, fallback: number, min: number, max: number, issues: string[], field: string): number {
  const value = child(tree, key) as unknown;
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) { issues.push(field); return fallback; }
  return value;
}
function provider(value: unknown, fallback: Exclude<RecognizerProvider, 'local'>, issues: string[], field: string): Exclude<RecognizerProvider, 'local'> {
  if (value === undefined) return fallback;
  if (value === 'elevenlabs' || value === 'soniox' || value === 'deepgram') return value;
  issues.push(field); return fallback;
}
function languageList(value: unknown, issues: string[]): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) { issues.push('speech.languages'); return []; }
  const out: string[] = [];
  for (const tag of value) {
    const parsed = typeof tag === 'string' ? parseTarget(tag) : null;
    if (parsed) out.push(parsed.bcp47); else issues.push('speech.languages');
  }
  return out;
}
/** Ranges the configuration table documents for an engine bound; every other bound takes any positive value. */
/** Documented ranges. The capture and worker keys are read by capture too (CopilotKit `CaptureVoiceTunables`) with these same
 *  ranges, so one configured value means the same bound on both sides of the socket. */
const BOUND_RANGES: Readonly<Record<string, readonly [number, number]>> = {
  'source.local_queue': [1, 64], 'voice.along_words': [0, 50],
  'capture.worker_connect_retry_ms': [10, 1000], 'capture.worker_start_timeout_ms': [1000, 30_000],
  'capture.worker_reply_timeout_ms': [500, 10_000], 'capture.worker_restart_backoff_ms': [100, 10_000],
  'capture.worker_restarts_per_call': [0, 100], 'capture.prepare_ack_ms': [50, 2000], 'capture.control_timeout_ms': [1000, 30_000],
  'capture.snapshot_rate_hz': [1, 60], 'capture.receipts_max': [16, 4096], 'capture.command_interval_history': [8, 1024],
  'capture.ring_seconds': [60, 3600],
  'worker.call_end_drain_ms': [1000, 30_000], 'worker.journal_shutdown_ms': [500, 10_000],
};
/** One section of engine bounds from config over its defaults: a number (a whole one where the default is whole) inside its
 *  documented range, or positive where none is documented, or a non-empty text where the default is text; anything else keeps the
 *  default and is named in `issues`. */
function boundsSection<T extends Record<string, number | string>>(config: ConfigTree, name: string, defaults: T, issues: string[]): T {
  const tree = child(config, name), out = { ...defaults } as Record<string, number | string>;
  for (const [key, fallback] of Object.entries(defaults)) {
    const value = child(tree, key) as unknown;
    if (value === undefined) continue;
    const field = `${name}.${key}`, range = BOUND_RANGES[field];
    const valid = typeof fallback === 'string' ? typeof value === 'string' && value.trim() !== ''
      : typeof value === 'number' && Number.isFinite(value) && (!Number.isInteger(fallback) || Number.isInteger(value))
        && (range ? value >= range[0] && value <= range[1] : value > 0);
    if (valid) out[key] = value as number | string; else issues.push(field);
  }
  return out as T;
}
export type VoiceOutUrls = { dialogue: string; dialogue_http: string; anthropic: string | null };
const VOICE_OUT_URLS: VoiceOutUrls = { dialogue: 'wss://api.elevenlabs.io', dialogue_http: 'https://api.elevenlabs.io', anthropic: null };
/** The synthesis and translator endpoints. `voice_out.urls.*` is a test seam with the recognizers' rule: honoured only under
 *  COPILOT_TEST, otherwise ignored and reported in `issues`; `anthropic: null` keeps the model client's own origin. */
export function readVoiceOutUrls(config: ConfigTree, testMode = process.env.COPILOT_TEST === '1'): { urls: VoiceOutUrls; issues: string[] } {
  const issues: string[] = [], urls = child(child(config, 'voice_out'), 'urls');
  const read = <K extends keyof VoiceOutUrls>(key: K, scheme: RegExp): VoiceOutUrls[K] => {
    const value = child(urls, key) as unknown;
    if (value === undefined) return VOICE_OUT_URLS[key];
    if (!testMode || typeof value !== 'string' || !scheme.test(value)) { issues.push(`voice_out.urls.${key}`); return VOICE_OUT_URLS[key]; }
    return value as VoiceOutUrls[K];
  };
  return { urls: { dialogue: read('dialogue', /^wss?:\/\//), dialogue_http: read('dialogue_http', /^https?:\/\//), anthropic: read('anthropic', /^https?:\/\//) }, issues };
}
/** The voice-translation path's settings from config.json over their defaults. A value out of its documented range keeps the default and is
 *  reported in `issues`, so a mistyped setting is visible and never sent to a service that would refuse it. Test endpoints are
 *  honoured only under COPILOT_TEST. */
export function readTunables(config: ConfigTree, testMode = process.env.COPILOT_TEST === '1'): { tunables: VoiceTunables; issues: string[] } {
  const issues: string[] = [], d = DEFAULT_TUNABLES, speech = child(config, 'speech');
  const scribe = child(speech, 'scribe'), soniox = child(speech, 'soniox'), flux = child(speech, 'flux'), urls = child(speech, 'urls');
  const url = (key: 'elevenlabs' | 'soniox' | 'deepgram'): string => {
    const value = child(urls, key) as unknown;
    if (value === undefined) return d.speech.urls[key];
    if (!testMode) { issues.push(`speech.urls.${key}`); return d.speech.urls[key]; }
    if (typeof value !== 'string' || !/^wss?:\/\//.test(value)) { issues.push(`speech.urls.${key}`); return d.speech.urls[key]; }
    return value;
  };
  const tunables: VoiceTunables = {
    ...structuredClone(d),
    capture: boundsSection(config, 'capture', d.capture, issues),
    worker: boundsSection(config, 'worker', d.worker, issues),
    source: boundsSection(config, 'source', d.source, issues),
    voice: boundsSection(config, 'voice', d.voice, issues),
    spool: boundsSection(config, 'spool', d.spool, issues),
    speech: {
      remote_primary: provider(child(speech, 'remote_primary'), d.speech.remote_primary, issues, 'speech.remote_primary'),
      mic_primary: provider(child(speech, 'mic_primary'), d.speech.mic_primary, issues, 'speech.mic_primary'),
      languages: languageList(child(speech, 'languages'), issues),
      scribe: {
        end_of_turn_threshold: bounded(scribe, 'end_of_turn_threshold', d.speech.scribe.end_of_turn_threshold, 0.7, 0.95, issues, 'speech.scribe.end_of_turn_threshold'),
        vad_silence_threshold_secs: bounded(scribe, 'vad_silence_threshold_secs', d.speech.scribe.vad_silence_threshold_secs, 0.192, 3, issues, 'speech.scribe.vad_silence_threshold_secs'),
        safeguard_after_ms: bounded(scribe, 'safeguard_after_ms', d.speech.scribe.safeguard_after_ms, 5000, 35_000, issues, 'speech.scribe.safeguard_after_ms'),
        safeguard_reply_timeout_ms: d.speech.scribe.safeguard_reply_timeout_ms,
      },
      soniox: {
        max_endpoint_delay_ms: bounded(soniox, 'max_endpoint_delay_ms', d.speech.soniox.max_endpoint_delay_ms, 500, 3000, issues, 'speech.soniox.max_endpoint_delay_ms'),
        idle_timeout_ms: bounded(soniox, 'idle_timeout_ms', d.speech.soniox.idle_timeout_ms, 3000, 20_000, issues, 'speech.soniox.idle_timeout_ms'),
      },
      flux: {
        eot_threshold: bounded(flux, 'eot_threshold', d.speech.flux.eot_threshold, 0.5, 1, issues, 'speech.flux.eot_threshold'),
        eot_timeout_ms: bounded(flux, 'eot_timeout_ms', d.speech.flux.eot_timeout_ms, 500, 60_000, issues, 'speech.flux.eot_timeout_ms'),
      },
      urls: { elevenlabs: url('elevenlabs'), soniox: url('soniox'), deepgram: url('deepgram') },
    },
  };
  return { tunables, issues };
}
export const scribeProfile = (t: VoiceTunables): ScribeCommitProfile => ({ strategy: 'turn_prediction', ...t.speech.scribe });
export const sonioxProfile = (t: VoiceTunables): SonioxCommitProfile => ({ ...t.speech.soniox });
export const fluxProfile = (t: VoiceTunables): FluxCommitProfile => ({ ...t.speech.flux });
