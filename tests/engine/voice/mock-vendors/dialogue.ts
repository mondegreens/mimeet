import { EventEmitter } from 'node:events';
import { MockServer, type Admission, type UpgradeRequest, type WsPeer } from './ws-host.ts';
import { fragments, ODD_FRAGMENT_SIZES, patternBytes } from '../fixtures/audio.ts';

export const DIALOGUE_PATH = '/v1/text-to-dialogue/multi-stream-input';
export const QUERY_PARAMS = ['model_id', 'output_format', 'language_code', 'sync_alignment', 'apply_text_normalization', 'seed', 'enable_logging'];
export const PCM_FORMATS = ['pcm_8000', 'pcm_16000', 'pcm_22050', 'pcm_24000', 'pcm_32000', 'pcm_44100', 'pcm_48000'];
export const V4_TURBO_LANGUAGES = ['en', 'ru', 'es', 'de', 'fr', 'it', 'pt', 'ja', 'ko', 'zh', 'sr', 'uk', 'pl', 'tr', 'ar', 'hi', 'ha', 'yo', 'ga', 'yue', 'jv', 'am', 'km', 'lo'];
export const MESSAGE_FIELDS = ['context_id', 'voices', 'voice_settings', 'pronunciation_dictionary_locators', 'inputs', 'flush', 'close_context', 'close_socket', 'keep_alive'];
export const VOICE_SETTINGS_FIELDS = ['stability', 'similarity', 'clone_strength'];
export const INPUT_FIELDS = ['text', 'voice_id', 'new_turn'];
export const LOCATOR_FIELDS = ['pronunciation_dictionary_id', 'version_id'];
export const MAX_CONTEXTS_PER_CONNECTION = 5;
export const CONTEXT_IDLE_MS = 20000;
const BOOLEAN_FIELDS = ['flush', 'close_context', 'close_socket', 'keep_alive'];

export type DialogueMockOptions = {
  apiKey?: string;
  acceptModels?: string[] | null;
  /** the voices the service has; any other is refused as the real one refuses it */
  acceptVoices?: string[] | null;
  languages?: string[];
  framesPerChar?: number;
  fragmentSizes?: number[];
  turnFinalBeforeTail?: boolean;
  contextIdleMs?: number;
  alignment?: 'none' | 'agree' | 'disagree' | 'counter_first';
  timeline?: string[];
  /** how long the service thinks before the first sound of a text */
  delayMs?: (text: string) => number;
  /** how long the service takes between two pieces of the sound of a text */
  betweenPiecesMs?: (text: string) => number;
};

export type ContextRecord = {
  id: string;
  connection: number;
  voices: string[];
  voiceSettings: Record<string, unknown> | null;
  locators: unknown[] | null;
  firstMessage: Record<string, unknown>;
  messages: Record<string, unknown>[];
  texts: string[];
  flushes: number;
  keepAlives: number;
  newTurns: number;
  closeRequested: boolean;
  openedEmpty: boolean;
  framesSent: number;
  finalSent: boolean;
  idleClosed: boolean;
  failed: boolean;
  audioMessages: number;
  turnFinalAtAudioMessage: number | null;
};

export type ConnectionRecord = {
  index: number;
  query: URLSearchParams;
  headers: Record<string, string>;
  messages: Record<string, unknown>[];
  contexts: Map<string, ContextRecord>;
  peakOpenContexts: number;
  closedBy: 'client' | 'server' | null;
};

export type FailurePlan = { code: string; afterAudioMessages: number };
export type ProtocolError = { message: string; error: string; code: string | number; param?: string | null };

export interface ServerLink {
  send(text: string): void;
  close(code: number, reason: string): void;
}

function lowerHeaders(headers: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) if (typeof value === 'string') out[name.toLowerCase()] = value;
  return out;
}

export class DialogueMock {
  readonly apiKey: string;
  readonly connections: ConnectionRecord[] = [];
  readonly refusals: { code: string; detail: string }[] = [];
  readonly timeline: string[];
  readonly options: Required<Omit<DialogueMockOptions, 'timeline' | 'apiKey'>>;
  private failure: FailurePlan | null = null;
  private gate: Promise<void> | null = null;
  private openGate: (() => void) | null = null;
  private readonly live = new Set<DialogueConnection>();

  constructor(options: DialogueMockOptions = {}) {
    this.apiKey = options.apiKey ?? 'test-elevenlabs-key';
    this.timeline = options.timeline ?? [];
    this.options = {
      acceptModels: options.acceptModels ?? null,
      acceptVoices: options.acceptVoices ?? null,
      languages: options.languages ?? V4_TURBO_LANGUAGES,
      framesPerChar: options.framesPerChar ?? 480,
      fragmentSizes: options.fragmentSizes ?? ODD_FRAGMENT_SIZES,
      turnFinalBeforeTail: options.turnFinalBeforeTail ?? true,
      contextIdleMs: options.contextIdleMs ?? CONTEXT_IDLE_MS,
      alignment: options.alignment ?? 'none',
      delayMs: options.delayMs ?? (() => 0),
      betweenPiecesMs: options.betweenPiecesMs ?? (() => 0),
    };
  }

  failNext(plan: FailurePlan): void {
    this.failure = plan;
  }

  takeFailure(): FailurePlan | null {
    const plan = this.failure;
    this.failure = null;
    return plan;
  }

  holdAudio(): () => void {
    this.gate = new Promise<void>((resolve) => { this.openGate = resolve; });
    return () => { const open = this.openGate; this.gate = null; this.openGate = null; if (open !== null) open(); };
  }

  audioGate(): Promise<void> | null {
    return this.gate;
  }

  refuse(code: string, detail: string): void {
    this.refusals.push({ code, detail });
    this.timeline.push(`dialogue:refused:${code}`);
  }

  admit(url: URL, headers: Record<string, unknown>): Admission {
    const lower = lowerHeaders(headers);
    if (url.pathname !== DIALOGUE_PATH) { this.refuse('path', url.pathname); return { accepted: false, status: 404, message: 'not found' }; }
    if (lower['xi-api-key'] !== this.apiKey) { this.refuse('auth', 'bad key'); return { accepted: false, status: 401, message: 'invalid api key' }; }
    for (const name of new Set(url.searchParams.keys())) {
      if (!QUERY_PARAMS.includes(name)) { this.refuse('query', name); return { accepted: false, status: 400, message: `unsupported parameter ${name}` }; }
    }
    const model = url.searchParams.get('model_id');
    if (model === null || !(model.startsWith('eleven_v3') || model.startsWith('eleven_v4'))) { this.refuse('model', String(model)); return { accepted: false, status: 400, message: 'model_id must start with eleven_v3 or eleven_v4' }; }
    if (this.options.acceptModels !== null && !this.options.acceptModels.includes(model)) { this.refuse('model', model); return { accepted: false, status: 400, message: `model ${model} is not accepted on this socket` }; }
    const format = url.searchParams.get('output_format');
    if (format === null || !PCM_FORMATS.includes(format)) { this.refuse('output_format', String(format)); return { accepted: false, status: 400, message: 'unsupported output_format' }; }
    const language = url.searchParams.get('language_code');
    if (language !== null && !this.options.languages.includes(language.split('-')[0].toLowerCase())) { this.refuse('language', language); return { accepted: false, status: 400, message: `language ${language} is not in the model list` }; }
    return { accepted: true };
  }

  attach(link: ServerLink, url: URL, headers: Record<string, unknown>): DialogueConnection {
    const record: ConnectionRecord = {
      index: this.connections.length, query: url.searchParams, headers: lowerHeaders(headers), messages: [], contexts: new Map(), peakOpenContexts: 0, closedBy: null,
    };
    this.connections.push(record);
    const connection = new DialogueConnection(this, link, record);
    this.live.add(connection);
    this.timeline.push(`dialogue:connected:${record.index}`);
    return connection;
  }

  detach(connection: DialogueConnection): void {
    this.live.delete(connection);
  }

  disposeAll(): void {
    for (const connection of this.live) connection.dispose();
    this.live.clear();
  }

  allContexts(): ContextRecord[] {
    return this.connections.flatMap((connection) => [...connection.contexts.values()]);
  }

  contextsWithText(fragment: string): ContextRecord[] {
    return this.allContexts().filter((context) => context.texts.join('').includes(fragment));
  }

  textsSent(): string[] {
    return this.allContexts().flatMap((context) => context.texts);
  }

  peakOpenContexts(): number {
    return this.connections.reduce((peak, connection) => Math.max(peak, connection.peakOpenContexts), 0);
  }

  openContexts(): ContextRecord[] {
    return this.allContexts().filter((context) => !context.finalSent && !context.failed);
  }

  dropAll(): void {
    for (const connection of [...this.live]) connection.dropAbruptly();
  }

  connect = (urlText: string, headers: Record<string, string> = {}): MemorySocket => {
    const socket = new MemorySocket(urlText);
    const url = new URL(urlText);
    setImmediate(() => {
      const verdict = this.admit(url, headers);
      if (!verdict.accepted) { socket.refuseUpgrade(verdict.status, verdict.message); return; }
      const link: ServerLink = { send: (text) => socket.deliver(text), close: (code, reason) => socket.serverClose(code, reason) };
      const connection = this.attach(link, url, headers);
      socket.bind(connection);
      socket.opened();
    });
    return socket;
  };
}

export class DialogueConnection {
  readonly record: ConnectionRecord;
  readonly contexts: Map<string, ContextRecord>;
  private readonly mock: DialogueMock;
  private readonly link: ServerLink;
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly chains = new Map<string, Promise<void>>();
  private dead = false;

  constructor(mock: DialogueMock, link: ServerLink, record: ConnectionRecord) {
    this.mock = mock;
    this.link = link;
    this.record = record;
    this.contexts = record.contexts;
  }

  private emit(value: unknown): void {
    if (!this.dead) this.link.send(JSON.stringify(value));
  }

  private fail(error: ProtocolError): void {
    this.mock.refuse(typeof error.code === 'string' ? error.code : error.error, `${error.message} (${error.param ?? ''})`);
    for (const context of this.contexts.values()) context.failed = true;
    this.emit({ message: error.message, error: error.error, code: error.code, param: error.param });
    this.record.closedBy = 'server';
    this.shutdown();
    this.link.close(1008, typeof error.code === 'string' ? error.code : error.error);
  }

  private shutdown(): void {
    this.dead = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.mock.detach(this);
  }

  dispose(): void {
    this.shutdown();
  }

  dropAbruptly(): void {
    for (const context of this.contexts.values()) context.failed = true;
    this.record.closedBy = 'server';
    this.shutdown();
    this.link.close(1006, 'dropped');
  }

  clientClosed(): void {
    this.record.closedBy = this.record.closedBy ?? 'client';
    this.shutdown();
  }

  private validate(message: unknown): ProtocolError | null {
    const bad = (code: string, text: string, param: string | null = null): ProtocolError => ({ message: text, error: 'invalid_request', code, param });
    if (message === null || typeof message !== 'object' || Array.isArray(message)) return bad('not_an_object', 'a message must be a JSON object');
    const body = message as Record<string, unknown>;
    for (const key of Object.keys(body)) if (!MESSAGE_FIELDS.includes(key)) return bad('unknown_field', `field ${key} is not in the schema`, key);
    for (const key of BOOLEAN_FIELDS) if (key in body && typeof body[key] !== 'boolean') return bad('not_boolean', `${key} must be a boolean`, key);
    if (body.close_socket === true && body.context_id === undefined) return null;
    if (typeof body.context_id !== 'string' || body.context_id.length === 0) return bad('context_id_required', 'context_id is required', 'context_id');
    const existing = this.contexts.get(body.context_id);
    if (existing !== undefined && existing.finalSent) return bad('context_closed', 'the context is closed', 'context_id');
    if (existing === undefined) {
      const open = [...this.contexts.values()].filter((context) => !context.finalSent).length;
      if (open >= MAX_CONTEXTS_PER_CONNECTION) return bad('too_many_contexts', 'at most 5 contexts per connection', 'context_id');
      if (!Array.isArray(body.voices) || body.voices.length === 0) return bad('voices_required', 'the first message of a context must carry voices', 'voices');
      if (body.voices.length !== 1) return bad('one_voice_per_context', 'eleven_v4 models take one voice per context', 'voices');
      // the real service takes voice ids as plain strings and closes the socket with 1007 on anything else (its error:
      // "Could not validate message: voices.0: Input should be a valid string")
      for (const [index, voice] of body.voices.entries()) {
        if (typeof voice !== 'string' || !voice) return bad('validation_error', `Could not validate message: voices.${index}: Input should be a valid string`, 'voices');
        // as the real socket does it: the kind of error is in `error`, and `code` is only the close code
        if (this.mock.options.acceptVoices !== null && !this.mock.options.acceptVoices.includes(voice)) {
          return { message: `A voice with voice_id '${voice}' was not found.`, error: 'voice_not_found', code: 1008 };
        }
      }
    } else {
      for (const key of ['voices', 'voice_settings', 'pronunciation_dictionary_locators']) if (key in body) return bad('first_message_only', `${key} is allowed only in the first message of a context`, key);
    }
    if ('voice_settings' in body) {
      const settings = body.voice_settings;
      if (settings === null || typeof settings !== 'object') return bad('voice_settings_invalid', 'voice_settings must be an object', 'voice_settings');
      for (const key of Object.keys(settings as object)) if (!VOICE_SETTINGS_FIELDS.includes(key)) return bad('unknown_field', `voice_settings field ${key} is not in the schema`, key);
    }
    if ('pronunciation_dictionary_locators' in body) {
      const locators = body.pronunciation_dictionary_locators;
      if (!Array.isArray(locators)) return bad('locators_invalid', 'locators must be a list', 'pronunciation_dictionary_locators');
      for (const locator of locators) {
        if (locator === null || typeof locator !== 'object') return bad('locators_invalid', 'a locator must be an object', 'pronunciation_dictionary_locators');
        const fields = locator as Record<string, unknown>;
        for (const key of Object.keys(fields)) if (!LOCATOR_FIELDS.includes(key)) return bad('unknown_field', `locator field ${key} is not in the schema`, key);
        for (const key of LOCATOR_FIELDS) if (typeof fields[key] !== 'string' || (fields[key] as string).length === 0) return bad('locator_incomplete', `a locator needs ${key}`, key);
      }
    }
    if ('inputs' in body) {
      if (!Array.isArray(body.inputs)) return bad('inputs_invalid', 'inputs must be a list', 'inputs');
      const registered = existing === undefined ? (body.voices as string[]) : existing.voices;
      for (const input of body.inputs) {
        if (input === null || typeof input !== 'object') return bad('inputs_invalid', 'an input must be an object', 'inputs');
        const fields = input as Record<string, unknown>;
        for (const key of Object.keys(fields)) if (!INPUT_FIELDS.includes(key)) return bad('unknown_field', `input field ${key} is not in the schema`, key);
        if (typeof fields.text !== 'string') return bad('text_required', 'an input needs text', 'text');
        if (typeof fields.voice_id !== 'string' || !registered.includes(fields.voice_id)) return bad('voice_not_registered', 'the voice_id is not registered in voices', 'voice_id');
      }
    }
    return null;
  }

  receive(raw: string): void {
    if (this.dead) return;
    let message: unknown;
    try { message = JSON.parse(raw); } catch { this.fail({ message: 'not JSON', error: 'invalid_request', code: 'bad_json', param: null }); return; }
    this.record.messages.push(message as Record<string, unknown>);
    // the message's fields, so an order check can find the first one that carries text
    this.mock.timeline.push(`dialogue:message:${this.record.index}:${message !== null && typeof message === 'object' ? Object.keys(message).join(',') : typeof message}`);
    const problem = this.validate(message);
    if (problem !== null) { this.fail(problem); return; }
    const body = message as Record<string, unknown>;
    if (body.close_socket === true && body.context_id === undefined) {
      this.record.closedBy = 'client';
      this.shutdown();
      this.link.close(1000, 'close_socket');
      return;
    }
    const id = body.context_id as string;
    let context = this.contexts.get(id);
    if (context === undefined) {
      context = {
        id, connection: this.record.index, voices: [...(body.voices as string[])],
        voiceSettings: (body.voice_settings as Record<string, unknown> | undefined) ?? null,
        locators: (body.pronunciation_dictionary_locators as unknown[] | undefined) ?? null, firstMessage: body, messages: [], texts: [],
        flushes: 0, keepAlives: 0, newTurns: 0, closeRequested: false, openedEmpty: !Array.isArray(body.inputs) || body.inputs.length === 0 || (body.inputs as { text: string }[]).every((input) => input.text.length === 0),
        framesSent: 0, finalSent: false, idleClosed: false, failed: false, audioMessages: 0, turnFinalAtAudioMessage: null,
      };
      this.contexts.set(id, context);
      const open = [...this.contexts.values()].filter((candidate) => !candidate.finalSent).length;
      this.record.peakOpenContexts = Math.max(this.record.peakOpenContexts, open);
    }
    context.messages.push(body);
    this.touch(context);
    let pending = '';
    if (Array.isArray(body.inputs)) {
      for (const input of body.inputs as { text: string; new_turn?: boolean }[]) {
        context.texts.push(input.text);
        pending += input.text;
        if (input.new_turn === true) context.newTurns += 1;
      }
    }
    if (body.keep_alive === true) context.keepAlives += 1;
    this.pendingText.set(id, (this.pendingText.get(id) ?? '') + pending);
    if (body.flush === true) { context.flushes += 1; this.enqueue(context, false); }
    if (body.close_context === true) { context.closeRequested = true; this.enqueue(context, true); }
  }

  private readonly pendingText = new Map<string, string>();

  private touch(context: ContextRecord): void {
    const old = this.timers.get(context.id);
    if (old !== undefined) clearTimeout(old);
    if (context.finalSent) return;
    const timer = setTimeout(() => {
      if (context.finalSent || this.dead) return;
      context.idleClosed = true;
      this.enqueue(context, true);
    }, this.mock.options.contextIdleMs);
    timer.unref();
    this.timers.set(context.id, timer);
  }

  private enqueue(context: ContextRecord, final: boolean): void {
    const previous = this.chains.get(context.id) ?? Promise.resolve();
    const next = previous.then(() => this.synthesize(context, final));
    this.chains.set(context.id, next.catch(() => undefined));
  }

  private async synthesize(context: ContextRecord, final: boolean): Promise<void> {
    if (this.dead || context.finalSent) return;
    const gate = this.mock.audioGate();
    if (gate !== null) await gate;
    if (this.dead) return;
    const text = this.pendingText.get(context.id) ?? '';
    this.pendingText.set(context.id, '');
    const delay = text ? this.mock.options.delayMs(text) : 0;
    if (delay > 0) await new Promise<void>((resolve) => { setTimeout(resolve, delay); });
    if (this.dead) return;
    const plan = text.length > 0 ? this.mock.takeFailure() : null;
    const frames = [...text].length * this.mock.options.framesPerChar;
    const bytes = patternBytes(context.framesSent, frames, 2);
    const sizes = this.mock.options.fragmentSizes;
    const pieces = fragments(bytes, [Math.max(1, Math.min(sizes[0], Math.ceil(bytes.length / 2))), ...sizes.slice(1)]);
    if (this.mock.options.alignment === 'counter_first' && text.length > 0) this.emit({ alignment: { characters: [...text], character_start_times_seconds: [], character_end_times_seconds: [] }, normalized_alignment: null, context_id: context.id });
    const between = text ? this.mock.options.betweenPiecesMs(text) : 0;
    let sentInThisPass = 0;
    for (const piece of pieces) {
      if (this.dead) return;
      if (plan !== null && context.audioMessages >= plan.afterAudioMessages) { this.fail({ message: 'the service failed', error: 'service_error', code: plan.code, param: null }); return; }
      context.audioMessages += 1;
      sentInThisPass += 1;
      context.framesSent += piece.length / 2;
      this.emit({ audio: piece.toString('base64'), context_id: context.id });
      if (this.mock.options.alignment === 'agree' || this.mock.options.alignment === 'disagree') {
        const characters = this.mock.options.alignment === 'agree' ? [...text] : ['?'];
        this.emit({ alignment: { characters, character_start_times_seconds: [], character_end_times_seconds: [] }, context_id: context.id });
      }
      if (final && this.mock.options.turnFinalBeforeTail && sentInThisPass === 1 && pieces.length > 1) {
        context.turnFinalAtAudioMessage = context.audioMessages;
        this.emit({ is_final_audio_for_turn: true, context_id: context.id });
      }
      await new Promise<void>((resolve) => { if (between > 0) setTimeout(resolve, between); else setImmediate(resolve); });
    }
    if (final) {
      if (context.turnFinalAtAudioMessage === null) this.emit({ is_final_audio_for_turn: true, context_id: context.id });
      context.finalSent = true;
      const timer = this.timers.get(context.id);
      if (timer !== undefined) clearTimeout(timer);
      this.emit({ is_final: true, context_id: context.id });
      this.mock.timeline.push(`dialogue:is_final:${context.id}`);
    }
  }
}

export class MemorySocket extends EventEmitter {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = 0;
  readonly url: string;
  bufferedAmount = 0;
  private connection: DialogueConnection | null = null;

  constructor(url: string) {
    super();
    this.url = url;
  }

  bind(connection: DialogueConnection): void {
    this.connection = connection;
  }

  opened(): void {
    this.readyState = 1;
    this.emit('open');
  }

  refuseUpgrade(status: number, message: string): void {
    this.readyState = 3;
    this.emit('error', new Error(`Unexpected server response: ${status} ${message}`));
    this.emit('close', 1006, Buffer.alloc(0));
  }

  send(data: string | Buffer, callback?: (error?: Error) => void): void {
    if (this.readyState !== 1) throw new Error('WebSocket is not open');
    const text = typeof data === 'string' ? data : data.toString('utf8');
    setImmediate(() => { this.connection?.receive(text); });
    if (callback !== undefined) callback();
  }

  deliver(text: string): void {
    setImmediate(() => { if (this.readyState === 1) this.emit('message', Buffer.from(text, 'utf8'), false); });
  }

  serverClose(code: number, reason: string): void {
    setImmediate(() => {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.emit('close', code, Buffer.from(reason, 'utf8'));
    });
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState >= 2) return;
    this.readyState = 2;
    this.connection?.clientClosed();
    setImmediate(() => { this.readyState = 3; this.emit('close', code, Buffer.from(reason, 'utf8')); });
  }

  terminate(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.connection?.clientClosed();
    setImmediate(() => { this.emit('close', 1006, Buffer.alloc(0)); });
  }

  ping(): void {}

  pong(): void {}

  addEventListener(name: string, listener: (event: unknown) => void): void {
    this.on(name, (...args: unknown[]) => {
      if (name === 'message') listener({ type: 'message', data: (args[0] as Buffer).toString('utf8') });
      else if (name === 'close') listener({ type: 'close', code: args[0], reason: String(args[1] ?? '') });
      else if (name === 'error') listener({ type: 'error', error: args[0], message: (args[0] as Error)?.message });
      else listener({ type: name });
    });
  }

  removeEventListener(): void {}
}

export class DialogueServer extends MockServer {
  readonly mock: DialogueMock;

  constructor(options: DialogueMockOptions = {}) {
    super();
    this.mock = new DialogueMock(options);
  }

  get endpoint(): string {
    return this.url;
  }

  protected admit(request: UpgradeRequest): Admission {
    return this.mock.admit(request.url, request.headers as Record<string, unknown>);
  }

  protected connected(peer: WsPeer, request: UpgradeRequest): void {
    const link: ServerLink = { send: (text) => { peer.send(text); }, close: (code, reason) => { peer.close(code, reason); } };
    const connection = this.mock.attach(link, request.url, request.headers as Record<string, unknown>);
    peer.on('message', ((data: Buffer) => { connection.receive(data.toString('utf8')); }) as (...args: never[]) => void);
    peer.on('close', (() => { connection.clientClosed(); }) as (...args: never[]) => void);
  }

  async close(): Promise<void> {
    this.mock.disposeAll();
    await super.close();
  }
}
