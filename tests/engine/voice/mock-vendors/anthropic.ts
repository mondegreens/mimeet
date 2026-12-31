import http from 'node:http';
import type { AddressInfo } from 'node:net';

export const SONNET = 'claude-sonnet-5-5';
export const OPUS = 'claude-opus-5-5';
export const MODELS = [SONNET, OPUS];
export const MAX_OUTPUT_TOKENS = 128 * 1024;
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const BETWEEN_TOOLS_EFFORTS = ['low', 'medium', 'high'];
export const SAMPLING_FIELDS = ['temperature', 'top_p', 'top_k'];

export type Usage = { input_tokens: number; output_tokens: number; cache_creation_input_tokens: number; cache_read_input_tokens: number };

export type AnthropicReply =
  | { kind: 'translated'; target_text: string; extra?: Record<string, unknown>; usage?: Partial<Usage> }
  | { kind: 'unresolved' }
  | { kind: 'refusal' }
  | { kind: 'max_tokens'; partial?: string }
  | { kind: 'malformed' }
  | { kind: 'none' }
  | { kind: 'empty' }
  | { kind: 'labels'; labels?: Record<string, string> }
  | { kind: 'http'; status: number }
  | { kind: 'hang' }
  | { kind: 'cut'; text: string }
  | { kind: 'raw'; text: string; stop?: string };

export type AnthropicCall = {
  index: number;
  key: string | null;
  request: Record<string, unknown>;
  userText: string;
  source: string | null;
  kind: 'translation' | 'serialization';
  refusal: string | null;
};

export type CallResultShape =
  | { ok: true; text: string; usage: Usage; model: string; stop_reason: string; first_token_ms: number; total_ms: number }
  | { ok: false; cls: string; status: number; message: string; total_ms: number; usage?: Usage; text?: string; model?: string };

export type AnthropicOptions = {
  apiKey?: string;
  translations?: Record<string, string>;
  script?: (call: AnthropicCall) => AnthropicReply | Promise<AnthropicReply>;
  usageOf?: (call: AnthropicCall, text: string) => Partial<Usage>;
  timeline?: string[];
  /** a streamed reply is written in chunks of this many characters, one every `chunkMs`, as the service does */
  chunkChars?: number;
  chunkMs?: number;
};

type CallOptions = { totalMs?: number; signal?: AbortSignal; onText?: (delta: string) => void };

/** Prompt caching as documented (platform.claude.com, Prompt caching): a prefix is written at a marked block and nowhere else; a later
 *  request reads the longest prefix written at one of the 20 blocks up to its own mark; shorter prefixes than this are not kept. */
const CACHE = { marks: 4, lookback: 20, min_tokens: 512, characters_per_token: 4 };
type Block = { text: string; marked: boolean };
function blocksOf(request: Record<string, unknown>): Block[] {
  const own = (content: unknown): Block[] => (typeof content === 'string' ? [{ text: content, marked: false }]
    : ((content as Record<string, unknown>[] | undefined) ?? []).map((b) => ({ text: String(b.text ?? ''), marked: b.cache_control !== undefined })));
  return [...own(request.system), ...((request.messages as Record<string, unknown>[] | undefined) ?? []).flatMap((m) => own(m.content))];
}

const SOURCE_KEYS = ['source', 'source_text', 'current_source', 'current', 'text'];
const LABELED_DELIMITERS: Record<string, string> = { '[': 'open bracket', ']': 'close bracket', '<': 'less than', '>': 'greater than', '{': 'open brace', '}': 'close brace', '/': 'slash' };

export function validateRequest(request: Record<string, unknown>): string | null {
  const model = request.model;
  if (typeof model !== 'string' || !MODELS.includes(model)) return 'model_not_found';
  const maxTokens = request.max_tokens;
  if (typeof maxTokens !== 'number' || !Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > MAX_OUTPUT_TOKENS) return 'max_tokens_out_of_range';
  const messages = request.messages;
  if (!Array.isArray(messages) || messages.length === 0) return 'messages_required';
  const last = messages[messages.length - 1] as Record<string, unknown>;
  if (last.role !== 'user') return 'assistant_prefill_rejected';
  const blocks = blocksOf(request);
  if (blocks.filter((b) => b.marked).length > CACHE.marks) return 'too_many_cache_breakpoints';
  if (blocks.some((b) => b.text === '')) return 'empty_text_block';
  for (const name of SAMPLING_FIELDS) if (name in request) return `${name}_rejected`;
  const output = request.output_config as Record<string, unknown> | undefined;
  const effort = output?.effort;
  if (effort !== undefined && (typeof effort !== 'string' || !EFFORTS.includes(effort))) return 'effort_invalid';
  const thinking = request.thinking as Record<string, unknown> | undefined;
  if (thinking !== undefined) {
    if (thinking === null || typeof thinking !== 'object') return 'thinking_invalid';
    if (thinking.type === 'disabled' || thinking.type === 'enabled') return 'thinking_type_rejected';
    if (thinking.type !== 'between_tools') return 'thinking_type_unknown';
    if (model !== SONNET) return 'between_tools_needs_sonnet';
    if (!BETWEEN_TOOLS_EFFORTS.includes(typeof effort === 'string' ? effort : 'high')) return 'between_tools_effort_too_high';
    if ('display' in thinking) return 'between_tools_display_rejected';
  }
  return null;
}

export function userTextOf(request: Record<string, unknown>): string {
  const messages = (request.messages as Record<string, unknown>[] | undefined) ?? [];
  const user = [...messages].reverse().find((message) => message.role === 'user');
  if (user === undefined) return '';
  const content = user.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((block) => (typeof block === 'string' ? block : String((block as Record<string, unknown>).text ?? ''))).join('\n');
  return '';
}

export function systemTextOf(request: Record<string, unknown>): string {
  const system = request.system;
  if (typeof system === 'string') return system;
  if (Array.isArray(system)) return system.map((block) => String((block as Record<string, unknown>).text ?? '')).join('\n');
  return '';
}

function parseObjects(text: string): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = [];
  const tryParse = (candidate: string): void => {
    try { const value = JSON.parse(candidate) as unknown; if (value !== null && typeof value === 'object' && !Array.isArray(value)) found.push(value as Record<string, unknown>); } catch { return; }
  };
  tryParse(text);
  const open = text.indexOf('{');
  const close = text.lastIndexOf('}');
  if (open >= 0 && close > open) tryParse(text.slice(open, close + 1));
  return found;
}

export function sourceOf(userText: string): string | null {
  for (const object of parseObjects(userText)) {
    for (const key of SOURCE_KEYS) {
      const value = object[key];
      if (typeof value === 'string') return value;
      if (value !== null && typeof value === 'object' && typeof (value as Record<string, unknown>).text === 'string') return (value as Record<string, unknown>).text as string;
    }
  }
  return null;
}

export class AnthropicMock {
  readonly apiKey: string;
  readonly calls: AnthropicCall[] = [];
  readonly timeline: string[];
  private readonly translations: Record<string, string>;
  private readonly script: (call: AnthropicCall) => AnthropicReply | Promise<AnthropicReply>;
  private readonly usageOf: ((call: AnthropicCall, text: string) => Partial<Usage>) | null;
  private readonly holds: { match: (call: AnthropicCall) => boolean; promise: Promise<void> }[] = [];
  private readonly cached = new Set<string>();
  private readonly chunkChars: number;
  private readonly chunkMs: number;
  private server: http.Server | null = null;
  port = 0;

  constructor(options: AnthropicOptions = {}) {
    this.apiKey = options.apiKey ?? 'test-anthropic-key';
    this.translations = options.translations ?? {};
    this.script = options.script ?? ((call) => this.defaultReply(call));
    this.usageOf = options.usageOf ?? null;
    this.timeline = options.timeline ?? [];
    this.chunkChars = options.chunkChars ?? 8;
    this.chunkMs = options.chunkMs ?? 0;
  }

  get endpoint(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  translate(source: string, target: string): void {
    this.translations[source] = target;
  }

  defaultReply(call: AnthropicCall): AnthropicReply {
    if (call.kind === 'serialization') return { kind: 'labels' };
    const source = call.source ?? '';
    const known = this.translations[source];
    return { kind: 'translated', target_text: known ?? `${source} (translated)` };
  }

  hold(match: (call: AnthropicCall) => boolean = () => true): () => void {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => { release = resolve; });
    const entry = { match, promise };
    this.holds.push(entry);
    return () => { const at = this.holds.indexOf(entry); if (at >= 0) this.holds.splice(at, 1); release(); };
  }

  translationCalls(): AnthropicCall[] {
    return this.calls.filter((call) => call.kind === 'translation' && call.refusal === null);
  }

  serializationCalls(): AnthropicCall[] {
    return this.calls.filter((call) => call.kind === 'serialization' && call.refusal === null);
  }

  refusedCalls(): AnthropicCall[] {
    return this.calls.filter((call) => call.refusal !== null);
  }

  private record(key: string | null, request: Record<string, unknown>): AnthropicCall {
    const userText = userTextOf(request);
    const schema = JSON.stringify((request.output_config as Record<string, unknown> | undefined)?.format ?? {});
    const call: AnthropicCall = {
      index: this.calls.length, key, request, userText, source: sourceOf(userText),
      kind: /label/i.test(schema) ? 'serialization' : 'translation', refusal: null,
    };
    this.calls.push(call);
    this.timeline.push(`anthropic:request:${call.index}`);
    return call;
  }

  /** The prompt's tokens as the service bills them: read from the cache, written to it, or neither. */
  private promptTokens(request: Record<string, unknown>): Omit<Usage, 'output_tokens'> {
    const settings = JSON.stringify([request.model, request.thinking, request.output_config]), blocks = blocksOf(request);
    const upTo = (n: number): string => settings + blocks.slice(0, n).map((b) => b.text).join('\u0000');
    const tokens = (n: number): number => Math.ceil(blocks.slice(0, n).reduce((sum, b) => sum + b.text.length, 0) / CACHE.characters_per_token);
    const marks = blocks.flatMap((b, i) => (b.marked && tokens(i + 1) >= CACHE.min_tokens ? [i + 1] : []));
    let read = 0;
    for (const mark of marks) for (let n = mark; n > Math.max(0, mark - CACHE.lookback); n--) if (this.cached.has(upTo(n))) { read = Math.max(read, n); break; }
    for (const mark of marks) this.cached.add(upTo(mark));
    const written = Math.max(read, marks.at(-1) ?? 0);
    return { cache_read_input_tokens: tokens(read), cache_creation_input_tokens: tokens(written) - tokens(read), input_tokens: tokens(blocks.length) - tokens(written) };
  }
  private usageFor(call: AnthropicCall, text: string): Usage {
    const base: Usage = { ...this.promptTokens(call.request), output_tokens: 10 + Math.ceil(text.length / 4) };
    return { ...base, ...(this.usageOf === null ? {} : this.usageOf(call, text)) };
  }

  private body(call: AnthropicCall, reply: AnthropicReply): { text: string; stop: string; usage: Usage } | null {
    switch (reply.kind) {
      case 'translated': {
        const text = JSON.stringify({ status: 'translated', target_text: reply.target_text, ...reply.extra });
        return { text, stop: 'end_turn', usage: { ...this.usageFor(call, text), ...reply.usage } };
      }
      case 'unresolved': { const text = JSON.stringify({ status: 'unresolved', target_text: '' }); return { text, stop: 'end_turn', usage: this.usageFor(call, text) }; }
      case 'refusal': return { text: '', stop: 'refusal', usage: this.usageFor(call, '') };
      case 'max_tokens': { const text = reply.partial ?? '{"status":"translated","target_text":"Half of a sent'; return { text, stop: 'max_tokens', usage: this.usageFor(call, text) }; }
      case 'malformed': { const text = '{"status":"translated","target_text": '; return { text, stop: 'end_turn', usage: this.usageFor(call, text) }; }
      case 'none': { const text = JSON.stringify({ status: 'translated', target_text: '(none)' }); return { text, stop: 'end_turn', usage: this.usageFor(call, text) }; }
      case 'empty': { const text = JSON.stringify({ status: 'translated', target_text: '' }); return { text, stop: 'end_turn', usage: this.usageFor(call, text) }; }
      case 'labels': {
        const present = [...call.userText].filter((character) => character in LABELED_DELIMITERS);
        const named = reply.labels ?? Object.fromEntries([...new Set(present)].map((character) => [character, LABELED_DELIMITERS[character]]));
        // the label schema is an array of {character, spoken}: a strict JSON schema cannot describe a map with arbitrary keys
        const text = JSON.stringify({ labels: Object.entries(named).map(([character, spoken]) => ({ character, spoken })) });
        return { text, stop: 'end_turn', usage: this.usageFor(call, text) };
      }
      case 'raw': return { text: reply.text, stop: reply.stop ?? 'end_turn', usage: this.usageFor(call, reply.text) };
      default: return null;
    }
  }

  private chunksOf(text: string): string[] {
    return Array.from({ length: Math.ceil(text.length / this.chunkChars) }, (_, i) => text.slice(i * this.chunkChars, (i + 1) * this.chunkChars));
  }
  /** Writes a reply the way a stream arrives; false when the request was aborted on the way. */
  private async write(text: string, signal: AbortSignal | undefined, give: (delta: string) => void): Promise<boolean> {
    for (const chunk of this.chunksOf(text)) {
      if (this.chunkMs) await new Promise((resolve) => setTimeout(resolve, this.chunkMs));
      if (signal?.aborted) return false;
      give(chunk);
    }
    return true;
  }

  callFn = async (key: string, request: Record<string, unknown>, options: CallOptions = {}): Promise<CallResultShape> => {
    const call = this.record(key === '' ? null : key, request);
    const started = Date.now();
    const failure = (cls: string, status: number, message: string): CallResultShape => ({ ok: false, cls, status, message, total_ms: Date.now() - started });
    if (key !== this.apiKey) { call.refusal = 'auth'; return failure('config_error', 401, 'invalid x-api-key'); }
    const problem = validateRequest(request);
    if (problem !== null) { call.refusal = problem; this.timeline.push(`anthropic:refused:${problem}`); return failure('config_error', 400, problem); }
    for (const hold of [...this.holds]) if (hold.match(call)) await hold.promise;
    const reply = await this.script(call);
    if (reply.kind === 'http') return failure(reply.status >= 500 ? 'server_5xx' : 'config_error', reply.status, `http ${reply.status}`);
    if (reply.kind === 'hang') {
      await new Promise<void>((resolve) => {
        const timer = options.totalMs === undefined ? null : setTimeout(resolve, options.totalMs);
        options.signal?.addEventListener('abort', () => { if (timer !== null) clearTimeout(timer); resolve(); });
      });
      return failure(options.signal?.aborted === true ? 'aborted' : 'timeout', 0, 'no complete reply in time');
    }
    if (reply.kind === 'cut') {
      if (!await this.write(reply.text, options.signal, options.onText ?? (() => {}))) return failure('aborted', 0, 'aborted');
      return failure('parse_failed', 200, 'stream ended without a valid final usage count');
    }
    const built = this.body(call, reply);
    if (built === null) return failure('server_5xx', 500, 'unscripted reply');
    if (!await this.write(built.text, options.signal, options.onText ?? (() => {}))) return failure('aborted', 0, 'aborted');
    const model = String(request.model);
    if (reply.kind === 'refusal') return { ok: false, cls: 'refusal', status: 200, message: 'refusal', total_ms: Date.now() - started, usage: built.usage, text: built.text, model };
    if (reply.kind === 'max_tokens') return { ok: false, cls: 'truncated', status: 200, message: 'max_tokens', total_ms: Date.now() - started, usage: built.usage, text: built.text, model };
    return { ok: true, text: built.text, usage: built.usage, model, stop_reason: built.stop, first_token_ms: 1, total_ms: Date.now() - started };
  };

  async listen(): Promise<void> {
    const server = http.createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on('data', (part: Buffer) => parts.push(part));
      req.on('end', () => { void this.serve(req, res, Buffer.concat(parts).toString('utf8')); });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
  }

  private async serve(req: http.IncomingMessage, res: http.ServerResponse, bodyText: string): Promise<void> {
    const fail = (status: number, type: string, message: string): void => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ type: 'error', error: { type, message } })); };
    if (req.method !== 'POST' || req.url !== '/v1/messages') { fail(404, 'not_found_error', 'not found'); return; }
    let request: Record<string, unknown>;
    try { request = JSON.parse(bodyText) as Record<string, unknown>; } catch { fail(400, 'invalid_request_error', 'bad json'); return; }
    const key = req.headers['x-api-key'];
    const call = this.record(typeof key === 'string' ? key : null, request);
    if (key !== this.apiKey) { call.refusal = 'auth'; fail(401, 'authentication_error', 'invalid x-api-key'); return; }
    const problem = validateRequest(request);
    if (problem !== null) { call.refusal = problem; fail(400, 'invalid_request_error', problem); return; }
    for (const hold of [...this.holds]) if (hold.match(call)) await hold.promise;
    const reply = await this.script(call);
    if (reply.kind === 'http') { fail(reply.status, 'api_error', `http ${reply.status}`); return; }
    if (reply.kind === 'hang') { await new Promise<void>((resolve) => { res.on('close', () => resolve()); }); return; }
    const built = this.body(call, reply);
    if (built === null) { fail(500, 'api_error', 'unscripted reply'); return; }
    const model = String(request.model);
    if (request.stream !== true) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: `msg_${call.index}`, type: 'message', role: 'assistant', model, content: [{ type: 'text', text: built.text }], stop_reason: built.stop, usage: built.usage }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const event = (name: string, data: unknown): void => { res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`); };
    event('message_start', { type: 'message_start', message: { id: `msg_${call.index}`, type: 'message', role: 'assistant', model, content: [], usage: { ...built.usage, output_tokens: 1 } } });
    event('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    await this.write(built.text, undefined, (text) => event('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }));
    event('content_block_stop', { type: 'content_block_stop', index: 0 });
    event('message_delta', { type: 'message_delta', delta: { stop_reason: built.stop }, usage: built.usage });
    event('message_stop', { type: 'message_stop' });
    res.end();
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (server === null) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
