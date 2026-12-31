// The baseline voice: ElevenLabs text-to-dialogue multi-stream-input over one persistent WebSocket per lane, model and voice.
// Each parent is a context: its first message registers the voice with the first guarded text, later ranges are appended to the
// same context, a clause end or the flush deadline flushes without closing it, keep-alive holds it open across an intended gap,
// and close_context at the parent's end is answered by `is_final` after the last audio. Only the fields the protocol lists are
// sent. Audio is decoded in whole frames as it arrives; a cancelled context delivers nothing more.
// https://elevenlabs.io/docs/api-reference/text-to-dialogue/ttd-multi-websocket
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { PCMFrames } from './pcm-frames.ts';
import { InterfaceError, synthesisRefused, vendorErrorCode, type PCMFormat, type VoiceTunables } from './interfaces.ts';

export type DictionaryLocator = { pronunciation_dictionary_id: string; version_id: string };
/** Models whose dictionaries may carry phoneme rules; other models take alias rules only. */
const PHONEME_MODELS: ReadonlySet<string> = new Set(['eleven_v4', 'eleven_v4_turbo', 'eleven_flash_v2', 'eleven_v3']);
/** The HTTP dialogue endpoint takes at most three locators. */
export const MAX_HTTP_LOCATORS = 3;

/** Only configured dictionaries, each with its version, on a model that supports them; nothing is created during a call. */
export function checkLocators(model: string, locators: readonly DictionaryLocator[], max: number): DictionaryLocator[] {
  if (!locators.length) return [];
  if (!PHONEME_MODELS.has(model)) throw new InterfaceError('route_unavailable', `pronunciation dictionaries on ${model}`);
  if (locators.length > max) throw new InterfaceError('route_unavailable', 'too many pronunciation dictionaries');
  for (const l of locators) if (!l.pronunciation_dictionary_id || !l.version_id) throw new InterfaceError('route_unavailable', 'dictionary without version');
  return locators.map((l) => ({ pronunciation_dictionary_id: l.pronunciation_dictionary_id, version_id: l.version_id }));
}

/** `voice_out.pronunciation_dictionaries`: dictionaries the person already made, each with its version. The list is bounded by the
 *  strictest endpoint (HTTP dialogue: three) so one list serves both; a malformed or longer list is ignored and named in `issues`. */
export function readDictionaryLocators(config: Record<string, unknown>): { locators: DictionaryLocator[]; issues: string[] } {
  const voiceOut = config.voice_out && typeof config.voice_out === 'object' ? config.voice_out as Record<string, unknown> : {};
  const raw = voiceOut.pronunciation_dictionaries;
  if (raw === undefined) return { locators: [], issues: [] };
  const valid = Array.isArray(raw) && raw.length <= MAX_HTTP_LOCATORS && raw.every((l) => !!l && typeof l === 'object'
    && typeof (l as DictionaryLocator).pronunciation_dictionary_id === 'string' && !!(l as DictionaryLocator).pronunciation_dictionary_id
    && typeof (l as DictionaryLocator).version_id === 'string' && !!(l as DictionaryLocator).version_id);
  if (!valid) return { locators: [], issues: ['voice_out.pronunciation_dictionaries'] };
  return { locators: (raw as DictionaryLocator[]).map((l) => ({ pronunciation_dictionary_id: l.pronunciation_dictionary_id, version_id: l.version_id })), issues: [] };
}

/** A clause end in any script: flushing there lets audio start without closing the context. */
const CLAUSE_END = /[.!?…。！？；;:,，、]\s*$/u;
const AUDIO_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export type DialogueSocketOptions = {
  key: string; model: string; voiceId: string; outputFormat: string; format: PCMFormat; languageCode: string | null;
  url: string; tunables: VoiceTunables; locators: DictionaryLocator[];
  connect?: (url: string, headers: Record<string, string>) => WebSocket;
};
export type ContextDone = { frames: number; failed: string | null; cancelled: boolean };

export class DialogueContext extends EventEmitter {
  readonly id: string;
  private readonly socket: DialogueSocket;
  private readonly decoder: PCMFrames;
  private flushTimer: NodeJS.Timeout | undefined;
  private keepAlive: NodeJS.Timeout | undefined;
  private watchdog: NodeJS.Timeout | undefined;
  private pending = false;
  private sentText = false;
  inputClosed = false;
  cancelled = false;
  done = false;
  constructor(socket: DialogueSocket, id: string) {
    super(); this.socket = socket; this.id = id; this.decoder = new PCMFrames(socket.o.format);
    this.on('error', () => {});
  }
  get frames(): number { return this.decoder.frames; }
  /** Appends one durably authorized, endpoint-guarded range; never rewrites what was sent. */
  append(text: string): void {
    if (this.inputClosed || this.done) throw new InterfaceError('synthesis_protocol_error', 'input closed');
    if (!text) return;
    this.socket.send(this.sentText ? { context_id: this.id, inputs: [{ text, voice_id: this.socket.o.voiceId }] } : this.socket.firstMessage(this.id, text));
    this.sentText = true; this.pending = true;
    this.holdOpen();
    if (CLAUSE_END.test(text)) this.flush();
    else if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), this.socket.o.tunables.voice.flush_deadline_ms);
  }
  /** Asks for audio of what is pending; the context stays open for more input. */
  flush(): void {
    clearTimeout(this.flushTimer); this.flushTimer = undefined;
    if (!this.pending || this.inputClosed || this.done) return;
    this.pending = false;
    this.socket.send({ context_id: this.id, flush: true });
    this.expectOutput();
  }
  /** The parent's input is complete: close the context and consume audio until `is_final`. */
  end(): void {
    if (this.inputClosed || this.done) return;
    this.inputClosed = true; clearTimeout(this.flushTimer); clearInterval(this.keepAlive); this.pending = false;
    this.socket.send({ context_id: this.id, close_context: true });
    this.expectOutput();
  }
  /** Revokes delivery at once (no further PCM), then closes the context. */
  cancel(): void {
    if (this.cancelled || this.done) return;
    this.cancelled = true; clearTimeout(this.flushTimer); clearInterval(this.keepAlive);
    if (!this.inputClosed) { this.inputClosed = true; this.socket.send({ context_id: this.id, close_context: true }); }
    this.expectOutput();
  }
  /** keep_alive while the input is open: the provider drops a context idle for 20 s. */
  private holdOpen(): void {
    clearInterval(this.keepAlive);
    this.keepAlive = setInterval(() => { if (!this.inputClosed && !this.done) this.socket.send({ context_id: this.id, keep_alive: true }); },
      this.socket.o.tunables.voice.context_keepalive_ms);
  }
  /** After a flush or a close some audio must come within the output deadline, or the context has stalled. While the input
   *  is open the first audio answers the flush and the watch ends, since the audio of a flush has no end marker and the context
   *  may wait for the next range longer than that; once the input is closed every audio message re-arms it until
   *  `is_final`. */
  private expectOutput(): void {
    clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => this.finish('synthesis_timeout'), this.socket.o.tunables.voice.output_deadline_ms);
  }
  receive(m: Record<string, unknown>): void {
    if (this.done) return;
    if (m.audio !== undefined && m.audio !== null) {
      if (typeof m.audio !== 'string' || !AUDIO_BASE64.test(m.audio)) { this.socket.fail('synthesis_protocol_error'); return; }
      const bytes = Buffer.from(m.audio, 'base64');
      if (!this.cancelled) for (const chunk of this.decoder.push(bytes)) this.emit('pcm', chunk);
      if (this.inputClosed) this.expectOutput(); else clearTimeout(this.watchdog);
    }
    if (m.is_final !== true) return;
    if (this.cancelled) { this.finish(null); return; }
    try { this.decoder.finish(); } catch { this.finish('synthesis_protocol_error'); return; }
    if (!this.inputClosed) { this.finish('synthesis_protocol_error'); return; }
    this.finish(this.decoder.frames === 0 && this.sentText ? 'synthesis_protocol_error' : null);
  }
  finish(failed: string | null): void {
    if (this.done) return;
    this.done = true;
    clearTimeout(this.flushTimer); clearInterval(this.keepAlive); clearTimeout(this.watchdog);
    this.socket.release(this.id);
    this.emit('done', { frames: this.decoder.frames, failed, cancelled: this.cancelled } satisfies ContextDone);
  }
}

export class DialogueSocket extends EventEmitter {
  readonly o: DialogueSocketOptions;
  private ws: WebSocket | null = null;
  private readonly contexts = new Map<string, DialogueContext>();
  private queued: string[] = [];
  private openTimer: NodeJS.Timeout | undefined;
  private closed = false;
  constructor(o: DialogueSocketOptions) {
    super(); this.o = { ...o, locators: checkLocators(o.model, o.locators, MAX_HTTP_LOCATORS) };
    if (!o.key) throw new InterfaceError('key_missing', 'elevenlabs');
    this.on('error', () => {});
  }
  get contextCount(): number { return this.contexts.size; }
  /** A new context for a parent, registered with its first guarded text. */
  open(contextId: string, firstText: string): DialogueContext {
    if (this.closed) throw new InterfaceError('synthesis_protocol_error', 'socket closed');
    if (!firstText) throw new InterfaceError('synthesis_protocol_error', 'empty context');
    if (this.contexts.size >= this.o.tunables.voice.contexts_per_connection) throw new InterfaceError('queue_full', 'contexts per connection');
    const context = new DialogueContext(this, contextId);
    this.contexts.set(contextId, context);
    context.append(firstText);
    return context;
  }
  firstMessage(contextId: string, text: string): Record<string, unknown> {
    return { context_id: contextId, voices: [this.o.voiceId],
      ...(this.o.locators.length ? { pronunciation_dictionary_locators: this.o.locators } : {}),
      inputs: [{ text, voice_id: this.o.voiceId }] };
  }
  release(contextId: string): void { this.contexts.delete(contextId); }
  private connect(): WebSocket {
    // Left to `auto`, the turbo voice reads digits itself and in many languages says another number than the text. With `on` the service
    // writes them out in the language of the call first; the first sound comes about 0.1 s later where there is a number.
    const q = new URLSearchParams({ model_id: this.o.model, output_format: this.o.outputFormat, apply_text_normalization: 'on' });
    if (this.o.languageCode) q.set('language_code', this.o.languageCode);
    const url = `${this.o.url}/v1/text-to-dialogue/multi-stream-input?${q}`, headers = { 'xi-api-key': this.o.key };
    const ws = this.o.connect ? this.o.connect(url, headers)
      : new WebSocket(url, { headers, handshakeTimeout: this.o.tunables.source.open_timeout_ms, maxPayload: this.o.tunables.ipc.peer_output_queue_bytes });
    this.ws = ws;
    this.openTimer = setTimeout(() => { if (this.ws === ws) this.fail('synthesis_timeout'); }, this.o.tunables.source.open_timeout_ms);
    ws.on('open', () => {
      if (this.ws !== ws) return;
      clearTimeout(this.openTimer);
      const queued = this.queued; this.queued = [];
      for (const text of queued) ws.send(text, (e) => { if (e && this.ws === ws) this.fail('synthesis_protocol_error'); });
    });
    ws.on('message', (data, binary) => {
      if (this.ws !== ws) return;
      let m: Record<string, unknown>;
      try { if (binary) throw new Error('binary'); m = JSON.parse(String(data)); } catch { this.fail('synthesis_protocol_error'); return; }
      if (!m || typeof m !== 'object' || Array.isArray(m)) { this.fail('synthesis_protocol_error'); return; }
      if (m.error !== undefined || m.message !== undefined) { this.fail(synthesisRefused(vendorErrorCode(m.code, m.error) ?? 'error')); return; }
      const context = this.contexts.get(String(m.context_id));
      if (context) context.receive(m);
    });
    ws.on('unexpected-response', (_req, res) => { if (this.ws === ws) this.fail(synthesisRefused(`http_${res.statusCode}`)); });
    ws.on('error', () => { if (this.ws === ws) this.fail('synthesis_protocol_error'); });
    ws.on('close', () => { if (this.ws === ws) this.fail('synthesis_protocol_error'); });
    return ws;
  }
  send(message: Record<string, unknown>): void {
    if (this.closed) return;
    const text = JSON.stringify(message);
    const ws = this.ws ?? this.connect();
    if (ws.bufferedAmount + Buffer.byteLength(text) > this.o.tunables.ipc.peer_output_queue_bytes) { this.fail('queue_full'); return; }
    if (ws.readyState === WebSocket.CONNECTING) {
      if (this.queued.length >= this.o.tunables.ipc.unfinished_lines) { this.fail('queue_full'); return; }
      this.queued.push(text); return;
    }
    if (ws.readyState !== WebSocket.OPEN) { this.fail('synthesis_protocol_error'); return; }
    ws.send(text, (e) => { if (e && this.ws === ws) this.fail('synthesis_protocol_error'); });
  }
  /** A provider error closes the whole connection: every context on it fails with the same reason. */
  fail(reason: string): void {
    const ws = this.ws; this.ws = null; this.queued = [];
    clearTimeout(this.openTimer);
    for (const c of [...this.contexts.values()]) c.finish(reason);
    this.contexts.clear();
    ws?.terminate();
    if (!this.closed) this.emit('fault', reason);
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const c of [...this.contexts.values()]) c.cancel();
    const ws = this.ws; this.ws = null;
    clearTimeout(this.openTimer);
    for (const c of [...this.contexts.values()]) c.finish(null);
    ws?.close();
  }
}
