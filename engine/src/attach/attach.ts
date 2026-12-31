// `copilot attach --follow --since <seq> --epoch <epoch> [--client window]`: the windows spawn this child. It keeps two independent
// connections. The engine's attach stream (`engine.sock`) is relayed to stdout unchanged and receives the windows' page commands.
// Capture (`capture.sock`, role `voice_control`) owns voice translation: its `voice_control` envelopes go to stdout unchanged, and
// voice commands from stdin go to capture as versioned controls, so Own, Off, a target, a talk-key release and Recording Off work
// while the engine restarts. `--client window` marks the main window's reader: the engine counts only the floating window as
// "overlay up".
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { encodeLine } from '../ipc/client.ts';
import { VOICE_REASON_FALLBACK, VOICE_REASON_PREFIX_WORDS, VOICE_REASON_WORDS } from '../keys/capabilities.ts';
import { controlLine, laneDecided, VoiceControlQueue, type CaptureIdentity, type ControlResolution, type QueuedControl, type VoiceRequest } from '../voice/control-queue.ts';
import { readTunables, type Reason, type VoiceLane, type VoiceTunables } from '../voice/interfaces.ts';

const RECONNECT_FIRST_MS = 250;
const RECONNECT_MAX_MS = 8000;
const EXPIRY_SWEEP_MS = 500;

export type WindowCommand = { request: VoiceRequest } | { refused: Reason; cmd: string } | null;

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);
const laneOf = (value: unknown): VoiceLane | null => (value === 'speak' || value === 'listen' ? value : null);

/** A window command as a voice request, a refusal when a voice command lacks what it needs, or null for an engine command. */
export function windowCommand(cmd: Record<string, unknown>): WindowCommand {
  const name = text(cmd.cmd) ?? text(cmd.name) ?? '';
  const refused: WindowCommand = { refused: 'decode_error', cmd: name };
  switch (name) {
    case 'voice_out': {
      if (cmd.value === 'own') return { request: { cmd: 'voice_own', args: {} } };
      const target = text(cmd.target_lang);
      return cmd.value === 'english' && target ? { request: { cmd: 'voice_speak', args: { target } } } : refused;
    }
    case 'voice_out_listen': {
      if (cmd.reverse === false) return { request: { cmd: 'voice_off', args: { lane: 'listen' } } };
      const target = text(cmd.listen_lang);
      return cmd.reverse === true && target ? { request: { cmd: 'voice_listen', args: { target } } } : refused;
    }
    case 'ptt_start': return { request: { cmd: 'voice_ptt', args: { on: true } } };
    case 'ptt_release': return { request: { cmd: 'voice_ptt', args: { on: false } } };
    case 'ptt': return cmd.state === 'down' || cmd.state === 'up' ? { request: { cmd: 'voice_ptt', args: { on: cmd.state === 'down' } } } : refused;
    case 'voice_live_volume': {
      const lane = laneOf(cmd.lane);
      return lane && typeof cmd.volume === 'number' && cmd.volume >= 0 && cmd.volume <= 1
        ? { request: { cmd: 'voice_live_volume', args: { lane, volume: cmd.volume } } } : refused;
    }
    case 'recording_stop': return { request: { cmd: 'recording_stop', args: {} } };
    case 'voice_replay': {
      const lane = laneOf(cmd.lane), interval = text(cmd.interval_id);
      return lane && interval ? { request: { cmd: 'voice_replay', args: { lane, interval_id: interval } } } : refused;
    }
    default: return null;
  }
}

/** The identity a capture envelope names, or null when it names none a control could be bound to. The child checks only the fields
 *  it acts on; the window decodes the whole envelope. */
export function envelopeIdentity(m: Record<string, unknown>): CaptureIdentity | null {
  if (typeof m.capture_instance !== 'string' || !m.capture_instance) return null;
  if (m.call_id !== null && (typeof m.call_id !== 'string' || !m.call_id)) return null;
  return { call_id: m.call_id as string | null, capture_instance: m.capture_instance };
}

/** Splits a stream into lines, refusing a line longer than the bound so a peer cannot grow this process without limit. */
function lineSplitter(maxChars: number, onLine: (line: string) => void, onOverflow: () => void): (chunk: Buffer) => void {
  let pending = '';
  return (chunk) => {
    pending += chunk.toString('utf8');
    let at: number;
    while ((at = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, at); pending = pending.slice(at + 1);
      if (line.length > maxChars) { pending = ''; onOverflow(); return; }
      if (line) onLine(line);
    }
    if (pending.length > maxChars) { pending = ''; onOverflow(); }
  };
}

function parse(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line);
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** A connection that comes back by itself: backoff doubles from the first delay to the cap and resets on a good connection. */
/** page commands kept while the engine socket is down or connecting, sent once it says hello; the oldest goes first when full */
const ENGINE_PENDING_MAX = 32;

/** The bounds capture reads from the same configuration, so the window's control expiry matches capture's. */
function configuredTunables(mc: string): VoiceTunables {
  let config: Record<string, unknown> = {};
  try { config = JSON.parse(fs.readFileSync(path.join(mc, 'config.json'), 'utf8')) as Record<string, unknown>; } catch { /* no configuration: the defaults */ }
  return readTunables(config).tunables;
}

function reconnecting(socketPath: string, maxLineBytes: number, handlers: { connected: (socket: net.Socket) => void; line: (m: Record<string, unknown>) => void; lost: () => void }) {
  let socket: net.Socket | null = null, delay = RECONNECT_FIRST_MS;
  const connect = (): void => {
    const s = net.createConnection(socketPath);
    let closed = false;
    const drop = (): void => {
      if (closed) return;
      closed = true;
      if (socket === s) { socket = null; handlers.lost(); }
      s.destroy();
      setTimeout(connect, delay);
      delay = Math.min(RECONNECT_MAX_MS, delay * 2);
    };
    s.on('connect', () => { socket = s; delay = RECONNECT_FIRST_MS; handlers.connected(s); });
    s.on('data', lineSplitter(maxLineBytes, (line) => { const m = parse(line); if (m) handlers.line(m); }, drop));
    s.on('close', drop);
    s.on('error', drop);
  };
  connect();
  return { get socket(): net.Socket | null { return socket; } };
}

export function runAttach(argv: string[]): void {
  const get = (k: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const mc = process.env.MC_HOME ?? path.join(os.homedir(), 'Library/Application Support/MeetingCopilot');
  const client = get('--client') === 'window' ? 'window' : 'overlay';
  const out = (m: object): void => { process.stdout.write(encodeLine(m)); };
  process.stdout.on('error', () => process.exit(0));
  process.stdin.on('end', () => process.exit(0));
  out({ type: 'voice_reason_words', words: VOICE_REASON_WORDS, prefixes: VOICE_REASON_PREFIX_WORDS, fallback: VOICE_REASON_FALLBACK });

  // Engine: messages and snapshots out, page commands in. Its restarts are normal during a call.
  const tunables = configuredTunables(mc);
  /** page commands written while the engine was away (a talk-key acknowledgment must reach its command recognizer) */
  const pending: string[] = [];
  const engine = reconnecting(path.join(mc, 'run/engine.sock'), tunables.ipc.max_line_bytes, {
    connected: (s) => {
      s.write(encodeLine({ v: 1, type: 'hello', src: 'attach', seq: 0, t_ns: 0, proto: 1, pid: process.pid, role: 'attach',
        since: Number(get('--since') ?? 0), epoch: get('--epoch') ?? '', client }));
      for (const line of pending.splice(0)) s.write(line);
    },
    line: (m) => { if (m.type !== 'hb' && m.type !== 'hello') out((m.attach && typeof m.attach === 'object' ? m.attach : m) as object); },
    lost: () => {},
  });
  const toEngine = (fields: Record<string, unknown>): void => {
    const line = encodeLine({ v: 1, type: 'page_cmd', src: 'attach', seq: 0, t_ns: 0, ...fields });
    if (engine.socket) { engine.socket.write(line); return; }
    if (pending.length >= ENGINE_PENDING_MAX) pending.shift();
    pending.push(line);
  };

  // Capture: the authority for voice state. Controls wait for its first envelope, which names the call they are bound to.
  const controls = new VoiceControlQueue({ timeoutMs: tunables.capture.control_timeout_ms, capacity: tunables.capture.control_reply_cache });
  let identity: CaptureIdentity | null = null, identified = false;
  const report = (r: ControlResolution): void => out({ type: 'voice_control_result', id: r.control.id, cmd: r.control.cmd,
    lane: r.control.args.lane ?? laneDecided(r.control),
    target: r.control.args.target ?? null, ok: r.ok, err: r.err, state_revision: r.state_revision, ...(r.value !== undefined ? { value: r.value } : {}) });
  const capture = reconnecting(path.join(mc, 'run/capture.sock'), tunables.ipc.max_line_bytes, {
    connected: (s) => {
      identified = false;
      s.write(encodeLine({ v: 1, type: 'hello', src: 'attach', proto: 1, pid: process.pid, role: 'voice_control' }));
      s.write(encodeLine(controls.statusLine()));
      out({ type: 'voice_link', capture: 'connected' });
    },
    line: (m) => {
      if (m.type === 'voice_control') { envelope(m); return; }
      if (m.type === 'ack' && typeof m.id === 'string') acknowledged(m);
    },
    lost: () => { identified = false; controls.connectionLost(); out({ type: 'voice_link', capture: 'disconnected' }); },
  });
  function envelope(m: Record<string, unknown>): void {
    const next = envelopeIdentity(m);
    if (!next) return;
    if (!identity || identity.call_id !== next.call_id || identity.capture_instance !== next.capture_instance) {
      for (const r of controls.identityChanged(next)) report(r);
    }
    identity = next; identified = true;
    out(m);
    flush();
  }
  function acknowledged(m: Record<string, unknown>): void {
    const control = controls.acknowledge(m.id as string);
    if (!control) return;
    const ok = m.ok === true, revision = typeof m.state_revision === 'number' ? m.state_revision : null;
    report({ control, ok, err: ok ? null : (typeof m.err === 'string' ? m.err as Reason : 'decode_error'), state_revision: revision,
      ...(m.value !== undefined ? { value: m.value } : {}) });
    if (ok && control.cmd === 'voice_ptt') pttAcknowledged(control, m.value);
  }
  /** The engine's command recognizer runs on the acknowledged interval; a press or release never waits for the engine. */
  function pttAcknowledged(control: QueuedControl, value: unknown): void {
    toEngine({ cmd: 'ptt_acknowledged', state: control.args.on ? 'down' : 'up', call_id: control.expected_call_id,
      capture_instance: control.expected_capture_instance, value: value ?? null });
  }
  function flush(): void {
    const s = capture.socket;
    if (!s || !identified) return;
    for (const control of controls.ready()) s.write(encodeLine(controlLine(control)));
  }
  setInterval(() => { for (const r of controls.expire(Date.now())) report(r); }, EXPIRY_SWEEP_MS).unref();

  // Commands from the windows: voice commands to capture, everything else to the engine.
  process.stdin.on('data', lineSplitter(tunables.ipc.max_line_bytes, (line) => {
    const cmd = parse(line);
    if (!cmd) return;
    const voice = windowCommand(cmd);
    if (voice === null) { toEngine(cmd); return; }
    if ('refused' in voice) { out({ type: 'voice_control_result', id: null, cmd: voice.cmd, lane: null, target: null, ok: false, err: voice.refused, state_revision: null }); return; }
    const submitted = controls.submit(voice.request, identity, Date.now());
    if (!submitted.ok) { report(submitted.resolution); return; }
    for (const r of submitted.superseded) report(r);
    flush();
  }, () => out({ type: 'voice_control_result', id: null, cmd: '', lane: null, target: null, ok: false, err: 'line_too_long', state_revision: null })));
}
