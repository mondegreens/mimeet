import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fragments, ODD_FRAGMENT_SIZES, patternBytes } from '../fixtures/audio.ts';
import { PCM_FORMATS } from './dialogue.ts';

export const HTTP_STREAM_PATH = '/v1/text-to-dialogue/stream';
export const HTTP_QUERY_PARAMS = ['output_format', 'enable_logging'];
export const HTTP_BODY_FIELDS = ['model_id', 'inputs', 'language_code', 'pronunciation_dictionary_locators', 'seed', 'apply_text_normalization', 'previous_text', 'future_text', 'previous_request_ids', 'next_request_ids'];
export const HTTP_INPUT_FIELDS = ['text', 'voice_id'];
export const RELIABLE_TEXT_CHARACTERS = 2000;
export const V3_REQUEST_CHARACTERS = 5000;
export const CONTEXT_TEXT_CHARACTERS = 100;
export const MAX_VOICES = 10;
export const MAX_LOCATORS = 3;
export const MAX_REQUEST_IDS = 3;

export type DialogueHttpOptions = {
  apiKey?: string;
  framesPerChar?: number;
  fragmentSizes?: number[];
  languages?: string[];
  /** the voices the service has; any other is refused as the real one refuses it */
  acceptVoices?: string[] | null;
  timeline?: string[];
};

export type HttpRequestRecord = {
  index: number;
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
  text: string;
  status: number;
  refusal: string | null;
};

type Verdict = { status: number; refusal: string | null; text: string; frames: number };

/** The service's error body, in the shape the real one sends. */
const refusalBody = (verdict: Verdict): string => JSON.stringify({ detail: { type: 'invalid_request', code: verdict.refusal, message: `refused: ${verdict.refusal}`, status: verdict.refusal } });

export class DialogueHttpMock {
  readonly apiKey: string;
  readonly requests: HttpRequestRecord[] = [];
  readonly timeline: string[];
  private readonly framesPerChar: number;
  private readonly fragmentSizes: number[];
  private readonly languages: string[] | null;
  private readonly acceptVoices: string[] | null;
  private gate: Promise<void> | null = null;
  private openGate: (() => void) | null = null;
  private server: http.Server | null = null;
  port = 0;

  constructor(options: DialogueHttpOptions = {}) {
    this.apiKey = options.apiKey ?? 'test-elevenlabs-key';
    this.framesPerChar = options.framesPerChar ?? 480;
    this.fragmentSizes = options.fragmentSizes ?? ODD_FRAGMENT_SIZES;
    this.languages = options.languages ?? null;
    this.acceptVoices = options.acceptVoices ?? null;
    this.timeline = options.timeline ?? [];
  }

  get endpoint(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  holdAudio(): () => void {
    this.gate = new Promise<void>((resolve) => { this.openGate = resolve; });
    return () => { const open = this.openGate; this.gate = null; this.openGate = null; if (open !== null) open(); };
  }

  accepted(): HttpRequestRecord[] {
    return this.requests.filter((request) => request.status === 200);
  }

  refused(): HttpRequestRecord[] {
    return this.requests.filter((request) => request.status !== 200);
  }

  inspect(method: string, url: URL, headers: Record<string, string>, bodyText: string): Verdict {
    const lower: Record<string, string> = {};
    for (const [name, value] of Object.entries(headers)) lower[name.toLowerCase()] = value;
    let body: Record<string, unknown> | null = null;
    const record: HttpRequestRecord = { index: this.requests.length, method, path: url.pathname, query: url.searchParams, headers: lower, body: null, text: '', status: 200, refusal: null };
    this.requests.push(record);
    const refuse = (status: number, reason: string): Verdict => { record.status = status; record.refusal = reason; this.timeline.push(`dialogue_http:refused:${reason}`); return { status, refusal: reason, text: '', frames: 0 }; };
    if (method !== 'POST' || url.pathname !== HTTP_STREAM_PATH) return refuse(404, 'path');
    if (lower['xi-api-key'] !== this.apiKey) return refuse(401, 'auth');
    for (const name of new Set(url.searchParams.keys())) if (!HTTP_QUERY_PARAMS.includes(name)) return refuse(400, `query:${name}`);
    const format = url.searchParams.get('output_format');
    if (format === null || !PCM_FORMATS.includes(format)) return refuse(400, 'output_format');
    try { body = JSON.parse(bodyText) as Record<string, unknown>; } catch { return refuse(400, 'bad_json'); }
    record.body = body;
    if (body === null || typeof body !== 'object' || Array.isArray(body)) return refuse(400, 'not_an_object');
    for (const key of Object.keys(body)) if (!HTTP_BODY_FIELDS.includes(key)) return refuse(400, `field:${key}`);
    if (typeof body.model_id !== 'string' || !(body.model_id.startsWith('eleven_v3') || body.model_id.startsWith('eleven_v4'))) return refuse(400, 'model_id');
    if (!Array.isArray(body.inputs) || body.inputs.length === 0) return refuse(400, 'inputs');
    const voices = new Set<string>();
    let characters = 0;
    let text = '';
    for (const input of body.inputs as unknown[]) {
      if (input === null || typeof input !== 'object') return refuse(400, 'input_shape');
      const fields = input as Record<string, unknown>;
      for (const key of Object.keys(fields)) if (!HTTP_INPUT_FIELDS.includes(key)) return refuse(400, `input_field:${key}`);
      if (typeof fields.text !== 'string' || typeof fields.voice_id !== 'string') return refuse(400, 'input_values');
      if (this.acceptVoices !== null && !this.acceptVoices.includes(fields.voice_id)) return refuse(400, 'voice_not_found');
      voices.add(fields.voice_id);
      characters += [...fields.text].length;
      text += fields.text;
    }
    if (voices.size > MAX_VOICES) return refuse(400, 'too_many_voices');
    if (characters > V3_REQUEST_CHARACTERS) return refuse(400, 'text_too_long');
    for (const key of ['previous_text', 'future_text']) if (typeof body[key] === 'string' && [...(body[key] as string)].length > CONTEXT_TEXT_CHARACTERS) return refuse(400, `${key}_too_long`);
    for (const key of ['previous_request_ids', 'next_request_ids']) if (Array.isArray(body[key]) && (body[key] as unknown[]).length > MAX_REQUEST_IDS) return refuse(400, `${key}_too_many`);
    if (Array.isArray(body.pronunciation_dictionary_locators)) {
      if (body.pronunciation_dictionary_locators.length > MAX_LOCATORS) return refuse(400, 'locators_too_many');
      for (const locator of body.pronunciation_dictionary_locators as Record<string, unknown>[]) {
        if (typeof locator.pronunciation_dictionary_id !== 'string' || typeof locator.version_id !== 'string') return refuse(400, 'locator_incomplete');
      }
    }
    if (body.apply_text_normalization !== undefined && !['auto', 'on', 'off'].includes(String(body.apply_text_normalization))) return refuse(400, 'apply_text_normalization');
    if (typeof body.language_code === 'string' && this.languages !== null && !this.languages.includes(body.language_code.split('-')[0].toLowerCase())) return refuse(400, 'language');
    record.text = text;
    this.timeline.push(`dialogue_http:request:${record.index}`);
    return { status: 200, refusal: null, text, frames: [...text].length * this.framesPerChar };
  }

  chunksFor(verdict: Verdict): Buffer[] {
    const bytes = patternBytes(0, verdict.frames, 2);
    return fragments(bytes, this.fragmentSizes);
  }

  stream(verdict: Verdict): ReadableStream<Uint8Array> {
    const chunks = this.chunksFor(verdict);
    let index = 0;
    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        if (this.gate !== null) await this.gate;
        if (index >= chunks.length) { controller.close(); return; }
        controller.enqueue(new Uint8Array(chunks[index]));
        index += 1;
        await new Promise<void>((resolve) => setImmediate(resolve));
      },
    });
  }

  fetchFn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => { headers[name] = value; });
    const verdict = this.inspect(String(init?.method ?? 'GET'), url, headers, typeof init?.body === 'string' ? init.body : '');
    if (verdict.status !== 200) return new Response(refusalBody(verdict), { status: verdict.status });
    return new Response(this.stream(verdict), { status: 200, headers: { 'content-type': 'audio/pcm' } });
  };

  async listen(): Promise<void> {
    const server = http.createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on('data', (part: Buffer) => parts.push(part));
      req.on('end', () => {
        const headers: Record<string, string> = {};
        for (const [name, value] of Object.entries(req.headers)) if (typeof value === 'string') headers[name] = value;
        const verdict = this.inspect(req.method ?? 'GET', new URL(req.url ?? '/', 'http://127.0.0.1'), headers, Buffer.concat(parts).toString('utf8'));
        if (verdict.status !== 200) { res.writeHead(verdict.status, { 'content-type': 'application/json' }); res.end(refusalBody(verdict)); return; }
        res.writeHead(200, { 'content-type': 'audio/pcm' });
        void (async () => {
          for (const chunk of this.chunksFor(verdict)) {
            if (this.gate !== null) await this.gate;
            res.write(chunk);
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
          res.end();
        })();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (server === null) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
