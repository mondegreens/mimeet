// Anthropic Messages API client for the engine: raw fetch + SSE, no SDK retries (the engine is the only
// retry layer), every response classified once at the boundary, usage → spend ledger.
import { withOwnerReq } from '../owner.ts';
import { appendTrace, currentOrigin, traceFile } from './origin.ts';
export type ErrorClass = 'rate_limited' | 'ramp_limited' | 'spend_cap' | 'self_limit' | 'balance' | 'overloaded' | 'server_5xx'
  | 'timeout' | 'refusal' | 'truncated' | 'parse_failed' | 'config_error' | 'network' | 'aborted';
export type Usage = { input_tokens: number; output_tokens: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number; thinking_chars?: number;
  cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number }; server_tool_use?: { web_search_requests?: number } };
/** Where a call's cost goes, as an exact count: `call()` itself writes every response that carries a
 *  token count, answered or not (a broken-off, refused, truncated or unparsable answer is billed too), so no caller can skip it. */
export type SpendTag = { ledger?: { record(callId: string, cls: string, requested: string, served: string, u: Usage, exact?: boolean): number; recordLost(callId: string, cls: string, model: string, why: string): void;
  writeFailures?: number; reserveRequest?(callId: string, req: Req): { ok: true; usd: number; settle: (state: 'exact' | 'estimated' | 'unknown' | 'not_billed', chargeUsd?: number, persisted?: boolean) => void } | { ok: false; usd: number; total: number; limit: number } | null } | null; callId: string; cls: string;
  /** the call chain this request belongs to (model trace): the card, the line, the practice turn; unset fields come from the async origin */
  hint_id?: string; seg_id?: string; turn?: number; src?: string };
export type CallResult = { ok: true; text: string; usage: Usage; model: string; stop_reason: string; first_token_ms: number; total_ms: number; retry_after_s?: number; content?: Record<string, unknown>[] }
  | { ok: false; cls: ErrorClass; status: number; message: string; retry_after_s?: number; first_token_ms?: number; total_ms: number; usage?: Usage; text?: string; model?: string };
export type Req = Record<string, unknown> & { model: string; max_tokens: number; stream?: boolean };

function finiteCount(x: unknown): x is number { return typeof x === 'number' && Number.isSafeInteger(x) && x >= 0; }
function isUsage(x: unknown): x is Usage {
  if (!x || typeof x !== 'object') return false;
  const u = x as Record<string, unknown>;
  if (!finiteCount(u.input_tokens) || !finiteCount(u.output_tokens)) return false;
  for (const k of ['cache_creation_input_tokens', 'cache_read_input_tokens'] as const) if (u[k] !== undefined && !finiteCount(u[k])) return false;
  if (u.cache_creation !== undefined) {
    if (!u.cache_creation || typeof u.cache_creation !== 'object') return false;
    const c = u.cache_creation as Record<string, unknown>;
    if (c.ephemeral_5m_input_tokens !== undefined && !finiteCount(c.ephemeral_5m_input_tokens)) return false;
    if (c.ephemeral_1h_input_tokens !== undefined && !finiteCount(c.ephemeral_1h_input_tokens)) return false;
  }
  if (u.server_tool_use !== undefined && (!u.server_tool_use || typeof u.server_tool_use !== 'object' || !finiteCount((u.server_tool_use as Record<string, unknown>).web_search_requests))) return false;
  return true;
}
function isUsageDelta(x: unknown): x is Partial<Usage> {
  if (!x || typeof x !== 'object') return false;
  const u = x as Record<string, unknown>;
  if (u.input_tokens !== undefined && !finiteCount(u.input_tokens)) return false;
  if (u.output_tokens !== undefined && !finiteCount(u.output_tokens)) return false;
  return Object.keys(u).length > 0;
}
function isStop(x: unknown): x is string { return typeof x === 'string' && ['end_turn', 'max_tokens', 'stop_sequence', 'tool_use', 'refusal'].includes(x); }

export const BASE_URL = process.env.MC_ANTHROPIC_URL ?? 'https://api.anthropic.com';

export function classify(status: number, body: { error?: { type?: string; message?: string; details?: { error_code?: string } } } | undefined): ErrorClass {
  const e = body?.error ?? {}, msg = e.message ?? '', code = e.details?.error_code ?? '';
  if (status === 429) return code === 'ramp_limit_exceeded' ? 'ramp_limited' : code === 'enforced_spend_limit_reached' || /spend limit/i.test(msg) ? 'spend_cap' : 'rate_limited';
  if (status === 402) return 'balance';
  if (status === 400 && /credit balance/i.test(msg)) return 'balance';
  if (status === 400 && /^You have reached your specified (workspace )?API usage limits/i.test(msg)) return 'self_limit';
  if (status === 529) return 'overloaded';
  if (status >= 500) return 'server_5xx';
  return 'config_error';      // 401, 403, 404, 413 and any other 400: zero retries
}

/** One request. onText gets streamed text deltas; firstTokenMs and totalMs are deadlines. */
/** Server-side refusal fallbacks, made right in one place (claude-api reference): Haiku 5.5 has none (a list is a 400,
 *  "default" does nothing), so the field is dropped there; everywhere else it needs its beta header, which is added. */
export const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
export function fallbackSafe(req: Req, betas: string[] = []): { req: Req; betas: string[] } {
  if (req.fallbacks === undefined) return { req, betas };
  if (/haiku/.test(String(req.model))) { const { fallbacks: _f, ...rest } = req; void _f; return { req: rest as Req, betas }; }
  return { req, betas: betas.some((b) => b.startsWith('server-side-fallback-')) ? betas : [...betas, FALLBACK_BETA] };
}
/** `signal`: the caller withdraws the request (a draft the final did not confirm, a full answer replaced by a newer question):
 *  the result is `aborted`, never retried; tokens already counted are billed, a request lost before any count is counted lost. */
/** One request. Every request is traced (models/trace: kind, model, part sizes, cache, timing, what ran beside it). */
/** `baseUrl` replaces the API origin for one request (a test endpoint the caller already validated); absent, BASE_URL applies. */
export type CallOpt = { firstTokenMs?: number; totalMs: number; betas?: string[]; onText?: (d: string) => void; spend?: SpendTag; signal?: AbortSignal; transport?: 'api'; baseUrl?: string };
export async function call(key: string, reqIn: Req, opt: CallOpt): Promise<CallResult> {
  const req0 = withOwnerReq(reqIn);   // prompts name the person {OWNER} (owner.ts)
  const started = Date.now(); const id = traceBegin(opt.spend?.cls ?? '?');
  const r = await callInner(key, req0, opt);
  traceEnd(id, req0, r, opt.spend, started);
  return r;
}
async function callInner(key: string, req0: Req, opt: CallOpt): Promise<CallResult> {
  const { req, betas } = fallbackSafe(req0, opt.betas ?? []);
  const t0 = performance.now();
  const reservation = opt.spend?.ledger?.reserveRequest?.(opt.spend.callId, req0);
  if (reservation && !reservation.ok) return { ok: false, cls: 'spend_cap', status: 0,
    message: `request reservation $${reservation.usd.toFixed(6)} exceeds remaining budget`, total_ms: performance.now() - t0 };
  const settleReservation = reservation?.ok ? reservation.settle : () => {};
  // A pre-cancelled call has not crossed the transport boundary; release its reservation without recording a lost request.
  if (opt.signal?.aborted) {
    settleReservation('not_billed');
    return { ok: false, cls: 'aborted', status: 0, message: 'aborted before transport', total_ms: performance.now() - t0 };
  }
  const ac = new AbortController();
  if (opt.signal) { if (opt.signal.aborted) ac.abort('aborted'); else opt.signal.addEventListener('abort', () => ac.abort('aborted'), { once: true }); }
  const why = (): ErrorClass => (ac.signal.reason === 'aborted' ? 'aborted' : ac.signal.aborted ? 'timeout' : 'network');
  let first = -1;
  const total = setTimeout(() => ac.abort('total'), opt.totalMs);
  const ft = opt.firstTokenMs ? setTimeout(() => { if (first < 0) ac.abort('first_token'); }, opt.firstTokenMs) : undefined;
  const headers: Record<string, string> = { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' };
  if (betas.length) headers['anthropic-beta'] = betas.join(',');
  // the bill: exact when the API's final count arrived (a whole response, or a stream's last message_delta); a stream cut off after
  // its first count is priced on what had arrived and marked as an estimate; a request sent and lost before any count is counted
  // as lost (its cost cannot be known); an HTTP error is not billed
  let finalCount = false, sent = false;
  const done = (r: CallResult) => {
    clearTimeout(total); clearTimeout(ft);
    const sp = opt.spend; if (sp?.ledger) {
      const u = r.usage; const served = r.model ?? req.model;
      if (!r.ok && r.status > 0 && r.status !== 200) settleReservation('not_billed');
      else if (u) {
        const before = sp.ledger.writeFailures ?? 0;
        const charged = sp.ledger.record(sp.callId, sp.cls, req.model, served, u, finalCount);
        const persisted = (sp.ledger.writeFailures ?? before) === before && Number.isFinite(charged);
        settleReservation(finalCount ? 'exact' : 'estimated', charged, persisted);
      } else if (sent && (r.ok || r.status === 0 || r.status === 200)) {
        sp.ledger.recordLost(sp.callId, sp.cls, req.model, r.ok ? 'missing_usage' : r.cls);
        settleReservation('unknown');
      } else settleReservation('not_billed');
    } else if (!r.ok && r.status > 0 && r.status !== 200) settleReservation('not_billed');
    else if (sent) settleReservation('unknown');
    return r;
  };
  let res: Response;
  sent = true;
  try { res = await fetch(`${opt.baseUrl ?? BASE_URL}/v1/messages`, { method: 'POST', headers, body: JSON.stringify(req), signal: ac.signal }); }
  catch (e) { return done({ ok: false, cls: why(), status: 0, message: String(ac.signal.reason ?? e), total_ms: performance.now() - t0 }); }
  const ra = res.headers.get('retry-after'); const retryAfter = ra ? Number(ra) : undefined;
  if (!res.ok) {
    let body: unknown; try { body = await res.json(); } catch { body = undefined; }
    const b = body as { error?: { message?: string } } | undefined;
    return done({ ok: false, cls: classify(res.status, b as never), status: res.status, message: b?.error?.message ?? '', retry_after_s: retryAfter, total_ms: performance.now() - t0 });
  }
  if (!req.stream) {
    let raw: unknown;
    try { raw = await res.json(); }
    catch (e) { return done({ ok: false, cls: 'parse_failed', status: 200, message: String(e).slice(0, 160), total_ms: performance.now() - t0 }); }
    const j = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const usage = isUsage(j.usage) ? j.usage : undefined, model = typeof j.model === 'string' && j.model ? j.model : undefined;
    const content = Array.isArray(j.content) && j.content.every((c) => c && typeof c === 'object' && typeof (c as Record<string, unknown>).type === 'string'
      && ((c as Record<string, unknown>).type !== 'text' || typeof (c as Record<string, unknown>).text === 'string')) ? j.content as { type: string; text?: string }[] : undefined;
    if (!usage || !model || !content || !isStop(j.stop_reason)) return done({ ok: false, cls: 'parse_failed', status: 200,
      message: 'invalid message response schema', total_ms: performance.now() - t0, ...(usage ? { usage } : {}), ...(model ? { model } : {}) });
    finalCount = true;
    const text = content.filter((c) => c.type === 'text').map((c) => c.text!).join('');
    first = performance.now() - t0;
    const r = classifyOk(text, usage, model, j.stop_reason, first, performance.now() - t0);
    if (r.ok) r.content = content as Record<string, unknown>[];          // the full blocks, for a tool loop (tool_use, server tool results)
    return done(r);
  }
  let text = '', usage: Usage | undefined, model = req.model, stop = '';
  // the content blocks as they stream (text, tool_use, server tools, thinking), so a streamed tool loop can send them back
  const blocks: Record<string, unknown>[] = []; const json: string[] = [];
  try {
    const dec = new TextDecoder(); let buf = '';
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buf += dec.decode(chunk, { stream: true });
      let i: number;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const ev = buf.slice(0, i); buf = buf.slice(i + 2);
        const data = ev.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('');
        if (!data) continue;
        let m: Record<string, any>;
        try { m = JSON.parse(data); }
        catch (e) { return done({ ok: false, cls: 'parse_failed', status: 200, message: String(e).slice(0, 160), total_ms: performance.now() - t0, text, usage, model }); }
        if (!m || typeof m !== 'object' || typeof m.type !== 'string') return done({ ok: false, cls: 'parse_failed', status: 200, message: 'invalid stream event', total_ms: performance.now() - t0, text, usage, model });
        if (m.type === 'message_start') {
          const msg = m.message && typeof m.message === 'object' ? m.message as Record<string, unknown> : {};
          if (!isUsage(msg.usage) || typeof msg.model !== 'string' || !msg.model) return done({ ok: false, cls: 'parse_failed', status: 200, message: 'invalid message_start schema', total_ms: performance.now() - t0, text, usage, model });
          usage = msg.usage; model = msg.model;
        }
        else if (m.type === 'content_block_start') { blocks[m.index] = { ...m.content_block }; json[m.index] = ''; }
        else if (m.type === 'content_block_delta' && m.delta?.type === 'text_delta' && typeof m.delta.text === 'string') {
          if (first < 0) first = performance.now() - t0;
          text += m.delta.text; opt.onText?.(m.delta.text);
          const b = blocks[m.index]; if (b) b.text = String(b.text ?? '') + m.delta.text;
        }
        else if (m.type === 'content_block_delta' && m.delta?.type === 'input_json_delta') json[m.index] = (json[m.index] ?? '') + m.delta.partial_json;
        else if (m.type === 'content_block_delta' && m.delta?.type === 'thinking_delta') { const b = blocks[m.index]; if (b) b.thinking = String(b.thinking ?? '') + m.delta.thinking; }
        else if (m.type === 'content_block_delta' && m.delta?.type === 'signature_delta') { const b = blocks[m.index]; if (b) b.signature = m.delta.signature; }
        else if (m.type === 'content_block_stop') { const b = blocks[m.index]; if (b && json[m.index]) { try { b.input = JSON.parse(json[m.index]!); } catch { b.input = {}; } } }
        else if (m.type === 'message_delta') {
          const merged = isUsageDelta(m.usage) ? { ...usage, ...m.usage } : null;
          if (merged && isUsage(merged) && isStop(m.delta?.stop_reason)) { stop = m.delta.stop_reason; usage = merged; finalCount = true; }
          else { finalCount = false; stop = ''; }
        }
        else if (m.type === 'error') return done({ ok: false, cls: m.error?.type === 'overloaded_error' ? 'overloaded' : 'server_5xx', status: 200, message: m.error?.message ?? '', total_ms: performance.now() - t0, text, usage, model });
      }
    }
  } catch (e) {
    return done({ ok: false, cls: why(), status: 200, message: String(ac.signal.reason ?? e), first_token_ms: first, total_ms: performance.now() - t0, text, usage, model });
  }
  if (!finalCount || !usage || !isStop(stop)) return done({ ok: false, cls: 'parse_failed', status: 200, message: 'stream ended without a valid final usage count', first_token_ms: first, total_ms: performance.now() - t0, text, usage, model });
  const r = classifyOk(text, usage, model, stop, first, performance.now() - t0);
  if (r.ok) r.content = blocks.filter(Boolean);
  return done(r);
}
function classifyOk(text: string, usage: Usage, model: string, stop: string, first: number, total: number): CallResult {
  if (stop === 'refusal') return { ok: false, cls: 'refusal', status: 200, message: 'refusal', total_ms: total, usage, text, model };
  if (stop === 'max_tokens') return { ok: false, cls: 'truncated', status: 200, message: 'max_tokens', total_ms: total, usage, text, model };
  return { ok: true, text, usage, model, stop_reason: stop, first_token_ms: first, total_ms: total };
}



// ---- the model trace: $MC/run/model-trace.jsonl, one line per request (tests with MC_ANTHROPIC_URL write it only when MC_TRACE_FILE is set) ----
const inFlight = new Map<number, string>(); let traceSeq = 0;
function traceBegin(cls: string): number { const id = ++traceSeq; inFlight.set(id, cls); return id; }
const sizeOf = (x: unknown): number => typeof x === 'string' ? x.length : Array.isArray(x) ? x.reduce((a: number, b) => a + sizeOf(b), 0) : x && typeof x === 'object' ? sizeOf((x as { text?: unknown; content?: unknown }).text ?? (x as { content?: unknown }).content ?? '') : 0;
/** One request of another provider (models/pokee.ts) in the same trace, with the fields it has. */
export function traceRow(fields: Record<string, unknown>, started: number): void {
  const file = traceFile(); if (!file) return;
  appendTrace(file, { t: started, ...fields, beside: [...inFlight.values()] });
}
function traceEnd(id: number, req: Req, r: CallResult, spend: SpendTag | undefined, started: number): void {
  const cls = spend?.cls ?? '?', callId = spend?.callId ?? '', o = currentOrigin();
  const beside = [...inFlight.entries()].filter(([k]) => k !== id).map(([, c]) => c); inFlight.delete(id);
  const file = traceFile();
  if (!file) return;
  const msgs = (Array.isArray(req.messages) ? req.messages : []) as { role: string; content: unknown }[];
  const u = r.ok ? r.usage : r.usage;
  const row = { t: started, call: callId, cls, model: req.model, ok: r.ok, err: r.ok ? null : r.cls,
    system_chars: sizeOf(req.system), system_msg_chars: msgs.filter((m) => m.role === 'system').reduce((a, m) => a + sizeOf(m.content), 0),
    user_chars: msgs.filter((m) => m.role !== 'system').reduce((a, m) => a + sizeOf(m.content), 0), tools: Array.isArray(req.tools) ? req.tools.length : 0,
    in: u?.input_tokens ?? null, cache_write: u ? (u.cache_creation_input_tokens ?? 0) : null, cache_read: u ? (u.cache_read_input_tokens ?? 0) : null, out: u?.output_tokens ?? null, think_chars: u?.thinking_chars ?? null,
    first_ms: r.ok ? Math.round(r.first_token_ms) : r.first_token_ms ?? null, total_ms: Math.round(r.total_ms), beside,
    hint_id: spend?.hint_id ?? o.hint_id ?? null, seg_id: spend?.seg_id ?? o.seg_id ?? null, turn: spend?.turn ?? o.turn ?? null,
    src: spend?.src ?? o.src ?? (spend?.hint_id || o.hint_id || spend?.seg_id || o.seg_id ? null : 'call') };
  appendTrace(file, row);
}
