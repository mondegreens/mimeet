// The worker side of main's source stream. Every source event is durable in the journal before main hears of it; main asks for a
// replay after its last durable cursor, receives pages and then live events, and acknowledges a cursor only after its own durable
// consumption. The acknowledged cursor lives in the journal's consumers table, so consumption and cursor share one durability
// boundary and a replay never skips an unconsumed event.
import type { JournalEvent, JournalKind, JournalPort, SourceEventPayload, UsageRecord, WorkerToMain } from './interfaces.ts';
import type { ContentConflict, DispositionState, MetadataRevision, SampleRange, SourceFinal, SourceKind, VoiceLane, FinalKey } from './interfaces.ts';

export const MAIN_CONSUMER = 'main';
const SOURCE_KINDS: JournalKind[] = ['source_final', 'metadata', 'conflict', 'gap', 'disposition', 'usage'];

/** Dispositions of a phrase the listener did not hear as a whole. */
const NOT_HEARD: ReadonlySet<string> = new Set(['unsaid', 'faulted', 'partial', 'uncertain']);

/** The source event a journal record carries, or null for a record main does not consume. */
export function sourceEventOf(e: JournalEvent): SourceEventPayload | null {
  const id = e.key;
  switch (e.kind) {
    case 'source_final': return { kind: 'final', source_event_id: (e.payload as SourceFinal).source_event_id, final: e.payload as SourceFinal };
    case 'metadata': return { kind: 'metadata', source_event_id: id, revision: e.payload as MetadataRevision };
    case 'conflict': return { kind: 'conflict', source_event_id: id, conflict: e.payload as ContentConflict };
    case 'usage': return { kind: 'usage', source_event_id: id, usage: e.payload as UsageRecord };
    case 'gap': {
      const p = e.payload as { source_kind: SourceKind; interval?: SampleRange; reason?: string; from_owner?: string; to_owner?: string; boundary_sample?: number; final_ids?: FinalKey[] };
      if (id.startsWith('handoff:')) return { kind: 'handoff', source_event_id: id, source_kind: p.source_kind, from_owner: p.from_owner!, to_owner: p.to_owner!, boundary_sample: p.boundary_sample! };
      if (id.startsWith('correction:')) return { kind: 'correction_interval', source_event_id: id, source_kind: p.source_kind, interval: p.interval!, reason: p.reason!, ...(p.final_ids ? { final_ids: p.final_ids } : {}) };
      return { kind: 'gap', source_event_id: id, source_kind: p.source_kind, interval: p.interval!, reason: p.reason! };
    }
    case 'disposition': {
      const p = e.payload as { state: DispositionState; lane: VoiceLane; admission_id: string; final_ids?: FinalKey[]; reason: string };
      // the beginning of a phrase that no final went on from has no line of its own to mark
      return NOT_HEARD.has(p.state) && p.final_ids?.length !== 0 ? { kind: 'unsaid', source_event_id: id, lane: p.lane, admission_id: p.admission_id, final_ids: p.final_ids ?? [], reason: p.reason, state: p.state } : null;
    }
    default: return null;
  }
}

export type OutboxPeer = { send(message: WorkerToMain): boolean; close(): void };
type Waiting = { cursor: number; event: SourceEventPayload };
/** At most this many events wait for main. */
const WAITING_MAX = 1024;
export class SourceOutbox {
  private readonly journal: JournalPort;
  private readonly pageLimit: number;
  private peer: OutboxPeer | null = null;
  /** live publication starts only after the replay reached the journal's end, so main receives events in cursor order */
  private live = false;
  /** Events made durable while main is away or reading its replay. The replay brings those past main's cursor; one before it is a
   *  write whose reply was lost: it is confirmed again under its old cursor, after main has moved past it, and only this list has it. */
  private waiting: Waiting[] = [];
  private overflowed = false;
  constructor(journal: JournalPort, pageLimit: number) { this.journal = journal; this.pageLimit = pageLimit; }
  /** main_hello: replay from the later of the journal's durable cursor and main's own, page by page, then go live. */
  async attach(peer: OutboxPeer, requestId: string, afterCursor: number): Promise<void> {
    this.peer?.close();
    this.peer = peer; this.live = false; this.overflowed = false;
    const durable = await this.journal.consumerCursor(MAIN_CONSUMER);
    const start = Math.max(durable, afterCursor);
    let after = start;
    if (!this.deliver(peer, { type: 'reply', request_id: requestId, ok: true, value: { after_cursor: after } })) return;
    for (;;) {
      const page = await this.journal.replay(after, this.pageLimit, SOURCE_KINDS);
      if (this.peer !== peer) return;
      for (const e of page) { const event = sourceEventOf(e); if (event && !this.deliver(peer, { type: 'source_event', cursor: e.cursor, event })) return; }
      const through = page.at(-1)?.cursor ?? after;
      if (!this.deliver(peer, { type: 'replay_page_end', through_cursor: through, more: page.length === this.pageLimit })) return;
      after = through;
      if (page.length) continue;
      // the journal's end is reached: what was made durable meanwhile is sent in order, unless some of it was let go
      if (this.overflowed) { this.overflowed = false; this.waiting = this.waiting.filter((w) => w.cursor <= start); continue; }
      this.live = true;
      for (const w of this.waiting.splice(0)) if ((w.cursor > after || w.cursor <= start) && !this.send(w)) return;
      return;
    }
  }
  detach(peer: OutboxPeer): void { if (this.peer === peer) { this.peer = null; this.live = false; } }
  /** A record just made durable: sent live when main is past its replay, else kept until main has read that far. Main knows events
   *  by their identity, so one sent twice changes nothing there. */
  published(cursor: number, event: SourceEventPayload): void {
    if (this.live) this.send({ cursor, event }); else this.wait({ cursor, event });
  }
  private wait(w: Waiting): void {
    this.waiting.push(w);
    if (this.waiting.length > WAITING_MAX) { this.waiting.shift(); this.overflowed = true; }
  }
  private send(w: Waiting): boolean {
    if (this.peer && this.deliver(this.peer, { type: 'source_event', ...w })) return true;
    this.wait(w);
    return false;
  }
  /** A message main's socket would not take: main reconnects and replays from its acknowledged cursor, so nothing is skipped. */
  private deliver(peer: OutboxPeer, message: WorkerToMain): boolean {
    if (peer.send(message)) return true;
    if (this.peer === peer) { this.peer = null; this.live = false; }
    peer.close();
    return false;
  }
  /** consumer_ack: main's durable consumption reached `cursor`. */
  async acknowledged(cursor: number): Promise<void> { await this.journal.consumerAck(MAIN_CONSUMER, cursor); }
}
