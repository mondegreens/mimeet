// The worker's connection to local speech, on the processed source namespace only. Local speech cannot build a source reference, so
// the worker gives it the converted local views (in the hello and after every change) and local speech speaks in those views. Local
// finals are a recovery source the single owner decides about; a span request names its view, epoch and range, and local speech
// refuses a raw or mismatched view, a language outside its model's list, an evicted span or a full queue. Local speech's hello names
// its model and the languages it reads, which feed the source resolver. After local speech restarts the worker reconnects with the
// same call, and the owner asks again for the retained ranges local speech was carrying.
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { decodeLocalToWorker } from './decode.ts';
import { type LocalSpeechHello, type LocalToWorker, type LocalWord, type SampleRange, type SourceRef, type TranscribeSpan,
  type WorkerToLocal } from './interfaces.ts';

export type LocalEvents = {
  up: [];
  down: [];
  /** the local model's languages from local speech's hello; null while local speech is not reachable */
  languages: [readonly string[] | null];
  /** configuration keys local speech read with an invalid value */
  issues: [readonly string[]];
  /** a message from local speech that failed its field checks, with the field; it was not applied */
  refused: [string];
  final: [{ ref: SourceRef; job_id: string; words: LocalWord[]; range: SampleRange; model: string; language: string | null }];
  vad: [{ ref: SourceRef; range: SampleRange; speech: boolean }];
};
export type SpanResult = { ok: true; words: LocalWord[]; range: SampleRange } | { ok: false; reason: string };
export type LocalOptions = { socketPath: string; callId: string; buildSha: string; heartbeatMs: number; reconnectMs: number;
  queue: number; replyTimeoutMs: number; maxLineBytes: number };

/** The views local speech reads: converted local views of this call, never the processed master or a raw view. */
export function localViewsOf(views: readonly SourceRef[], callId: string): SourceRef[] {
  return views.filter((v) => v.call_id === callId && v.parent_view_id !== null && v.view_id.split(':')[1] === 'converted');
}

export class LocalRecovery extends EventEmitter<LocalEvents> {
  private readonly o: LocalOptions;
  private sock?: net.Socket;
  private hb?: NodeJS.Timeout;
  private stopped = false;
  private nextId = 1;
  private views: SourceRef[] = [];
  private readonly waiting = new Map<string, { resolve: (r: SpanResult) => void; timer: NodeJS.Timeout }>();
  connected = false;
  constructor(o: LocalOptions) { super(); this.o = o; }
  start(): void { this.connect(); }
  stop(): void {
    this.stopped = true; clearInterval(this.hb); this.sock?.destroy();
    for (const [, w] of this.waiting) { clearTimeout(w.timer); w.resolve({ ok: false, reason: 'local_stopped' }); }
    this.waiting.clear();
  }
  /** The call's current views; local speech gets the converted local ones at once when connected, and again at every reconnect. */
  setViews(views: readonly SourceRef[]): void {
    this.views = localViewsOf(views, this.o.callId);
    if (this.connected) this.write({ v: 1, type: 'views_changed', views: this.views });
  }
  private connect(): void {
    if (this.stopped) return;
    const s = net.createConnection(this.o.socketPath);
    let buffer = '';
    s.on('connect', () => {
      this.sock = s; this.connected = true;
      this.write({ v: 1, type: 'hello', proto: 1, pid: process.pid, build_sha: this.o.buildSha, role: 'voice_worker', epoch: 0,
        call_id: this.o.callId, views: this.views });
      // the shared IPC server consumes the hello itself, so the views follow it as an ordinary message local speech reads
      this.write({ v: 1, type: 'views_changed', views: this.views });
      clearInterval(this.hb);
      this.hb = setInterval(() => this.write({ v: 1, type: 'heartbeat' }), this.o.heartbeatMs);
      this.emit('up');
    });
    s.on('data', (data) => {
      buffer += data.toString('utf8');
      if (buffer.length > this.o.maxLineBytes) { s.destroy(new Error('line_too_long')); return; }
      for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
        const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
        if (line) this.onLine(line);
      }
    });
    s.on('error', () => { /* close follows */ });
    s.on('close', () => {
      if (this.sock === s) {
        this.sock = undefined; this.connected = false; clearInterval(this.hb);
        this.emit('languages', null); this.emit('down');
      }
      for (const [, w] of this.waiting) { clearTimeout(w.timer); w.resolve({ ok: false, reason: 'local_unavailable' }); }
      this.waiting.clear();
      if (!this.stopped) setTimeout(() => this.connect(), this.o.reconnectMs).unref();
    });
  }
  private write(message: WorkerToLocal): boolean { return !!this.sock && this.sock.write(JSON.stringify(message) + '\n'); }
  private onLine(line: string): void {
    let m: (LocalToWorker | LocalSpeechHello) & { type: string };
    let raw: unknown;
    try {
      raw = JSON.parse(line);
      // the shared socket server's transport heartbeat to every peer: it carries nothing for the worker
      if ((raw as { type?: unknown } | null)?.type === 'hb') return;
      m = decodeLocalToWorker(raw) as typeof m;
    }
    catch (e) {
      this.emit('refused', e instanceof Error ? e.message : String(e));
      // a hello that fails its checks says nothing reliable about the model's languages
      if ((raw as { type?: unknown } | undefined)?.type === 'hello') this.emit('languages', null);
      return;
    }
    if (m.type === 'hello') {
      const hello = m as LocalSpeechHello;
      this.emit('languages', hello.languages);
      if (hello.issues?.length) this.emit('issues', hello.issues);
    } else if (m.type === 'asr_final') {
      this.emit('final', { ref: m.source_ref, job_id: m.job_id, words: m.words, range: m.range, model: m.model, language: m.language });
    } else if (m.type === 'vad') {
      this.emit('vad', { ref: m.source_ref, range: m.range, speech: m.speech });
    } else if (m.type === 'transcribe_result' || m.type === 'err') {
      const w = this.waiting.get(m.id); if (!w) return;
      clearTimeout(w.timer); this.waiting.delete(m.id);
      w.resolve(m.type === 'err' ? { ok: false, reason: m.err } : { ok: true, words: m.words, range: m.range });
    }
  }
  /** Transcribes a retained processed span; a refusal is returned, never thrown. A raw view is refused here and never sent. */
  transcribe(ref: SourceRef, range: SampleRange, model: string, languages: string[]): Promise<SpanResult> {
    if (ref.view_id.split(':')[1] === 'raw') return Promise.resolve({ ok: false, reason: 'bad_view' });
    if (!this.connected) return Promise.resolve({ ok: false, reason: 'local_unavailable' });
    if (this.waiting.size >= this.o.queue) return Promise.resolve({ ok: false, reason: 'busy' });
    const id = `span-${this.nextId++}`;
    const request: TranscribeSpan = { type: 'transcribe_span', id, source_ref: ref, range, model, languages };
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.waiting.delete(id); resolve({ ok: false, reason: 'local_timeout' }); }, this.o.replyTimeoutMs);
      this.waiting.set(id, { resolve, timer });
      if (!this.write({ v: 1, ...request })) { clearTimeout(timer); this.waiting.delete(id); resolve({ ok: false, reason: 'local_unavailable' }); }
    });
  }
}
