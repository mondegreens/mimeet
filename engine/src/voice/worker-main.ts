// The call's voice worker process. Capture starts it inside an authorized call; it listens on a private socket where capture is the
// only audio and output authority and the main engine reads the durable source stream. It opens no audio device, holds no key in its
// arguments or environment, and cannot outlive the call: it exits on capture's shutdown, when capture (its parent) dies, at the end of
// the call's drain, shortly after capture authority is lost without capture saying hello again, or when capture never says hello.
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { call } from '../models/anthropic.ts';
import { WorkerKeys, type VoiceKeyAccount } from '../keys/provider.ts';
import { VoiceJournal } from './journal.ts';
import { VoiceWorker, type WorkerDeps } from './worker.ts';
import { readVoiceSettings } from './languages.ts';
import { readDictionaryLocators } from './dialogue.ts';
import { ManifestCapabilities, apiConsent, resolveVoicePlan, targetOptions } from './route-resolver.ts';
import { SourceOutbox, type OutboxPeer } from './source-outbox.ts';
import { decodeCaptureToWorker, decodeMainToWorker, isMainMessageType } from './decode.ts';
import { SourcePath } from './source-owner.ts';
import { CaptureClock } from './source-clock.ts';
import { CaptureTurns, turnOf } from './capture-turns.ts';
import {
  InterfaceError, PROTOCOL_VERSION, callPaths, readTunables, readVoiceOutUrls,
  type CaptureHello, type CaptureToWorker, type MainToWorker, type ProviderName, type WorkerToCapture, type WorkerToMain,
} from './interfaces.ts';
import { personLocales } from '../text/locale.ts';

/** After capture authority is lost the worker waits this long for the same capture to say hello again, then exits. */
const AUTHORITY_GRACE_MS = 10_000;
/** The worker log holds diagnostics only (no transcript, no key); past this size it stops growing. */
const LOG_MAX_BYTES = 4 * 1024 * 1024;
const REPLAY_PAGE = 64;

const args = process.argv.slice(2);
const arg = (name: string): string | undefined => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
const sock = arg('--sock'), callId = arg('--call'), captureInstance = arg('--capture-instance');
if (!sock || !callId || !captureInstance) throw new Error('voice-worker requires --sock, --call and --capture-instance');
const mc = process.env.MC_HOME ?? path.join(os.homedir(), 'Library/Application Support/MeetingCopilot');
const dir = arg('--dir') ?? callPaths.callDir(mc, callId);
const live = path.join(dir, 'live');
const workerInstance = randomUUID();
const parentPid = process.ppid;

/** One worker per call: a live predecessor's socket and journal are never taken over. */
function takeOwnerLock(): void {
  const lock = `${sock}.owner`;
  const create = () => { const fd = fs.openSync(lock, 'wx', 0o600); fs.writeSync(fd, String(process.pid)); fs.closeSync(fd); };
  const release = () => { try { if (fs.readFileSync(lock, 'utf8') === String(process.pid)) fs.unlinkSync(lock); } catch { /* the next start reconciles a stale lock */ } };
  try { create(); process.on('exit', release); return; } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
  const old = Number(fs.readFileSync(lock, 'utf8'));
  let alive = Number.isSafeInteger(old) && old > 0;
  if (alive) { try { process.kill(old, 0); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ESRCH') alive = false; } }
  if (alive) throw new Error('voice_worker_predecessor_running');
  fs.unlinkSync(lock); create();
  process.on('exit', release);
}
takeOwnerLock();
fs.mkdirSync(live, { recursive: true, mode: 0o700 });

let logBytes = 0;
const logFile = callPaths.workerLog(mc, callId);
function log(event: Record<string, unknown>): void {
  const line = `${JSON.stringify({ t: Date.now(), ...event })}\n`;
  if (logBytes + line.length > LOG_MAX_BYTES) return;
  logBytes += line.length;
  fs.appendFile(logFile, line, { mode: 0o600 }, () => undefined);
}

let config: Record<string, unknown> = {};
try { config = JSON.parse(fs.readFileSync(path.join(mc, 'config.json'), 'utf8')) as Record<string, unknown>; }
catch (e) { log({ event: 'config_default', reason: String((e as Error).message).slice(0, 120) }); }
const { tunables, issues } = readTunables(config);
const voice = readVoiceSettings(config);
const voiceOut = readVoiceOutUrls(config);
const dictionaries = readDictionaryLocators(config);
/** settings read with an invalid value: the defaults apply, and both lanes show it once the worker exists */
const configIssues = [...issues, ...voice.issues, ...voiceOut.issues, ...dictionaries.issues];
const anthropicBase = voiceOut.urls.anthropic;
const translatorCall: typeof call = anthropicBase === null ? call : (key, req, opt) => call(key, req, { ...opt, baseUrl: anthropicBase });

type Peer = { socket: net.Socket; role: 'unknown' | 'capture' | 'main'; seq: number; tail: Promise<void>; turns: CaptureTurns };
const peers = new Set<Peer>();
let capture: Peer | null = null, main: Peer | null = null;
/** main's source stream peer, kept so the outbox can be detached from exactly that connection */
let mainStream: OutboxPeer | null = null;
let closing = false;

function writeLine(peer: Peer, body: Record<string, unknown>): boolean {
  if (peer.socket.destroyed) return false;
  const line = `${JSON.stringify({ v: PROTOCOL_VERSION, call_id: callId, capture_instance: captureInstance, worker_instance: workerInstance, seq: ++peer.seq, ...body })}\n`;
  const bytes = Buffer.byteLength(line);
  if (bytes > tunables.ipc.max_line_bytes || peer.socket.writableLength + bytes > tunables.ipc.peer_output_queue_bytes) { peer.socket.destroy(); return false; }
  peer.socket.write(line);
  return true;
}
const toCapture = (m: WorkerToCapture): boolean => (capture ? writeLine(capture, m as Record<string, unknown>) : false);
const toMain = (m: WorkerToMain): boolean => (main ? writeLine(main, m as Record<string, unknown>) : false);

const pendingKeys = new Map<string, (keys: Partial<Record<ProviderName, string>>) => void>();
const keys = new WorkerKeys((accounts: readonly VoiceKeyAccount[], timeoutMs: number) => new Promise((resolve, reject) => {
  const request_id = randomUUID();
  if (!toMain({ type: 'keys_request', request_id, vendors: [...accounts] })) { reject(new InterfaceError('key_missing', 'engine not connected')); return; }
  const timer = setTimeout(() => { pendingKeys.delete(request_id); reject(new InterfaceError('key_read_timeout')); }, timeoutMs);
  pendingKeys.set(request_id, (k) => { clearTimeout(timer); pendingKeys.delete(request_id); resolve(k); });
}));

const journal = new VoiceJournal({ file: path.join(live, 'voice-journal.sqlite'), callId, tunables });
const outbox = new SourceOutbox(journal, REPLAY_PAGE);
const clock = new CaptureClock(tunables.source.clock_jump_tolerance_ms);
/** the local model's languages from local speech's hello; null while local speech is not reachable */
let localLanguages: readonly string[] | null = null;
const capabilities = new ManifestCapabilities(() => localLanguages);
const personLanguages = personLocales(tunables.speech.languages);
let worker: VoiceWorker;
const deps: WorkerDeps = {
  callId, captureInstance, workerInstance, mc, liveDir: live, tunables, settings: voice.settings, config, journal, outbox,
  capture: { send: toCapture }, main: { voiceEvent: (lane, event) => { toMain({ type: 'voice_event', lane, event }); } },
  keys, consent: () => apiConsent(config),
  resolvePlan: (input) => resolveVoicePlan(input), targetOptions: () => targetOptions(config),
  translatorCall, endpoints: { dialogue: voiceOut.urls.dialogue, dialogueHttp: voiceOut.urls.dialogue_http },
  dictionaries: dictionaries.locators, clock,
  createSourcePath: (sink) => {
    const source = new SourcePath({ callId, captureInstance, mc, buildSha: process.env.COPILOT_BUILD_SHA ?? 'dev', tunables,
      journal: worker.meteredJournal(), outbox, sink, keys: () => keys.snapshot(), capabilities, clock,
      keyterms: () => worker.keyterms(), context: () => worker.sonioxContext(),
      interpretingInto: (lane) => worker.interpretingInto(lane), expecting: (lane) => worker.expecting(lane, personLanguages) });
    source.local.on('languages', (languages) => { localLanguages = languages; });
    // a beginning is told as an empty range, of a sound that may be speech and of speech; each is told whole when it has ended
    source.local.on('vad', ({ ref, range, speech }) => worker.speech(ref.source_kind === 'mic' ? 'speak' : 'listen',
      range.first === range.end_exclusive ? (speech ? 'began' : 'sound') : speech ? 'ended' : 'quiet'));
    source.local.on('down', () => worker.speechUnknown());
    source.local.on('issues', (keys) => worker.configInvalid(keys));
    source.local.on('refused', (reason) => log({ event: 'local_message_refused', reason: reason.slice(0, 200) }));
    return source;
  },
  log, finished: (reason) => { void shutdown(reason, reason === 'journal_unavailable' ? 1 : 0); },
};
worker = new VoiceWorker(deps);
if (configIssues.length) worker.configInvalid(configIssues);

let authorityTimer: NodeJS.Timeout | undefined, graceTimer: NodeJS.Timeout | undefined;
/** Every capture message proves capture is there; silence past the bound stops forwarding, model requests and publication at once.
 *  Only a new `capture_hello` gives authority back, so after a loss the grace exit stands unless capture says hello: the worker
 *  exits, capture starts a new one, and its hello reconciles the call. */
function captureSeen(hello: boolean): void {
  clearTimeout(authorityTimer);
  if (hello) { clearTimeout(graceTimer); graceTimer = undefined; }
  authorityTimer = setTimeout(authorityLost, tunables.worker.capture_authority_timeout_ms);
}
function authorityLost(): void {
  clearTimeout(authorityTimer);
  worker.authorityLost();
  log({ event: 'capture_authority_lost' });
  graceTimer ??= setTimeout(() => { void shutdown('capture_authority_lost', 0); }, AUTHORITY_GRACE_MS);
}

const reply = (peer: Peer, request_id: string, value: unknown) => writeLine(peer, { type: 'reply', request_id, ok: true, value: value ?? {} });
const refuse = (peer: Peer, request_id: string, e: unknown) => writeLine(peer, { type: 'reply', request_id, ok: false,
  error: e instanceof InterfaceError ? e.reason : 'decode_error', ...(e instanceof InterfaceError ? {} : { detail: String((e as Error)?.message ?? e).slice(0, 200) }) });

async function onCapture(peer: Peer, m: CaptureToWorker & { request_id?: string }): Promise<void> {
  const requestId = m.request_id;
  const answer = async (f: () => unknown) => {
    try { const value = await f(); if (requestId) reply(peer, requestId, value); }
    catch (e) { if (requestId) refuse(peer, requestId, e); else log({ event: 'capture_message_failed', type: m.type, reason: e instanceof InterfaceError ? e.reason : String(e) }); }
  };
  switch (m.type) {
    case 'capture_hello': await answer(() => worker.captureHello(m as CaptureHello)); return;
    case 'views_changed': await answer(() => worker.viewsChanged(m.views)); return;
    case 'lane_prepare': await answer(() => worker.lanePrepare(m)); return;
    case 'lane_commit': await answer(() => worker.laneCommit(m)); return;
    case 'lane_abort': await answer(() => worker.laneAbort(m)); return;
    case 'lane_stop': await answer(() => worker.laneStop(m)); return;
    case 'command_interval': await answer(() => worker.commandInterval(m)); return;
    case 'progress': worker.progress(m); return;
    case 'receipt': await worker.receipt(m).catch((e) => log({ event: 'receipt_failed', reason: e instanceof InterfaceError ? e.reason : String(e) })); return;
    case 'cancel_status_reply': worker.cancelStatusReply(m); return;
    case 'device_route': await answer(() => worker.deviceRoute(m)); return;
    case 'capture_fault': worker.captureFault(m); return;
    case 'privacy_stop': await answer(() => worker.privacyStop()); return;
    case 'call_end': await answer(() => worker.callEnd(m)); return;
    case 'replay_request': await worker.replayRequest(m); return;
    case 'source_pin_result': worker.pinResult(m); return;
    case 'shutdown': reply(peer, m.request_id, {}); await shutdown(m.reason, 0); return;
  }
}
async function onMain(peer: Peer, m: MainToWorker): Promise<void> {
  switch (m.type) {
    case 'main_hello': {
      mainStream = { send: (message) => writeLine(peer, message as Record<string, unknown>), close: () => peer.socket.destroy() };
      await outbox.attach(mainStream, m.request_id, m.after_cursor);
      worker.replaySourceHealth();
      worker.replayMarks();
      return;
    }
    case 'consumer_ack': await outbox.acknowledged(m.cursor).catch((e) => log({ event: 'consumer_ack_failed', reason: e instanceof InterfaceError ? e.reason : String(e) })); return;
    case 'source_context': await worker.sourceContext(m).catch((e) => log({ event: 'source_context_failed', reason: e instanceof InterfaceError ? e.reason : String(e) })); return;
    case 'keys_reply': pendingKeys.get(m.request_id)?.(m.keys); return;
  }
}

/** Envelope rules: version, identities, and a role fixed by the connection's first message. */
function onLine(peer: Peer, line: string): void {
  let m: Record<string, unknown>;
  try { m = JSON.parse(line) as Record<string, unknown>; } catch { peer.socket.destroy(); return; }
  const requestId = typeof m.request_id === 'string' ? m.request_id : null;
  if (m.v !== PROTOCOL_VERSION) { if (requestId) refuse(peer, requestId, new InterfaceError('protocol_version')); peer.socket.end(); return; }
  if (m.call_id !== callId || m.capture_instance !== captureInstance || (m.worker_instance !== null && m.worker_instance !== undefined && m.worker_instance !== workerInstance)) {
    if (requestId) refuse(peer, requestId, new InterfaceError('stale_identity'));
    return;
  }
  if (peer.role === 'unknown') {
    if (m.type === 'capture_hello') {
      if (capture && capture !== peer) capture.socket.destroy();
      capture = peer; peer.role = 'capture';
    } else if (m.type === 'main_hello') {
      if (main && main !== peer) main.socket.destroy();
      main = peer; peer.role = 'main';
    } else { peer.socket.destroy(); return; }
  }
  try {
    if (peer.role === 'capture') decodeCaptureToWorker(m);
    else if (!isMainMessageType(m.type)) throw new InterfaceError('main_is_read_only');
    else decodeMainToWorker(m);
  } catch (e) {
    const reason = e instanceof InterfaceError ? e.message : String(e);
    log({ event: 'message_refused', role: peer.role, type: String(m.type).slice(0, 40), reason: reason.slice(0, 200) });
    if (requestId) refuse(peer, requestId, e instanceof InterfaceError ? e : new InterfaceError('decode_error'));
    return;
  }
  if (peer.role === 'capture') {
    captureSeen(m.type === 'capture_hello');
    if (m.type === 'heartbeat') {
      const hb = m as Extract<CaptureToWorker, { type: 'heartbeat' }>;
      try { clock.observe(hb.host_ns); } catch { log({ event: 'heartbeat_clock_invalid' }); }
      worker.heartbeat(hb.raw_maps ?? {});
      writeLine(peer, { type: 'heartbeat' });
      return;
    }
    const message = m as CaptureToWorker & { request_id?: string };
    peer.turns.run(turnOf(message), () => onCapture(peer, message));
    return;
  }
  peer.tail = peer.tail.then(() => onMain(peer, m as MainToWorker)).catch((e) => log({ event: 'main_handler_failed', reason: String(e) }));
}

const server = net.createServer((socket) => {
  const peer: Peer = { socket, role: 'unknown', seq: 0, tail: Promise.resolve(),
    turns: new CaptureTurns((e) => log({ event: 'capture_handler_failed', reason: String(e) })) };
  peers.add(peer);
  let buffer = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    buffer += chunk;
    let end: number, lines = 0;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      if (++lines > tunables.ipc.unfinished_lines) { socket.destroy(); return; }
      if (Buffer.byteLength(line) > tunables.ipc.max_line_bytes) { socket.destroy(); return; }
      onLine(peer, line);
    }
    if (Buffer.byteLength(buffer) > tunables.ipc.max_line_bytes) socket.destroy();
  });
  const gone = () => {
    if (!peers.delete(peer)) return;
    if (capture === peer) { capture = null; authorityLost(); }
    if (main === peer) { main = null; if (mainStream) outbox.detach(mainStream); mainStream = null; }
  };
  socket.on('error', gone); socket.on('close', gone);
  writeLine(peer, { type: 'worker_hello', worker_instance: workerInstance, pid: process.pid, protocol: PROTOCOL_VERSION, call_id: callId });
});

async function shutdown(reason: string, code: number): Promise<void> {
  if (closing) return;
  closing = true;
  log({ event: 'worker_exit', reason });
  // a close that never settles must not keep a worker with the person's keys alive after its call: the exit has a deadline
  setTimeout(() => { log({ event: 'worker_exit_forced', reason }); process.exit(code); }, tunables.worker.journal_shutdown_ms + tunables.worker.call_end_drain_ms).unref();
  clearTimeout(authorityTimer); clearTimeout(graceTimer); clearInterval(parentWatch);
  await worker.close().catch((e) => log({ event: 'close_failed', reason: String(e) }));
  await journal.close(tunables.worker.journal_shutdown_ms);
  server.close();
  for (const p of peers) p.socket.destroy();
  try { fs.unlinkSync(sock!); } catch { /* already gone */ }
  process.exit(code);
}

/** Capture is the parent: when it dies the worker has no authority left to wait for. */
const parentWatch = setInterval(() => { if (process.ppid !== parentPid) void shutdown('parent_exited', 0); }, tunables.worker.capture_authority_timeout_ms);
process.on('SIGTERM', () => { void shutdown('sigterm', 0); });
process.on('SIGINT', () => { void shutdown('sigint', 0); });

try { await journal.start(); }
catch (e) { log({ event: 'journal_start_failed', reason: e instanceof InterfaceError ? e.reason : String(e) }); process.exit(1); }
try { fs.unlinkSync(sock); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
server.listen(sock, () => { fs.chmodSync(sock, 0o600); log({ event: 'worker_listening', worker_instance: workerInstance }); });
/** A capture that dies before it says hello leaves no connection and no parent to watch (the worker can start already orphaned),
 *  so the first hello has the same deadline as a hello after an authority loss. */
graceTimer = setTimeout(() => { void shutdown('capture_never_connected', 0); }, tunables.worker.capture_authority_timeout_ms + AUTHORITY_GRACE_MS);
