// The worker-side client of the journal thread. Each lane has its own bounded mailbox, served round robin, so one lane's burst
// fills only its own mailbox. A reply that does not come in time rejects that request and fences the lane that asked; a thread that
// fails or exits rejects everything, once, and the worker stops relying on it.
import { EventEmitter } from 'node:events';
import { Worker } from 'node:worker_threads';
import { journalJSON, journalLimits } from './journal-protocol.ts';
import {
  InterfaceError,
  type JournalEvent, type JournalKind, type JournalLane, type JournalOperation, type JournalPort, type JournalRecord, type JournalReply,
  type JournalSnapshot, type JournalThreadNotice, type VoiceTunables,
} from './interfaces.ts';

type Pending = { id: number; lane: JournalLane; command: JournalOperation; bytes: number; resolve: (value: unknown) => void; reject: (error: Error) => void };
export type JournalOptions = { file: string; callId: string; tunables: VoiceTunables; workerUrl?: URL };
const LANES: readonly JournalLane[] = ['speak', 'listen', 'shared', 'terminal'];

/** Source checkout: the TypeScript entry beside this file; app bundle: the journal entry shipped beside the voice worker. */
export function journalWorkerUrl(moduleUrl = import.meta.url): URL {
  return moduleUrl.endsWith('.ts') ? new URL('./journal-worker.ts', moduleUrl) : new URL('./voice-journal-worker.mjs', moduleUrl);
}

export class VoiceJournal extends EventEmitter implements JournalPort {
  private readonly o: JournalOptions;
  private readonly t: VoiceTunables['journal'];
  private worker: Worker | null = null;
  private readonly queues: Record<JournalLane, Pending[]> = { speak: [], listen: [], shared: [], terminal: [] };
  private readonly bytes: Record<JournalLane, number> = { speak: 0, listen: 0, shared: 0, terminal: 0 };
  private active: Pending | null = null;
  /** a request whose reply timed out: the thread is serial, so nothing else is sent until its late reply arrives */
  private stale: number | null = null;
  private timer: NodeJS.Timeout | undefined;
  private next = 1;
  private round = 0;
  private ready = false;
  private failure: string | null = null;
  private closing = false;
  constructor(o: JournalOptions) {
    super(); this.o = o; this.t = o.tunables.journal;
    this.on('error', () => {});
  }
  get faulted(): string | null { return this.failure; }
  /** Starts the thread; resolves on its ready notice, rejects `journal_unavailable` (or `journal_wrong_call`) otherwise. */
  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const worker = new Worker(this.o.workerUrl ?? journalWorkerUrl(), {
        workerData: { file: this.o.file, call_id: this.o.callId, limits: journalLimits(this.o.tunables) }, env: {},
      });
      this.worker = worker;
      const startTimer = setTimeout(() => { this.fail('journal_unavailable'); reject(new InterfaceError('journal_unavailable', 'start timeout')); }, this.t.reply_timeout_ms);
      worker.on('message', (m: JournalReply | JournalThreadNotice) => {
        if ('fatal' in m) { clearTimeout(startTimer); this.fail(m.fatal); reject(new InterfaceError(m.fatal)); return; }
        if ('ready' in m) { clearTimeout(startTimer); this.ready = true; resolve(); this.pump(); return; }
        this.reply(m);
      });
      worker.on('error', (e) => { clearTimeout(startTimer); this.fail('journal_unavailable', String(e)); reject(new InterfaceError('journal_unavailable')); });
      worker.on('exit', () => { clearTimeout(startTimer); if (!this.closing) { this.fail('journal_unavailable', 'thread exited'); reject(new InterfaceError('journal_unavailable')); } });
    });
  }
  private reply(m: JournalReply): void {
    if (this.stale !== null && m.id === this.stale) { this.stale = null; clearTimeout(this.timer); this.pump(); return; }
    const p = this.active;
    if (!p || p.id !== m.id) { this.fail('journal_unavailable', 'reply identity'); return; }
    clearTimeout(this.timer); this.active = null;
    this.bytes[p.lane] -= p.bytes;
    if (m.ok) p.resolve(m.value); else p.reject(new InterfaceError(m.error));
    this.pump();
  }
  private fail(reason: string, detail?: string): void {
    if (this.failure) return;
    this.failure = reason; clearTimeout(this.timer);
    // every pending and later request is refused as unavailable; the reason the thread stopped stays in `faulted` and the event
    const error = new InterfaceError('journal_unavailable', detail ?? reason);
    this.active?.reject(error); this.active = null;
    for (const lane of LANES) { for (const p of this.queues[lane].splice(0)) p.reject(error); this.bytes[lane] = 0; }
    this.emit('fatal', reason);
    void this.worker?.terminate();
  }
  private onTimeout(p: Pending): void {
    this.active = null; this.bytes[p.lane] -= p.bytes; this.stale = p.id;
    p.reject(new InterfaceError('journal_timeout'));
    this.emit('lane_timeout', p.lane);
    this.timer = setTimeout(() => this.fail('journal_unavailable', 'no reply after timeout'), this.t.reply_timeout_ms);
  }
  private pump(): void {
    if (this.failure || !this.ready || this.active || this.stale !== null) return;
    for (let i = 0; i < LANES.length; i++) {
      const index = (this.round + i) % LANES.length, lane = LANES[index]!;
      const p = this.queues[lane].shift();
      if (!p) continue;
      this.round = (index + 1) % LANES.length; this.active = p;
      this.timer = setTimeout(() => this.onTimeout(p), this.t.reply_timeout_ms);
      this.worker!.postMessage({ id: p.id, lane: p.lane, command: p.command });
      return;
    }
  }
  private request(lane: JournalLane, command: JournalOperation): Promise<unknown> {
    if (this.failure) return Promise.reject(new InterfaceError('journal_unavailable', this.failure));
    if (this.closing && command.op !== 'close') return Promise.reject(new InterfaceError('journal_unavailable', 'closing'));
    let encoded: string;
    try { encoded = journalJSON(command); } catch { return Promise.reject(new InterfaceError('decode_error', 'journal command')); }
    const bytes = Buffer.byteLength(encoded);
    const held = this.queues[lane].length + (this.active?.lane === lane ? 1 : 0);
    if (held >= this.t.mailbox_requests || this.bytes[lane] + bytes > this.t.mailbox_bytes) return Promise.reject(new InterfaceError('journal_mailbox_full'));
    return new Promise((resolve, reject) => {
      this.bytes[lane] += bytes;
      this.queues[lane].push({ id: this.next++, lane, command, bytes, resolve, reject });
      this.pump();
    });
  }
  async commit(lane: JournalLane, records: JournalRecord[]): Promise<number[]> { return await this.request(lane, { op: 'commit', records }) as number[]; }
  async snapshot(key: string, lane: JournalLane, expectedRevision: number, payload: unknown): Promise<number> {
    return await this.request(lane, { op: 'snapshot', key, lane, expected_revision: expectedRevision, payload }) as number;
  }
  async readSnapshot(key: string, lane: JournalLane = 'shared'): Promise<JournalSnapshot | null> {
    return await this.request(lane, { op: 'read_snapshot', key }) as JournalSnapshot | null;
  }
  async record(key: string, lane: JournalLane = 'shared'): Promise<JournalEvent | null> {
    return await this.request(lane, { op: 'record', key }) as JournalEvent | null;
  }
  async replay(after: number, limit: number, kinds?: JournalKind[], lane: JournalLane = 'shared'): Promise<JournalEvent[]> {
    return await this.request(lane, { op: 'replay', after, limit, ...(kinds ? { kinds } : {}) }) as JournalEvent[];
  }
  async consumerAck(consumer: string, cursor: number): Promise<void> { await this.request('shared', { op: 'consumer_ack', consumer, cursor }); }
  async consumerCursor(consumer: string): Promise<number> { return await this.request('shared', { op: 'consumer_cursor', consumer }) as number; }
  /** Finishes queued work and closes the database within `timeoutMs`; past it the thread is terminated. */
  async close(timeoutMs: number): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    const bound = new Promise<void>((resolve) => setTimeout(resolve, timeoutMs).unref());
    if (!this.failure) await Promise.race([this.request('terminal', { op: 'close' }).catch(() => undefined), bound]);
    clearTimeout(this.timer);
    await this.worker?.terminate();
  }
}
