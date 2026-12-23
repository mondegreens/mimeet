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

export type PressureReason = 'journal_mailbox_full' | 'journal_lane_full' | 'journal_timeout';
export type StoredEvent = { cursor: number; key: string; lane: JournalLane; kind: JournalKind; payload: unknown };
export type StoredSnapshot = { key: string; lane: JournalLane; revision: number; payload: unknown };

export const MAX_RECORDS_PER_COMMIT = 64;
export const MAX_COMMIT_BYTES = 1024 * 1024;
export const MAX_REPLAY_LIMIT = 64;

export class JournalError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined';
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
}

type Pressure = { reason: PressureReason; remaining: number };

export class MemoryJournal {
  readonly timeline: string[];
  readonly commitLog: { lane: JournalLane; keys: string[]; at: number }[] = [];
  readonly requestLog: { lane: JournalLane; op: string }[] = [];
  private readonly events = new Map<string, StoredEvent & { digest: string }>();
  private readonly byCursor: StoredEvent[] = [];
  private readonly snapshots = new Map<string, StoredSnapshot>();
  private readonly consumers = new Map<string, number>();
  private readonly pressure = new Map<JournalLane, Pressure>();
  private readonly holds = new Map<JournalLane, Promise<void>>();
  private nextCursor = 1;
  private closed = false;
  private clock = 0;

  constructor(timeline: string[] = []) {
    this.timeline = timeline;
  }

  injectPressure(lane: JournalLane, reason: PressureReason, requests = Number.POSITIVE_INFINITY): void {
    this.pressure.set(lane, { reason, remaining: requests });
  }

  clearPressure(lane: JournalLane): void {
    this.pressure.delete(lane);
  }

  holdReplies(lane: JournalLane): () => void {
    let release!: () => void;
    this.holds.set(lane, new Promise<void>((resolve) => { release = () => { this.holds.delete(lane); resolve(); }; }));
    return release;
  }

  async request(lane: JournalLane, command: JournalOperation): Promise<unknown> {
    if (this.closed) throw new JournalError('journal_unavailable');
    this.requestLog.push({ lane, op: command.op });
    const hold = this.holds.get(lane);
    if (hold !== undefined) await hold;
    this.throwIfPressured(lane, command);
    switch (command.op) {
      case 'commit': return this.commitNow(lane, command.records);
      case 'snapshot': return this.snapshotNow(command);
      case 'read_snapshot': return this.snapshots.get(command.key) ?? null;
      case 'record': return this.events.get(command.key) ?? null;
      case 'replay': return this.replayNow(command);
      case 'consumer_ack': return this.ackNow(command.consumer, command.cursor);
      case 'consumer_cursor': return { cursor: this.consumers.get(command.consumer) ?? 0 };
      case 'close': this.closed = true; return { closed: true };
    }
  }

  // The journal port the worker, the spool and the outbox call, with the journal thread's answers (cursors, revision, events, cursor).
  async commit(lane: JournalLane, records: JournalRecord[]): Promise<number[]> {
    return (await this.request(lane, { op: 'commit', records }) as { cursors: number[] }).cursors;
  }

  async snapshot(key: string, lane: JournalLane, expectedRevision: number, payload: unknown): Promise<number> {
    return (await this.request(lane, { op: 'snapshot', key, lane, expected_revision: expectedRevision, payload }) as { revision: number }).revision;
  }

  async readSnapshot(key: string): Promise<StoredSnapshot | null> {
    return await this.request('shared', { op: 'read_snapshot', key }) as StoredSnapshot | null;
  }

  async record(key: string): Promise<StoredEvent | null> {
    const stored = await this.request('shared', { op: 'record', key }) as (StoredEvent & { digest?: string }) | null;
    if (stored === null) return null;
    const { digest: _digest, ...event } = stored;
    return event;
  }

  async replay(after: number, limit: number, kinds?: JournalKind[]): Promise<StoredEvent[]> {
    return (await this.request('shared', { op: 'replay', after, limit, kinds }) as { events: StoredEvent[] }).events;
  }

  async consumerAck(consumer: string, cursor: number): Promise<void> {
    await this.request('shared', { op: 'consumer_ack', consumer, cursor });
  }

  async consumerCursor(consumer: string): Promise<number> {
    return (await this.request('shared', { op: 'consumer_cursor', consumer }) as { cursor: number }).cursor;
  }

  close(): Promise<unknown> {
    return this.request('shared', { op: 'close' });
  }

  private throwIfPressured(lane: JournalLane, command: JournalOperation): void {
    if (command.op !== 'commit' && command.op !== 'snapshot') return;
    const active = this.pressure.get(lane);
    if (active === undefined) return;
    if (active.remaining !== Number.POSITIVE_INFINITY) {
      active.remaining -= 1;
      if (active.remaining <= 0) this.pressure.delete(lane);
    }
    throw new JournalError(active.reason);
  }

  private commitNow(lane: JournalLane, records: JournalRecord[]): { cursors: number[]; cursor: number } {
    if (records.length > MAX_RECORDS_PER_COMMIT) throw new JournalError('queue_full');
    if (Buffer.byteLength(JSON.stringify(records)) > MAX_COMMIT_BYTES) throw new JournalError('line_too_long');
    const staged = records.map((record) => ({ record, digest: canonical(record.payload) }));
    for (const { record, digest } of staged) {
      const existing = this.events.get(record.key);
      if (existing !== undefined && existing.digest !== digest) throw new JournalError('journal_identity_conflict');
    }
    const cursors: number[] = [];
    for (const { record, digest } of staged) {
      const existing = this.events.get(record.key);
      if (existing !== undefined) { cursors.push(existing.cursor); continue; }
      const stored = { cursor: this.nextCursor++, key: record.key, lane: record.lane, kind: record.kind, payload: record.payload, digest };
      this.events.set(record.key, stored);
      this.byCursor.push({ cursor: stored.cursor, key: stored.key, lane: stored.lane, kind: stored.kind, payload: stored.payload });
      cursors.push(stored.cursor);
    }
    this.commitLog.push({ lane, keys: records.map((r) => r.key), at: this.clock++ });
    this.timeline.push(`journal:${records.map((r) => r.key).join('|')}`);
    return { cursors, cursor: cursors[cursors.length - 1] ?? 0 };
  }

  private snapshotNow(command: Extract<JournalOperation, { op: 'snapshot' }>): { revision: number } {
    const current = this.snapshots.get(command.key);
    const currentRevision = current === undefined ? 0 : current.revision;
    if (command.expected_revision !== currentRevision) throw new JournalError('journal_identity_conflict');
    const stored = { key: command.key, lane: command.lane, revision: currentRevision + 1, payload: command.payload };
    this.snapshots.set(command.key, stored);
    return { revision: stored.revision };
  }

  private replayNow(command: Extract<JournalOperation, { op: 'replay' }>): { events: StoredEvent[]; more: boolean; through_cursor: number } {
    const limit = Math.min(command.limit, MAX_REPLAY_LIMIT);
    const matching = this.byCursor.filter((event) => event.cursor > command.after && (command.kinds === undefined || command.kinds.includes(event.kind)));
    const page = matching.slice(0, limit);
    return { events: page, more: matching.length > page.length, through_cursor: page.length > 0 ? page[page.length - 1].cursor : command.after };
  }

  private ackNow(consumer: string, cursor: number): { cursor: number } {
    const stored = Math.max(this.consumers.get(consumer) ?? 0, cursor);
    this.consumers.set(consumer, stored);
    return { cursor: stored };
  }

  eventsOfKind(kind: JournalKind): StoredEvent[] {
    return this.byCursor.filter((event) => event.kind === kind);
  }

  eventByKey(key: string): StoredEvent | undefined {
    return this.byCursor.find((event) => event.key === key);
  }

  keysWithPrefix(prefix: string): string[] {
    return this.byCursor.filter((event) => event.key.startsWith(prefix)).map((event) => event.key);
  }

  snapshotOf(key: string): StoredSnapshot | undefined {
    return this.snapshots.get(key);
  }

  snapshotKeysWithPrefix(prefix: string): string[] {
    return [...this.snapshots.keys()].filter((key) => key.startsWith(prefix));
  }

  seedEvent(lane: JournalLane, record: JournalRecord): number {
    return this.commitNow(lane, [record]).cursor;
  }

  seedSnapshot(lane: JournalLane, key: string, payload: unknown): void {
    this.snapshots.set(key, { key, lane, revision: (this.snapshots.get(key)?.revision ?? 0) + 1, payload });
  }

  /** Forgets a snapshot, as if the write that made it never became durable. */
  dropSnapshot(key: string): void {
    this.snapshots.delete(key);
  }

  consumerCursorNow(consumer: string): number {
    return this.consumers.get(consumer) ?? 0;
  }

  allEvents(): StoredEvent[] {
    return [...this.byCursor];
  }
}
