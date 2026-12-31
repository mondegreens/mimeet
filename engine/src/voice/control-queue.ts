// The attach child's mailbox of voice controls for capture. Each control is bound to the call and capture instance it was chosen
// for, carries a fresh id and the next control sequence, and resolves exactly once: acknowledged by capture, superseded by a newer
// choice for its lane, expired, or refused because the call changed. Every resolution goes back to the window; none is silent.
import { randomUUID } from 'node:crypto';
import { PROTOCOL_VERSION, type Reason, type VoiceLane } from './interfaces.ts';

export type VoiceCommandName = 'voice_status' | 'voice_speak' | 'voice_listen' | 'voice_own' | 'voice_off' | 'voice_ptt' | 'voice_live_volume'
  | 'voice_replay' | 'recording_stop';
export type VoiceCommandArgs = { target?: string; lane?: VoiceLane; on?: boolean; interval_id?: string; volume?: number };
export type VoiceRequest = { cmd: VoiceCommandName; args: VoiceCommandArgs };
export type CaptureIdentity = { call_id: string | null; capture_instance: string };
export type QueuedControl = VoiceRequest & {
  id: string; control_seq: number; expected_call_id: string | null; expected_capture_instance: string | null;
  created_ms: number; priority: boolean; sent: boolean;
};
export type ControlResolution = { control: QueuedControl; ok: boolean; err: Reason | null; state_revision: number | null; value?: unknown };
export type SubmitResult = { ok: true; control: QueuedControl; superseded: ControlResolution[] } | { ok: false; resolution: ControlResolution };

const CALL_BOUND: ReadonlySet<VoiceCommandName> = new Set(['voice_speak', 'voice_listen', 'voice_own', 'voice_off', 'voice_ptt', 'voice_live_volume',
  'voice_replay']);

/** Controls that act natively and are never dropped or expired while their call stands. Presses travel with releases, and one
 *  volume with the next, so they keep their order. */
export function isPriority(request: VoiceRequest): boolean {
  return request.cmd === 'voice_own' || request.cmd === 'voice_off' || request.cmd === 'voice_ptt'
    || request.cmd === 'voice_live_volume' || request.cmd === 'recording_stop';
}
/** The lane whose target a control decides (one unsent target-class control per lane), null for the others. */
export function laneDecided(request: VoiceRequest): VoiceLane | null {
  if (request.cmd === 'voice_speak' || request.cmd === 'voice_own') return 'speak';
  if (request.cmd === 'voice_listen') return 'listen';
  if (request.cmd === 'voice_off') return request.args.lane ?? null;
  return null;
}

/** The command line for a control. */
export function controlLine(control: QueuedControl): Record<string, unknown> {
  return { v: PROTOCOL_VERSION, type: 'cmd', id: control.id, cmd: control.cmd, args: control.args,
    expected_call_id: control.expected_call_id, expected_capture_instance: control.expected_capture_instance, control_seq: control.control_seq };
}

export type VoiceControlQueueOptions = { timeoutMs: number; capacity: number; newId?: () => string };

export class VoiceControlQueue {
  private readonly entries: QueuedControl[] = [];
  private seq = 0;
  private readonly timeoutMs: number;
  private readonly capacity: number;
  private readonly newId: () => string;

  constructor(options: VoiceControlQueueOptions) {
    this.timeoutMs = options.timeoutMs; this.capacity = options.capacity; this.newId = options.newId ?? randomUUID;
  }

  get size(): number { return this.entries.length; }

  /** A status request: needs no call, changes nothing, so it is sent at once and never queued. */
  statusLine(): Record<string, unknown> {
    return { v: PROTOCOL_VERSION, type: 'cmd', id: this.newId(), cmd: 'voice_status', args: {}, expected_call_id: null,
      expected_capture_instance: null, control_seq: ++this.seq };
  }

  submit(request: VoiceRequest, identity: CaptureIdentity | null, nowMs: number): SubmitResult {
    const control: QueuedControl = { ...request, id: this.newId(), control_seq: ++this.seq, expected_call_id: identity?.call_id ?? null,
      expected_capture_instance: identity?.capture_instance ?? null, created_ms: nowMs, priority: isPriority(request), sent: false };
    const refuse = (err: Reason): SubmitResult => ({ ok: false, resolution: { control, ok: false, err, state_revision: null } });
    if (identity && CALL_BOUND.has(request.cmd) && identity.call_id === null) return refuse('stale_call');
    const lane = laneDecided(request);
    const replaced = lane ? this.entries.findIndex((e) => !e.sent && laneDecided(e) === lane) : -1;
    if (this.entries.length - (replaced >= 0 ? 1 : 0) >= this.capacity) return refuse('queue_full');
    const superseded: ControlResolution[] = replaced >= 0
      ? [{ control: this.entries.splice(replaced, 1)[0]!, ok: false, err: 'prepare_superseded', state_revision: null }] : [];
    this.entries.push(control);
    return { ok: true, control, superseded };
  }

  /** Unsent controls in sending order (priority first, then as submitted), marked sent. */
  ready(): QueuedControl[] {
    const out = this.entries.filter((e) => !e.sent).sort((a, b) => Number(b.priority) - Number(a.priority) || a.control_seq - b.control_seq);
    for (const control of out) control.sent = true;
    return out;
  }

  acknowledge(id: string): QueuedControl | null {
    const index = this.entries.findIndex((e) => e.id === id);
    return index < 0 ? null : this.entries.splice(index, 1)[0]!;
  }

  /** Capture's connection closed: every sent control goes out again, with the same id, on the next connection. */
  connectionLost(): void { for (const control of this.entries) control.sent = false; }

  /** Non-priority controls, and any control still waiting for capture's first identity, end after the timeout. */
  expire(nowMs: number): ControlResolution[] {
    return this.take((e) => (!e.priority || e.expected_capture_instance === null) && nowMs - e.created_ms >= this.timeoutMs, 'control_expired');
  }

  /** The identity capture reports. A control chosen before any identity was known binds to this first one (refused when it names no
  *  call and the control needs one); a control chosen for another call or capture instance never acts on this one. */
  identityChanged(identity: CaptureIdentity): ControlResolution[] {
    const unbound = (e: QueuedControl) => e.expected_capture_instance === null;
    const refused = this.take((e) => unbound(e) ? CALL_BOUND.has(e.cmd) && identity.call_id === null
      : e.expected_capture_instance !== identity.capture_instance || ((CALL_BOUND.has(e.cmd) || e.expected_call_id !== null) && e.expected_call_id !== identity.call_id), 'stale_call');
    for (const e of this.entries) if (unbound(e)) { e.expected_call_id = identity.call_id; e.expected_capture_instance = identity.capture_instance; }
    return refused;
  }

  private take(match: (control: QueuedControl) => boolean, err: Reason): ControlResolution[] {
    const out: ControlResolution[] = [];
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const control = this.entries[i]!;
      if (match(control)) { this.entries.splice(i, 1); out.unshift({ control, ok: false, err, state_revision: null }); }
    }
    return out;
  }
}
