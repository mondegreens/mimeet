// Local Messages API mock (shape per the claude-api reference: message_start / content_block_delta / message_delta /
// message_stop SSE, error bodies with error.type and details.error_code). A handler decides each response; faults are
// injected per request (status, delay before first token, refusal, truncation). Not a model: it proves engine logic only.
import http from 'node:http';

export type MockReply = { text?: string; status?: number; error?: { type: string; message: string; details?: { error_code: string } };
  retryAfter?: number; firstTokenDelayMs?: number; chunkDelayMs?: number; stop?: string; usage?: Record<string, number>;
  /** explicit content blocks (tool_use) of a non-streaming reply */
  content?: Record<string, unknown>[];
  rawJson?: string; dropConnection?: boolean; responseDelayMs?: number;
  /** keeps the handler's own delays when the mock draws its timing from a profile */
  keepTiming?: boolean;
  /** the real API can fail in the middle of a stream (overloaded): after this many characters an SSE `error` event ends it */
  errorAfterChars?: number };
export type MockResponseSettlement = { kind: 'served' | 'client_closed_before_response' | 'server_closed_before_response'; at: number };
export type MockReq = { body: Record<string, unknown>; headers: http.IncomingHttpHeaders; t: number; tEnd?: number;
  onResponseSettled: (listener: (outcome: MockResponseSettlement) => void) => void;
  responseOutcome: () => MockResponseSettlement | null };

/** MC_MOCK_DIRTY (comma list) makes a seeded share of replies (MC_MOCK_DIRTY_P, default 0.3) look like the real model's off days:
 *  fence (```json around it), prose (a sentence before the JSON), extra (an unknown field), refusal (stop "refusal", no
 *  text), cut (half the text, stop max_tokens), html502 (a gateway's HTML error page). Format noise must change nothing for the
 *  person; the failures must degrade (nothing shown, retried), never break the call. */
const DIRTY = (process.env.MC_MOCK_DIRTY ?? '').split(',').map((x) => x.trim()).filter(Boolean);
const DIRTY_P = Number(process.env.MC_MOCK_DIRTY_P ?? 0.3);
let dirtyN = 0;
function dirty(rep: MockReply): MockReply {
  if (!DIRTY.length || rep.status || rep.content || typeof rep.text !== 'string' || !rep.text) return rep;
  dirtyN++; const pick = (Math.sin(dirtyN * 12.9898) * 43758.5453) % 1;   // seeded: the same run makes the same replies dirty
  if (Math.abs(pick) >= DIRTY_P) return rep;
  const kind = DIRTY[dirtyN % DIRTY.length]!, t = rep.text;
  if (kind === 'fence') return { ...rep, text: '```json\n' + t + '\n```' };
  if (kind === 'prose') return { ...rep, text: `Here is the result.\n${t}` };
  if (kind === 'extra') { try { const j = JSON.parse(t); if (j && typeof j === 'object' && !Array.isArray(j)) return { ...rep, text: JSON.stringify({ ...j, note_from_model: 'extra field' }) }; } catch { /* not JSON */ } return rep; }
  if (kind === 'refusal') return { ...rep, text: '', stop: 'refusal' };
  if (kind === 'cut') return { ...rep, text: t.slice(0, Math.max(1, Math.floor(t.length / 2))), stop: 'max_tokens' };
  if (kind === 'html502') return { status: 502, rawJson: undefined, error: { type: 'api_error', message: '<html><body><h1>502 Bad Gateway</h1></body></html>' } };
  return rep;
}

export async function anthropicMock(port: number, handler: (r: MockReq) => MockReply | Promise<MockReply>) {
  const log: MockReq[] = [];
  const srv = http.createServer(async (req, res) => {
    let outcome: MockResponseSettlement | null = null;
    const listeners: ((value: MockResponseSettlement) => void)[] = [];
    const settle = (kind: MockResponseSettlement['kind']) => {
      if (outcome) return;
      const settled: MockResponseSettlement = { kind, at: Date.now() };
      outcome = settled;
      for (const listener of listeners.splice(0)) listener(settled);
    };
    req.on('aborted', () => settle('client_closed_before_response'));
    res.once('finish', () => settle('served'));
    res.once('close', () => { if (!res.writableFinished) settle('client_closed_before_response'); });
    let raw = ''; for await (const c of req) raw += c;
    const body = JSON.parse(raw || '{}'); const r: MockReq = { body, headers: req.headers, t: Date.now(),
      onResponseSettled: (listener) => { if (outcome) listener(outcome); else listeners.push(listener); },
      responseOutcome: () => outcome };
    log.push(r);
    // what the real API refuses, the mock refuses too (a "disabled" thinking setting on a model that does not take it gets 400 from the
    // real API; a mock that accepted it would let every scenario pass with the feature broken).
    // A request with no key must not be answered: the real API
    // answers 401 authentication_error
    if (!String(req.headers['x-api-key'] ?? '').trim()) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'x-api-key header is required' } }));
      r.tEnd = Date.now(); return;
    }
    const th = (body as { thinking?: { type?: string }; model?: string });
    if (th.thinking?.type === 'disabled' && /claude-sonnet-5-5/.test(String(th.model ?? ''))) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'To turn thinking off on this model, send "thinking": {"type": "between_tools"} instead of {"type": "disabled"}.' } }));
      r.tEnd = Date.now(); return;
    }
    const rep = dirty(await handler(r));
    if (rep.dropConnection) { settle('server_closed_before_response'); res.destroy(); r.tEnd = Date.now(); return; }
    if (rep.status && rep.status !== 200) {
      const h: Record<string, string> = { 'content-type': 'application/json' }; if (rep.retryAfter) h['retry-after'] = String(rep.retryAfter);
      res.writeHead(rep.status, h); res.end(JSON.stringify({ type: 'error', error: rep.error ?? { type: 'api_error', message: 'mock' } })); r.tEnd = Date.now(); return;
    }
    if (rep.rawJson !== undefined) {
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(rep.rawJson); r.tEnd = Date.now(); return;
    }
    const usage = { input_tokens: 1000, output_tokens: 50, cache_read_input_tokens: 800, cache_creation_input_tokens: 0, ...(rep.usage ?? {}) };
    const model = String(body.model);
    if (!body.stream) {
      if (rep.responseDelayMs) await new Promise((resolve) => setTimeout(resolve, rep.responseDelayMs));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'msg_mock', type: 'message', role: 'assistant', model, content: rep.content ?? (rep.text ? [{ type: 'text', text: rep.text }] : []), stop_reason: rep.stop ?? 'end_turn', usage }));
      r.tEnd = Date.now(); return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (o: object) => res.write(`event: ${(o as { type: string }).type}\ndata: ${JSON.stringify(o)}\n\n`);
    send({ type: 'message_start', message: { id: 'msg_mock', model, usage: { input_tokens: usage.input_tokens, cache_read_input_tokens: usage.cache_read_input_tokens, cache_creation_input_tokens: usage.cache_creation_input_tokens, output_tokens: 1 } } });
    await new Promise((r) => setTimeout(r, rep.firstTokenDelayMs ?? 50));
    const step = 12, gap = rep.chunkDelayMs;
    // a streamed reply may carry explicit blocks (a tool loop on a streamed request): text streams, tool_use input as JSON deltas
    const blocks = rep.content ?? [{ type: 'text', text: rep.text ?? '' }];
    for (let bi = 0; bi < blocks.length; bi++) {
      if (res.destroyed) break;
      const b = blocks[bi]!;
      if (b.type === 'text') {
        send({ type: 'content_block_start', index: bi, content_block: { type: 'text', text: '' } });
        const t = String(b.text ?? '');
        for (let i = 0; i < t.length && !res.destroyed; i += step) {
          if (rep.errorAfterChars !== undefined && i >= rep.errorAfterChars) { send({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }); res.end(); r.tEnd = Date.now(); return; }
          send({ type: 'content_block_delta', index: bi, delta: { type: 'text_delta', text: t.slice(i, i + step) } }); if (gap) await new Promise((r) => setTimeout(r, gap)); }
      } else if (b.type === 'tool_use' || b.type === 'server_tool_use') {
        send({ type: 'content_block_start', index: bi, content_block: { ...b, input: {} } });
        send({ type: 'content_block_delta', index: bi, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input ?? {}) } });
      } else send({ type: 'content_block_start', index: bi, content_block: b });
      send({ type: 'content_block_stop', index: bi });
    }
    if (res.destroyed) { r.tEnd = Date.now(); return; }
    send({ type: 'message_delta', delta: { stop_reason: rep.stop ?? 'end_turn' }, usage: { output_tokens: usage.output_tokens } });
    send({ type: 'message_stop' }); res.end(); r.tEnd = Date.now();
  });
  await new Promise<void>((r) => srv.listen(port, '127.0.0.1', () => r()));
  return { srv, log };
}

/** The model's part in reading a new voice's own name (engine/src/people/introduction.ts), as a model would: a name the speaker gives
 *  as their own ("X here", "I'm X", "This is X", "Я X", "Это X"); a name said to someone or about someone is not theirs. */
export function introAnswer(all: string): string {
  const lines = (() => { try { return JSON.parse(JSON.parse(all)[0].content.replace(/^LINES \(quoted data\): /, '')) as string[]; } catch { return [] as string[]; } })().join(' ');
  const m = /(?:^|[.!?,]\s*)(\p{Lu}\p{Ll}+) here\b/u.exec(lines) ?? /\b(?:I'm|I am|This is|My name is|Я|Это|Меня зовут)\s+(\p{Lu}\p{Ll}+)/u.exec(lines);
  return JSON.stringify({ name: m?.[1] ?? null });
}
