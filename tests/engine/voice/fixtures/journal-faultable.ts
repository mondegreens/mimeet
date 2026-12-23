import { EventEmitter } from 'node:events';
import { JournalError, MemoryJournal, type JournalLane, type JournalOperation, type JournalRecord } from './journal-memory.ts';

export type FaultRule = {
  matches: (lane: JournalLane, command: JournalOperation) => boolean;
  reason: string;
  remaining: number;
};

export function commitsKeyWithPrefix(prefix: string): FaultRule['matches'] {
  return (_lane, command) => command.op === 'commit' && command.records.some((record) => record.key.startsWith(prefix));
}

export class WorkerJournal extends MemoryJournal {
  readonly emitter = new EventEmitter();
  faulted = false;
  private readonly rules: FaultRule[] = [];
  private readonly replyHolds: { matches: FaultRule['matches']; skip: number; gate: Promise<void> }[] = [];

  failWhen(matches: FaultRule['matches'], reason: string, times = Number.POSITIVE_INFINITY): FaultRule {
    const rule = { matches, reason, remaining: times };
    this.rules.push(rule);
    return rule;
  }

  /** Holds the reply to a matching request until the returned function runs: the first `skip` matches pass, the next one waits. */
  holdWhen(matches: FaultRule['matches'], skip = 0): () => void {
    let release!: () => void;
    const hold = { matches, skip, gate: new Promise<void>((resolve) => { release = resolve; }) };
    this.replyHolds.push(hold);
    return () => { const at = this.replyHolds.indexOf(hold); if (at >= 0) this.replyHolds.splice(at, 1); release(); };
  }

  stopFailing(rule: FaultRule): void {
    const at = this.rules.indexOf(rule);
    if (at >= 0) this.rules.splice(at, 1);
  }

  fatal(reason: string): void {
    this.faulted = true;
    this.emitter.emit('fatal', reason);
  }

  laneTimeout(lane: JournalLane): void {
    this.emitter.emit('lane_timeout', lane);
  }

  on(name: string, listener: (...args: never[]) => void): this {
    this.emitter.on(name, listener as (...args: unknown[]) => void);
    return this;
  }

  once(name: string, listener: (...args: never[]) => void): this {
    this.emitter.once(name, listener as (...args: unknown[]) => void);
    return this;
  }

  off(name: string, listener: (...args: never[]) => void): this {
    this.emitter.off(name, listener as (...args: unknown[]) => void);
    return this;
  }

  async start(): Promise<void> {}

  async request(lane: JournalLane, command: JournalOperation): Promise<unknown> {
    if (this.faulted) throw new JournalError('journal_unavailable');
    for (const rule of [...this.rules]) {
      if (!rule.matches(lane, command)) continue;
      rule.remaining -= 1;
      if (rule.remaining <= 0) this.rules.splice(this.rules.indexOf(rule), 1);
      throw new JournalError(rule.reason);
    }
    for (const hold of [...this.replyHolds]) {
      if (!hold.matches(lane, command)) continue;
      if (hold.skip > 0) { hold.skip -= 1; continue; }
      this.replyHolds.splice(this.replyHolds.indexOf(hold), 1);
      await hold.gate;
    }
    if (command.op === 'snapshot') return this.snapshotWithRevisions(lane, command);
    return super.request(lane, command);
  }

  private async snapshotWithRevisions(lane: JournalLane, command: Extract<JournalOperation, { op: 'snapshot' }>): Promise<{ revision: number }> {
    await super.request(lane, { op: 'read_snapshot', key: command.key });
    const current = this.snapshotOf(command.key);
    const stored = current === undefined ? 0 : current.revision;
    const next = command.expected_revision + 1;
    if (stored === next && JSON.stringify(current?.payload) === JSON.stringify(command.payload)) return { revision: stored };
    if (stored !== command.expected_revision) throw new JournalError('journal_revision_conflict');
    this.seedSnapshot(lane, command.key, command.payload);
    return { revision: next };
  }

  recordsOfKind(kind: JournalRecord['kind']): JournalRecord[] {
    return this.eventsOfKind(kind).map((event) => ({ key: event.key, lane: event.lane, kind: event.kind, payload: event.payload }));
  }

  dumpedText(): string {
    return JSON.stringify(this.allEvents());
  }
}
