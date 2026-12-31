// Main's durable consumer of the call worker's source stream. Main asks for a replay after its last durably consumed cursor, then
// receives live events. An event is acknowledged only after its durable effect succeeded; a failed effect drops the connection, so
// the event comes again on reconnect and the cursor never passes it. Every event is applied once: identities already in the
// transcript are skipped, so a replay repeats no append, no person write and no model task. Main never sends audio or source
// requests: besides its hello, acknowledgements and the call context, it only answers the worker's key requests.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { decodeWorkerToMain } from './decode.ts';
import { PROTOCOL_VERSION, sourceEventIdOfFinal, type GlossaryEntry, type MainToWorker, type ProviderName, type SourceContext, type SourceEventPayload,
  type VoiceEventPayload, type VoiceLane, type WorkerToMain } from './interfaces.ts';

export type ConsumerOptions = {
  socketPath: string; callId: string; captureInstance: () => string; liveDir: string; maxLineBytes: number; reconnectMs: number;
  /** durable consumption of one source event; throws when its durable effect failed */
  consume: (event: SourceEventPayload, cursor: number) => void;
  voiceEvent?: (lane: VoiceLane, event: VoiceEventPayload) => void;
  /** the call context sent after each hello */
  context: () => { glossary: GlossaryEntry[]; context: SourceContext };
  /** keys for the worker's request, read by main; never logged */
  keys: (vendors: ProviderName[]) => Promise<Partial<Record<ProviderName, string>>>;
  onSocket?: (socket: net.Socket | null) => void;
  log?: (e: Record<string, unknown>) => void;
};

export class VoiceSourceConsumer {
  /** the highest cursor whose event, and every event before it in this connection, was durably consumed */
  cursor = 0;
  readonly consumed = new Set<string>();
  counters = { consumed: 0, skipped_duplicate: 0, failures: 0, reconnects: 0, pages: 0, refused: 0 };
  private socket: net.Socket | null = null;
  private stopped = false;
  private seq = 0;
  private requestId = 0;
  /** the reason the last hello was refused for; null once one was accepted */
  private refusedFor: string | null = null;
  private readonly o: ConsumerOptions;
  constructor(o: ConsumerOptions) { this.o = o; this.load(); }
  /** What is already durable: every source event id and cursor the transcript file holds. */
  private load(): void {
    let text = '';
    try { text = fs.readFileSync(path.join(this.o.liveDir, 'transcript.jsonl'), 'utf8'); } catch { return; }
    for (const line of text.split('\n')) {
      if (!line) continue;
      let saved: Record<string, unknown>;
      try { saved = JSON.parse(line); } catch { continue; }
      if (typeof saved.source_event_id === 'string') this.consumed.add(`${saved.kind === 'source_metadata' ? 'meta' : 'line'}|${saved.source_event_id}|${saved.revision ?? 0}`);
      if (typeof saved.consumed_event_id === 'string') this.consumed.add(`event|${saved.consumed_event_id}`);
      if (Number.isSafeInteger(saved.projection_cursor) && (saved.projection_cursor as number) > this.cursor) this.cursor = saved.projection_cursor as number;
    }
  }
  start(): void { this.connect(); }
  stop(): void { this.stopped = true; this.socket?.destroy(); this.socket = null; this.o.onSocket?.(null); }
  private send(ws: net.Socket, m: MainToWorker): void {
    this.seq++;
    ws.write(JSON.stringify({ v: PROTOCOL_VERSION, call_id: this.o.callId, capture_instance: this.o.captureInstance(), worker_instance: null, seq: this.seq, ...m }) + '\n');
  }
  private connect(): void {
    if (this.stopped) return;
    const ws = net.createConnection(this.o.socketPath);
    let buffer = '';
    ws.on('connect', () => {
      this.socket = ws; this.seq = 0; this.o.onSocket?.(ws);
      this.send(ws, { type: 'main_hello', request_id: `main-${++this.requestId}`, consumer: 'main', after_cursor: this.cursor });
      const { glossary, context } = this.o.context();
      this.send(ws, { type: 'source_context', glossary, context });
    });
    ws.on('data', (data) => {
      buffer += data.toString('utf8');
      if (Buffer.byteLength(buffer) > this.o.maxLineBytes) { this.fail(ws, 'line_too_long'); return; }
      for (let end = buffer.indexOf('\n'); end >= 0 && !ws.destroyed; end = buffer.indexOf('\n')) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        let parsed: unknown;
        try { parsed = JSON.parse(line); } catch { this.fail(ws, 'decode_error'); return; }
        // a message that breaks its contract is skipped, not fatal: closing would replay the same event at every reconnect
        let m: WorkerToMain;
        try { m = decodeWorkerToMain(parsed); }
        catch (e) { this.counters.refused++; this.o.log?.({ type: 'voice_worker_message_refused', reason: String((e as Error).message).slice(0, 200) }); continue; }
        this.handle(ws, m);
      }
    });
    ws.on('error', () => { /* close follows */ });
    ws.on('close', () => {
      if (this.socket === ws) { this.socket = null; this.o.onSocket?.(null); }
      if (!this.stopped) { this.counters.reconnects++; setTimeout(() => this.connect(), this.o.reconnectMs).unref(); }
    });
  }
  private handle(ws: net.Socket, m: WorkerToMain): void {
    switch (m.type) {
      case 'source_event': this.onEvent(ws, m.event, m.cursor); return;
      case 'replay_page_end': this.counters.pages++; return;
      case 'voice_event':
        // a window or log consumer that fails never touches the durable stream: no cursor move, no reconnect
        try { this.o.voiceEvent?.(m.lane, m.event); }
        catch (e) { this.counters.failures++; this.o.log?.({ type: 'voice_event_consumer_fault', reason: String((e as Error)?.message ?? e).slice(0, 200) }); }
        return;
      case 'keys_request':
        void this.o.keys(m.vendors).then((keys) => { if (!ws.destroyed) this.send(ws, { type: 'keys_reply', request_id: m.request_id, keys }); },
          () => { if (!ws.destroyed) this.send(ws, { type: 'keys_reply', request_id: m.request_id, keys: {} }); });
        return;
      case 'reply':
        if (m.ok) { this.refusedFor = null; return; }
        // told once for each reason: the hello is said again until the call ends
        if (this.refusedFor !== m.error) { this.refusedFor = m.error; this.o.log?.({ type: 'voice_worker_refused', error: m.error }); }
        // the worker sends nothing on a connection whose hello it refused. After a restart in the middle of a call the first one is
        // often said before capture has told main which capture this is, so it is said again on a new connection
        ws.destroy();
        return;
      default: return;
    }
  }
  private identity(event: SourceEventPayload): string {
    if (event.kind === 'final') return `line|${event.source_event_id}|0`;
    if (event.kind === 'metadata') return `meta|${sourceEventIdOfFinal(event.revision.final)}|${event.revision.revision}`;
    return `event|${event.source_event_id}`;
  }
  private onEvent(ws: net.Socket, event: SourceEventPayload, cursor: number): void {
    const id = this.identity(event);
    if (this.consumed.has(id)) { this.counters.skipped_duplicate++; this.acknowledge(ws, cursor); return; }
    try { this.o.consume(event, cursor); }
    catch (error) { this.fail(ws, String(error instanceof Error ? error.message : error), cursor); return; }
    this.consumed.add(id); this.counters.consumed++;
    this.acknowledge(ws, cursor);
  }
  private acknowledge(ws: net.Socket, cursor: number): void {
    if (cursor <= this.cursor) return;
    this.cursor = cursor;
    this.send(ws, { type: 'consumer_ack', cursor });
  }
  /** The event at `cursor` was not consumed: nothing past it is acknowledged, the connection drops, the replay brings it again. */
  private fail(ws: net.Socket, reason: string, cursor?: number): void {
    this.counters.failures++;
    this.o.log?.({ type: 'voice_projection_fault', reason, cursor: cursor ?? null });
    ws.destroy();
  }
}
