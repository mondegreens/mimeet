import fs from 'node:fs';

type Message = Record<string, any>;
type AnyFn = (...args: any[]) => any;

export type CancelResultBody = { fenced_at_frame: number; irrevocable_frames: number; effect_state_revoked: boolean; status: 'zero_output' | 'partial' | 'unknown' };
export type CancelPolicy = (request: Message) => CancelResultBody | null;
export type WorkerHandlers = {
  cancelStatusReply: AnyFn; progress: AnyFn; receipt: AnyFn; pinResult: AnyFn;
};

export const ZERO_OUTPUT: CancelResultBody = { fenced_at_frame: 0, irrevocable_frames: 0, effect_state_revoked: true, status: 'zero_output' };
export const UNKNOWN_STATUS: CancelResultBody = { fenced_at_frame: 0, irrevocable_frames: 0, effect_state_revoked: false, status: 'unknown' };

/** The parents a lane of real capture can hold at once (VoicePlayback.slotsPerLane). */
export const CAPTURE_SLOTS = 16;

export function parseParentKey(key: string): { callId: string; lane: string; parentId: string; attempt: number; outputEpoch: number } {
  const [callId, lane, parentId, attempt, outputEpoch] = JSON.parse(key) as [string, string, string, number, number];
  return { callId, lane, parentId, attempt, outputEpoch };
}

export class FakeCapture {
  readonly sent: Message[] = [];
  readonly readErrors: string[] = [];
  readonly timeline: string[];
  readonly blockBytes = new Map<string, Buffer>();
  alive = true;
  cancelPolicy: CancelPolicy | null = null;
  autoRender = false;
  autoPin = true;
  /** parents a block arrived for, and those of them not yet played out: real capture holds sixteen of these a lane */
  private readonly seen = new Set<string>();
  private readonly waiting = new Map<string, string>();
  /** parents this capture stopped and proved silent: no frame of them was ever played */
  readonly silent = new Set<string>();
  renderHostNs: (() => bigint) | null = null;
  private worker: WorkerHandlers | null = null;
  private ids = { callId: 'call-1', captureInstance: 'capture-instance-1' };
  private receiptCounter = 0;

  constructor(timeline: string[] = []) {
    this.timeline = timeline;
  }

  attach(worker: WorkerHandlers, ids: { callId: string; captureInstance: string }): void {
    this.worker = worker;
    this.ids = ids;
  }

  send = (message: Message): boolean => {
    if (!this.alive) return false;
    this.sent.push(message);
    this.timeline.push(`capture:${String(message.type)}`);
    this.react(message);
    return true;
  };

  /** Parents a test says capture already holds. */
  hold(parentKeys: string[]): void {
    for (const key of parentKeys) if (!this.seen.has(key)) { this.seen.add(key); this.waiting.set(key, parseParentKey(key).lane); }
  }

  /** Phrases given to capture on a lane, each once, in the order capture plays them. */
  playOrder(lane: string): string[] {
    return [...this.seen].filter((key) => parseParentKey(key).lane === lane);
  }

  private react(message: Message): void {
    if (message.type === 'pcm_block') this.readBlock(message.block);
    if (message.type === 'cancel_status' && this.cancelPolicy !== null) {
      // real capture holds no record of a parent it was never given a block of, and says so
      const result = this.seen.has(String(message.parent_key)) ? this.cancelPolicy(message) : UNKNOWN_STATUS;
      if (result?.status === 'zero_output') this.silent.add(String(message.parent_key));
      if (result !== null) queueMicrotask(() => { void this.worker?.cancelStatusReply({ type: 'cancel_status_reply', request_id: message.request_id, parent_key: message.parent_key, result: { parent_key: message.parent_key, ...result } }); });
    }
    if (message.type === 'source_pin' && this.autoPin) queueMicrotask(() => { void this.worker?.pinResult({ type: 'source_pin_result', pin_id: message.pin_id, ok: true }); });
    if (message.type === 'parent_end' && message.generation === 'complete' && this.autoRender) {
      const frames = Number(message.final_frame_count);
      queueMicrotask(() => { void this.worker?.receipt({ type: 'receipt', request_id: `receipt-${this.receiptCounter}`, receipt: this.terminalReceipt(message.parent_key, { rendered: frames, written: frames }) }); });
    }
  }

  private readBlock(block: Message): void {
    const name = `${block.parent_id}:${block.attempt}:${block.first_frame}`;
    const key = JSON.stringify([block.call_id, block.lane, block.parent_id, block.attempt, block.output_epoch]);
    if (!this.seen.has(key)) {
      this.seen.add(key); this.waiting.set(key, String(block.lane));
      if ([...this.waiting.values()].filter((lane) => lane === block.lane).length > CAPTURE_SLOTS) this.readErrors.push(`${name}: queue_full, no slot for another phrase`);
    }
    try {
      const all = fs.readFileSync(block.file);
      const slice = all.subarray(block.byte_offset, block.byte_offset + block.byte_count);
      if (block.written !== true) this.readErrors.push(`${name}: descriptor is not marked written`);
      if (slice.length !== block.byte_count) this.readErrors.push(`${name}: short read ${slice.length} of ${block.byte_count}`);
      this.blockBytes.set(name, Buffer.from(slice));
    } catch (error) {
      this.readErrors.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  of(type: string): Message[] {
    return this.sent.filter((message) => message.type === type);
  }

  blocks(parentId?: string, attempt?: number): Message[] {
    return this.of('pcm_block').map((message) => message.block as Message).filter((block) => (parentId === undefined || block.parent_id === parentId) && (attempt === undefined || block.attempt === attempt));
  }

  parentEnds(): Message[] {
    return this.of('parent_end');
  }

  parentIds(): string[] {
    return [...new Set(this.blocks().map((block) => String(block.parent_id)))];
  }

  pcmOf(parentId: string, attempt = 0): Buffer {
    const blocks = this.blocks(parentId, attempt);
    let expected = 0;
    const parts: Buffer[] = [];
    for (const block of blocks) {
      if (block.first_frame !== expected) throw new Error(`parent ${parentId} has a gap or overlap at frame ${expected}: next block starts at ${block.first_frame}`);
      const bytes = this.blockBytes.get(`${block.parent_id}:${block.attempt}:${block.first_frame}`);
      if (bytes === undefined) throw new Error(`block ${block.first_frame} of ${parentId} was never read`);
      parts.push(bytes);
      expected += block.frame_count;
    }
    return Buffer.concat(parts);
  }

  framesWritten(parentId: string, attempt = 0): number {
    return this.blocks(parentId, attempt).reduce((sum, block) => sum + Number(block.frame_count), 0);
  }

  statuses(lane: string): Message[] {
    return this.of('lane_status').filter((message) => message.lane === lane);
  }

  laneFaults(lane?: string): Message[] {
    return this.of('lane_fault').filter((message) => lane === undefined || message.lane === lane);
  }

  receiptFor(parentKey: string, o: { rendered: number; written?: number; durable?: number; kind?: 'progress' | 'terminal'; fence?: { kind: string; complete: boolean }; uncertain?: { first: number; end_exclusive: number } | null; discarded?: { first: number; end_exclusive: number } | null; failure?: string | null; hostNs?: bigint; originCaptureInstance?: string }): Message {
    const { callId, captureInstance } = this.ids;
    const parent = parseParentKey(parentKey);
    if (o.kind !== 'progress') this.waiting.delete(parentKey);
    this.receiptCounter += 1;
    const written = o.written ?? o.rendered;
    return {
      receipt_id: `receipt-${this.receiptCounter}`, call_id: callId, capture_instance: captureInstance, lane: parent.lane, parent_key: parentKey, parent_id: parent.parentId,
      attempt: parent.attempt, output_epoch: parent.outputEpoch, kind: o.kind ?? 'terminal',
      counters: { written_through: written, durable_through: o.durable ?? 0, queued_through: o.rendered, device_accepted_through: o.rendered, rendered_through: o.rendered },
      discarded: o.discarded ?? null, uncertain: o.uncertain ?? null, fence: o.fence ?? { kind: 'none', complete: true }, origin_capture_instance: o.originCaptureInstance ?? captureInstance,
      post_effect_frames_rendered: null, failure: o.failure ?? null, host_ns: String(o.hostNs ?? this.renderHostNs?.() ?? process.hrtime.bigint()),
    };
  }

  terminalReceipt(parentKey: string, o: { rendered: number; written?: number; fence?: { kind: string; complete: boolean }; uncertain?: { first: number; end_exclusive: number } | null; hostNs?: bigint }): Message {
    return this.receiptFor(parentKey, { ...o, kind: 'terminal' });
  }

  progressReceipt(parentKey: string, o: { rendered: number; written?: number; durable?: number; hostNs?: bigint }): Message {
    return this.receiptFor(parentKey, { ...o, kind: 'progress' });
  }

  async deliverProgress(parentKey: string, o: { rendered: number; written?: number; durable?: number; hostNs?: bigint }): Promise<void> {
    await this.worker?.progress({ type: 'progress', receipt: this.progressReceipt(parentKey, o) });
  }

  async deliverTerminal(parentKey: string, o: { rendered: number; written?: number; fence?: { kind: string; complete: boolean }; uncertain?: { first: number; end_exclusive: number } | null; hostNs?: bigint }): Promise<void> {
    await this.worker?.receipt({ type: 'receipt', request_id: `receipt-request-${this.receiptCounter}`, receipt: this.terminalReceipt(parentKey, o) });
  }

  kill(): void {
    this.alive = false;
  }

  revive(): void {
    this.alive = true;
  }
}
