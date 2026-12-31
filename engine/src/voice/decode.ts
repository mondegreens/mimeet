// Field-by-field checks of every message the voice worker receives and of every record it exchanges, as `interfaces.ts` defines
// them: a wrong type, a negative or unsafe integer, an unknown enum value or a malformed host time is a decode error naming the
// field, and the message is never applied. Unknown extra fields are ignored, because adding an optional field is not a protocol
// version change. The Swift side decodes the same messages with its Codable types; the shared fixtures under
// `tests/fixtures/voice/messages/` hold both sides to one definition.
import {
  InterfaceError, bytesPerFrame, checkRange, checkSourceRef, parseHostNs, safeCount,
  type CaptureToWorker, type LocalSpeechHello, type LocalToWorker, type MainToWorker, type WorkerToCapture, type WorkerToLocal, type WorkerToMain,
} from './interfaces.ts';

type Check = (value: unknown, path: string) => void;
type Shape = Record<string, Check>;

function fail(path: string): never { throw new InterfaceError('decode_error', path); }
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

const str: Check = (v, p) => { if (typeof v !== 'string') fail(p); };
const text: Check = (v, p) => { if (typeof v !== 'string' || !v) fail(p); };
const count: Check = (v, p) => { safeCount(v, p); };
const positive: Check = (v, p) => { if (safeCount(v, p) === 0) fail(p); };
const finite: Check = (v, p) => { if (typeof v !== 'number' || !Number.isFinite(v)) fail(p); };
/** A measured amount: seconds of audio are fractional, never negative. */
const amount: Check = (v, p) => { if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) fail(p); };
const bool: Check = (v, p) => { if (typeof v !== 'boolean') fail(p); };
const hostNs: Check = (v, p) => { if (typeof v !== 'string') fail(p); parseHostNs(v as string, p); };
const oneOf = (...values: readonly unknown[]): Check => (v, p) => { if (!values.includes(v)) fail(p); };
const nullable = (c: Check): Check => (v, p) => { if (v !== null) c(v, p); };
const list = (c: Check, max = Infinity): Check => (v, p) => {
  if (!Array.isArray(v) || v.length > max) fail(p);
  (v as unknown[]).forEach((x, i) => c(x, `${p}[${i}]`));
};
/** Every field of `required` present and valid; every field of `optional` valid when present. */
const record = (required: Shape, optional: Shape = {}): Check => (v, p) => {
  if (!isObject(v)) fail(p);
  const o = v as Record<string, unknown>;
  for (const [k, c] of Object.entries(required)) { if (!(k in o)) fail(`${p}.${k}`); c(o[k], `${p}.${k}`); }
  for (const [k, c] of Object.entries(optional)) if (o[k] !== undefined) c(o[k], `${p}.${k}`);
};
/** A field that must hold one exact value (a record's discriminator). */
const exactly = (value: unknown): Check => (v, p) => { if (v !== value) fail(p); };

const lane = oneOf('speak', 'listen');
const sourceKind = oneOf('mic', 'remote');
const range: Check = (v, p) => { record({ first: count, end_exclusive: count })(v, p); checkRange(v as never, p); };
const pcmFormat: Check = (v, p) => { record({ sample_rate: positive, channels: positive, encoding: oneOf('s16le', 'f32le') })(v, p); bytesPerFrame(v as never); };
const rawMap = record({ view_id: text, sample_rate: positive, anchor_sample: count, anchor_ns: hostNs });
const sourceRef: Check = (v, p) => {
  record({
    call_id: text, capture_instance: text, source_kind: sourceKind, source_generation: count, capture_epoch: count,
    processing_generation: count, view_id: text, sample_rate: positive, format: pcmFormat, capture_rate: nullable(positive),
    host_anchor_id: text, anchor: record({ sample: count, host_ns: hostNs }), processing_delay_frames: count,
    resampler_delay_frames: count, parent_view_id: nullable(text), raw_map: nullable(rawMap),
  })(v, p);
  try { checkSourceRef(v as never); } catch (e) { fail(`${p}: ${e instanceof InterfaceError ? e.message : String(e)}`); }
};
/** A parent key is the JSON array [call_id, lane, parent_id, attempt, output_epoch]. */
const parentKey: Check = (v, p) => {
  if (typeof v !== 'string') fail(p);
  let a: unknown;
  try { a = JSON.parse(v as string); } catch { fail(p); }
  if (!Array.isArray(a) || a.length !== 5) fail(p);
  const [call, l, parent, attempt, epoch] = a as unknown[];
  text(call, p); lane(l, p); text(parent, p); count(attempt, p); count(epoch, p);
};
const sourceCut = record({
  lane, target_generation: count, source_kind: sourceKind, capture_epoch: count, processing_generation: count, cut_sample: count,
  host_ns: hostNs, requested_target: text, control_id: text,
});
const commandInterval: Check = (v, p) => {
  record({
    command_generation: count, call_id: text, source_kind: exactly('mic'), capture_epoch: count, first: count,
    end_exclusive: nullable(count), start_host_ns: hostNs, end_host_ns: nullable(hostNs),
  })(v, p);
  const c = v as { first: number; end_exclusive: number | null; end_host_ns: string | null };
  if ((c.end_exclusive === null) !== (c.end_host_ns === null)) fail(`${p}.end_exclusive`);
  if (c.end_exclusive !== null && c.end_exclusive < c.first) fail(`${p}.end_exclusive`);
};
const progressCounters = record({
  written_through: count, durable_through: count, queued_through: count, device_accepted_through: count, rendered_through: count,
});
const fenceKind = oneOf('none', 'cancel', 'graph_rebuild', 'privacy_stop', 'call_end', 'device_retired', 'capture_exit', 'previous_capture_exited');
const playbackReceipt = record({
  receipt_id: text, call_id: text, capture_instance: text, lane, parent_key: parentKey, parent_id: text, attempt: count,
  output_epoch: count, kind: oneOf('progress', 'terminal'), counters: progressCounters, discarded: nullable(range),
  uncertain: nullable(range), fence: record({ kind: fenceKind, complete: bool }), origin_capture_instance: text,
  post_effect_frames_rendered: nullable(count), failure: nullable(text), host_ns: hostNs,
});
const laneDesired = record({
  mode: oneOf('own', 'off', 'translate'), target: nullable(text), target_generation: count, cut: nullable(sourceCut), voice_plan_id: nullable(text),
});
const parentInventory = record({
  parent_key: parentKey, counters: progressCounters,
  pages: list(record({ page_id: text, file: text, first_frame: count, byte_count: count })),
  state: oneOf('queued', 'rendering', 'fenced', 'released'),
});
const sourceStart = record({
  source_generation: count, capture_epoch: count, processing_generation: count, view: sourceRef, start_sample: count, start_host_ns: hostNs,
});
const commitProfile: Check = (v, p) => {
  if (!isObject(v)) fail(p);
  const o = v as Record<string, unknown>;
  if ('strategy' in o) record({ strategy: exactly('turn_prediction'), end_of_turn_threshold: finite, vad_silence_threshold_secs: finite, safeguard_after_ms: count, safeguard_reply_timeout_ms: count })(v, p);
  else if ('max_endpoint_delay_ms' in o) record({ max_endpoint_delay_ms: count, idle_timeout_ms: count })(v, p);
  else record({ eot_threshold: finite, eot_timeout_ms: count })(v, p);
};
const routeStatus = oneOf('documented', 'metadata_eligible', 'access_confirmed', 'quality_observed', 'catalog_conflict', 'unavailable', 'not_established', 'price_unknown');
const voicePlan = record({
  voice_plan_id: text, lane,
  source_plan: record({ provider: oneOf('elevenlabs', 'soniox', 'deepgram'), model: text, view_id: text, commit: commitProfile }),
  translation_mode: oneOf('translate', 'revoice'), translator_model: text, translator_profile_id: text,
  synthesis: record({ endpoint: oneOf('dialogue_ws', 'dialogue_http_stream'), model: text, voice_id: text, preset: oneOf('higher', 'lower', 'auto', 'own_clone'), output_format: text }),
  target: record({ bcp47: text, script: nullable(text), region: nullable(text) }),
  cost_policy: record({ mode: oneOf('observe', 'economical'), limit_usd_per_call_hour: nullable(finite), allowed_optional_changes: list(text) }),
  evidence: record({ route_status: routeStatus, manifest_date: text }),
});
const cancelResult = record({
  parent_key: parentKey, fenced_at_frame: count, irrevocable_frames: count, effect_state_revoked: bool, status: oneOf('zero_output', 'partial', 'unknown'),
});
const discontinuity = record({ source_kind: sourceKind, processing_generation: count, at_sample: count });
const reasonText = text;

const CAPTURE_TO_WORKER: Record<string, Check> = {
  capture_hello: record({
    request_id: text, sources: record({}, { mic: sourceStart, remote: sourceStart }), views: list(sourceRef),
    lanes: record({ speak: laneDesired, listen: laneDesired }),
    inventory: record({ complete: exactly(true), parents: list(parentInventory) }),
    receipts: list(playbackReceipt), command_intervals: list(commandInterval), privacy_stopped: bool, call_ended: bool,
  }),
  heartbeat: record({ raw_maps: record({}, { mic: nullable(rawMap), remote: nullable(rawMap) }), views_revision: count, host_ns: hostNs }),
  views_changed: record({ request_id: text, views: list(sourceRef), discontinuity: list(discontinuity) }),
  lane_prepare: record({ request_id: text, control_id: text, lane, target: text, target_generation: count, voice_plan: nullable(voicePlan) }),
  lane_commit: record({ request_id: text, control_id: text, cut: sourceCut }),
  lane_abort: record({ request_id: text, control_id: text, lane, reason: reasonText }),
  lane_stop: record({ request_id: text, control_id: text, lane, mode: oneOf('own', 'off'), at_block: count }),
  command_interval: record({ request_id: text, interval: commandInterval }),
  progress: (v, p) => { record({ receipt: playbackReceipt })(v, p); exactly('progress')((v as { receipt: { kind: unknown } }).receipt.kind, `${p}.receipt.kind`); },
  receipt: (v, p) => { record({ request_id: text, receipt: playbackReceipt })(v, p); exactly('terminal')((v as { receipt: { kind: unknown } }).receipt.kind, `${p}.receipt.kind`); },
  cancel_status_reply: record({ request_id: text, parent_key: parentKey, result: cancelResult }),
  device_route: record({ request_id: text, lane, output_epoch: count, state: oneOf('ready', 'lost', 'migrating'), uid: str, format: pcmFormat, latency_frames: count }),
  capture_fault: record({ scope: oneOf('speak', 'listen', 'source_mic', 'source_remote', 'capture'), reason: reasonText }, { parent_key: parentKey, accepted_frames: count }),
  privacy_stop: record({ request_id: text }),
  call_end: record({ request_id: text, last_samples: record({}, { mic: count, remote: count }) }),
  replay_request: record({ lane, interval_id: text, command_generation: count }),
  source_pin_result: record({ pin_id: text, ok: bool }, { reason: reasonText }),
  shutdown: record({ request_id: text, reason: reasonText }),
};

const pcmBlock: Check = (v, p) => {
  record({
    call_id: text, lane, parent_id: text, attempt: count, output_epoch: count, target_generation: count, first_frame: count,
    frame_count: positive, page_id: text, file: text, byte_offset: count, byte_count: positive, format: pcmFormat,
    predecessor_first_frame: nullable(count), written: exactly(true),
  })(v, p);
  const b = v as { frame_count: number; byte_count: number; format: never };
  if (b.byte_count !== b.frame_count * bytesPerFrame(b.format)) fail(`${p}.byte_count`);
};
const playbackSpeed: Check = (v, p) => { if (typeof v !== 'number' || !(v >= 0.5 && v <= 2)) fail(p); };
const laneStatus = record({
  lane, backlog: record({ unsynthesized_ms: count, unsynthesized_chars: count, unrendered_ms: count, delayed: bool }),
  source_health: oneOf('ok', 'degraded', 'gap', 'down'),
  counts: record({ said: count, unsaid: count, uncertain: count, cancelled_by_person: count }),
  timing: record({ first_pcm_ms: nullable(count), complete_pcm_ms: nullable(count), first_render_ms: nullable(count) }),
  faults: list(record({ reason: reasonText, since_host_ns: hostNs })),
});
const WORKER_TO_CAPTURE: Record<string, Check> = {
  worker_hello: record({ worker_instance: text, pid: positive, protocol: exactly(1), call_id: text }),
  heartbeat: record({}),
  lane_ready: record({ control_id: text, lane, target_generation: count, first_unit_ready: bool }),
  lane_prepare_failed: record({ control_id: text, lane, reason: reasonText }, { detail: str }),
  pcm_block: record({ block: pcmBlock }, { speed: playbackSpeed }),
  parent_end: record({ parent_key: parentKey, final_frame_count: count, generation: oneOf('complete', 'failed') }, { reason: reasonText }),
  cancel_status: record({ request_id: text, parent_key: parentKey, reason: reasonText }),
  cancel_lane: record({ lane, target_generation: count, reason: reasonText, cancelled_parents: list(parentKey) }),
  hold_voice: record({ lane, hold_ms: count }),
  lower_voice: record({ lane, lower_ms: count }),
  lane_status: laneStatus,
  lane_fault: record({ lane, reason: reasonText }, { unit_ids: list(text), interval: range }),
  pcm_checkpoint_ack: record({ parent_key: parentKey, durable_through: count }),
  receipt_ack: record({ receipt_id: text }),
  call_end_complete: record({ sources: list(record({ source_kind: sourceKind, drained: oneOf('complete', 'timeout', 'failed') }, { last_final: text })) }),
  source_pin: (v, p) => {
    record({ pin_id: text, kind: sourceKind, from_sample: count, to_sample: count })(v, p);
    const pin = v as { from_sample: number; to_sample: number };
    if (pin.to_sample <= pin.from_sample) fail(`${p}.to_sample`);
  },
  source_unpin: record({ pin_id: text }),
  reply: (v, p) => {
    record({ request_id: text, ok: bool })(v, p);
    if ((v as { ok: boolean }).ok === false) record({ error: reasonText }, { detail: str })(v, p);
  },
};

const GLOSSARY_TERMS = 100;
const MAIN_TO_WORKER: Record<string, Check> = {
  main_hello: record({ request_id: text, consumer: exactly('main'), after_cursor: count }),
  consumer_ack: record({ cursor: count }),
  source_context: record({
    glossary: list(record({ term: text }, { script: text, note: str }), GLOSSARY_TERMS),
    context: record({ participants: list(str), meeting_terms: list(text, GLOSSARY_TERMS) }, { goal: str }),
  }),
  keys_reply: record({ request_id: text, keys: record({}, { elevenlabs: str, soniox: str, deepgram: str, anthropic: str }) }),
};

const localWord = record({ text: str, first: count, end_exclusive: count });
const LOCAL_TO_WORKER: Record<string, Check> = {
  hello: record({ model: text, languages: list(text) }, { issues: list(text) }),
  asr_final: record({ source_ref: sourceRef, job_id: text, words: list(localWord), range, model: text, language: nullable(text) }),
  vad: record({ source_ref: sourceRef, range, speech: bool }),
  transcribe_result: record({ id: text, source_ref: sourceRef, words: list(localWord), range, rtf: finite }),
  err: record({ id: text, err: text }),
};

const finalId: Check = (v, p) => {
  record({ call_id: text, source_kind: sourceKind, source_generation: count, provider_session: text }, { provider_segment_index: count, persisted_final_ordinal: count })(v, p);
  const id = v as { provider_segment_index?: unknown; persisted_final_ordinal?: unknown };
  if ((id.provider_segment_index === undefined) === (id.persisted_final_ordinal === undefined)) fail(`${p}: exactly one of segment index or ordinal`);
};
const timing: Check = (v, p) => {
  record({ state: oneOf('pending', 'unknown', 'known') })(v, p);
  if ((v as { state: string }).state === 'known') record({ range })(v, p);
};
const finalLanguage: Check = (v, p) => {
  record({ state: oneOf('unknown', 'known') })(v, p);
  if ((v as { state: string }).state === 'known') record({ bcp47: text, vendor_code: text })(v, p);
};
const sourceFinal = record({
  id: finalId, source_event_id: text, immutable_text: str, source_ref: sourceRef, timing, language: finalLanguage,
  provider: oneOf('elevenlabs', 'soniox', 'deepgram', 'local'), owner_id: text,
  commit_cause: oneOf('turn_prediction', 'vad_silence', 'safeguard', 'server_auto', 'endpoint', 'finalize', 'drain', 'local'),
});
const metadataRevision = record({ final: text, revision: count, kind: oneOf('timestamps', 'diarization', 'language', 'speakers_merged'), received_host_ns: hostNs }, {
  words: list(record({ text: str, start_frame: count, end_frame: count, type: oneOf('word', 'spacing', 'audio_event'), speaker_id: nullable(str), logprob: nullable(finite) })),
  language: record({ bcp47: text, vendor_code: text }), enriched_text: str, speakers: record({ from: text, to: text }),
});
const usageRecord = record({
  usage_id: text, idempotency_key: text, call_id: text, lane: nullable(lane), provider: oneOf('elevenlabs', 'soniox', 'deepgram', 'anthropic'),
  model: text, endpoint: text, voice_id: nullable(text),
  kind: oneOf('recognition', 'keyterms', 'translation', 'serialization', 'synthesis', 'command_recognition'),
  role: oneOf('primary', 'standby', 'overlap', 'reconnect', 'dedicated_voice', 'retry', 'cancelled', 'command'),
  quantity: amount, unit: oneOf('billable_samples', 'audio_seconds', 'input_tokens', 'output_tokens', 'cache_write_tokens', 'cache_read_tokens', 'characters', 'audio_tokens', 'text_tokens'),
  cumulative_watermark: amount, exact: bool, price_version: nullable(text),
}, { sample_rate: positive, connected_ms: count });
const SOURCE_EVENTS: Record<string, Check> = {
  final: record({ source_event_id: text, final: sourceFinal }),
  metadata: record({ source_event_id: text, revision: metadataRevision }),
  conflict: record({ source_event_id: text, conflict: record({ final: text, revision: count, committed_text: str, enriched_text: str, audible: bool }) }),
  gap: record({ source_event_id: text, source_kind: sourceKind, interval: range, reason: reasonText }),
  handoff: record({ source_event_id: text, source_kind: sourceKind, from_owner: text, to_owner: text, boundary_sample: count }),
  correction_interval: record({ source_event_id: text, source_kind: sourceKind, interval: range, reason: reasonText }, { final_ids: list(text) }),
  unsaid: record({ source_event_id: text, lane, admission_id: text, final_ids: list(text), reason: reasonText, state: oneOf('unsaid', 'faulted', 'partial', 'uncertain') }),
  usage: record({ source_event_id: text, usage: usageRecord }),
};
const sourceEvent: Check = (v, p) => {
  if (!isObject(v) || typeof v.kind !== 'string' || !(v.kind in SOURCE_EVENTS)) fail(`${p}.kind`);
  SOURCE_EVENTS[(v as { kind: string }).kind]!(v, `${p}.${(v as { kind: string }).kind}`);
};
const voiceEvent: Check = (v, p) => {
  record({ type: oneOf('partial', 'translation_done', 'translation_unresolved', 'synthesis_started', 'first_pcm', 'parent_complete', 'unit_timing', 'replayed', 'notice',
    'playback_fenced', 'lane_backlog', 'recovery_uncertain', 'source_health') })(v, p);
  if ((v as { type: string }).type === 'partial') record({ source_kind: sourceKind, text: str, language: nullable(text) })(v, p);
  if ((v as { type: string }).type === 'source_health') {
    record({ source_kind: sourceKind, reason: oneOf('session_opening', 'session_ready', 'session_failed'), provider: oneOf('elevenlabs', 'soniox', 'deepgram', 'local') }, { detail: reasonText, chosen: bool })(v, p);
  }
};
const WORKER_TO_MAIN: Record<string, Check> = {
  keys_request: record({ request_id: text, vendors: list(oneOf('elevenlabs', 'soniox', 'deepgram', 'anthropic')) }),
  source_event: record({ cursor: count, event: sourceEvent }),
  voice_event: record({ lane, event: voiceEvent }),
  replay_page_end: record({ through_cursor: count, more: bool }),
  reply: WORKER_TO_CAPTURE.reply!,
  /** the worker greets every peer on accept, main included */
  worker_hello: WORKER_TO_CAPTURE.worker_hello!,
};

const WORKER_TO_LOCAL: Record<string, Check> = {
  hello: record({ v: exactly(1), proto: exactly(1), pid: positive, build_sha: text, role: exactly('voice_worker'), epoch: count, call_id: text, views: list(sourceRef) }),
  views_changed: record({ v: exactly(1), views: list(sourceRef) }),
  heartbeat: record({ v: exactly(1) }),
  transcribe_span: record({ v: exactly(1), id: text, source_ref: sourceRef, range, model: text, languages: list(text) }),
};

function decodeBy<T>(table: Record<string, Check>, value: unknown, channel: string): T {
  if (!isObject(value) || typeof value.type !== 'string') return fail(`${channel}.type`);
  const check = table[value.type as string];
  if (!check) return fail(`${channel}.type ${String(value.type)}`);
  check(value, `${channel}.${value.type as string}`);
  return value as T;
}

/** A message capture sent the worker after the envelope was checked. */
export const decodeCaptureToWorker = (value: unknown): CaptureToWorker => decodeBy(CAPTURE_TO_WORKER, value, 'capture');
/** A message the worker sends capture; the worker checks its own output with it in tests, capture decodes it in Swift. */
export const decodeWorkerToCapture = (value: unknown): WorkerToCapture => decodeBy(WORKER_TO_CAPTURE, value, 'worker');
/** The only messages main may send; anything else from main is refused `main_is_read_only`. */
export const isMainMessageType = (type: unknown): boolean => typeof type === 'string' && type in MAIN_TO_WORKER;
/** A message main sent the worker. */
export const decodeMainToWorker = (value: unknown): MainToWorker => decodeBy(MAIN_TO_WORKER, value, 'main');
/** A message local speech sent the worker, its hello answer included. */
export const decodeLocalToWorker = (value: unknown): LocalToWorker | LocalSpeechHello => decodeBy(LOCAL_TO_WORKER, value, 'local');
/** A message the worker sends local speech; checked in tests, decoded by local speech in Swift. */
export const decodeWorkerToLocal = (value: unknown): WorkerToLocal => decodeBy(WORKER_TO_LOCAL, value, 'to_local');
/** A message main received from the worker. */
export const decodeWorkerToMain = (value: unknown): WorkerToMain => decodeBy(WORKER_TO_MAIN, value, 'from_worker');
