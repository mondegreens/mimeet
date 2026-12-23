// Pokee Isaac: the reader for large reads, and for Ask in a call when its key is the only one. An OpenAI-style chat
// API (api.pokee.ai/v1/chat/completions), read as a stream. Settings from measurements:
// thinking off (`chat_template_kwargs.enable_thinking=false`; on, the first character waits 16-55 s);
// a synchronous stream (background mode adds 0.5 s); timeouts connect 5 s, idle 15 s (heartbeats come every 5 s), stall 5 s
// between content tokens (the largest gap seen was 1.08 s); and a stop sequence, because after a right answer Isaac can go on to
// questions of its own. Billing is in whole credits of $0.01, at least one per
// request (`config/prices.json`, priced by the spend ledger). `askIsaac` asks once more when Pokee could not be reached or was busy.
import type { SpendLedger } from './spend.ts';
import type { CallResult, ErrorClass, Usage } from './anthropic.ts';
import { traceRow } from './anthropic.ts';

export const ISAAC_MODEL = 'pokee-isaac';
const BASE_URL = process.env.MC_POKEE_URL ?? 'https://api.pokee.ai/v1';
/** Where an answer ends: Isaac's habit of continuing with a question of its own (measured) and a second JSON object. */
export const ISAAC_STOP = ['\nQ2:', '\n{"answer"'];
const CONNECT_MS = 5_000, IDLE_MS = 15_000, STALL_MS = 5_000;

export type IsaacReq = { system: string; user: string[]; max_tokens: number; stop?: string[] };
export type IsaacOpt = { totalMs: number; signal?: AbortSignal; spend?: { ledger?: SpendLedger | null; callId: string; cls: string; hint_id?: string } };

function classifyHttp(status: number): ErrorClass {
  if (status === 429) return 'rate_limited';
  if (status === 402) return 'balance';
  if (status === 401 || status === 403 || status === 400 || status === 404 || status === 409 || status === 422) return 'config_error';
  if (status >= 500) return 'server_5xx';
  return 'network';
}

/** One request to Isaac. Never throws: every failure is a CallResult with its class. */
export async function callIsaac(key: string, req: IsaacReq, opt: IsaacOpt): Promise<CallResult> {
  const t0 = performance.now(), wall0 = Date.now();
  const body = {
    model: ISAAC_MODEL, max_tokens: req.max_tokens, stream: true, stream_options: { include_usage: true },
    chat_template_kwargs: { enable_thinking: false }, stop: req.stop ?? ISAAC_STOP,
    messages: [{ role: 'system', content: req.system }, ...req.user.map((content) => ({ role: 'user', content }))],
  };
  const done = (r: CallResult): CallResult => {
    const u = r.usage;
    if (u && opt.spend?.ledger) opt.spend.ledger.record(opt.spend.callId, opt.spend.cls, ISAAC_MODEL, ISAAC_MODEL, u, r.ok);
    traceRow({ cls: opt.spend?.cls ?? '?', call: opt.spend?.callId ?? '', model: ISAAC_MODEL, transport: 'pokee', ok: r.ok, err: r.ok ? null : r.cls,
      system_chars: req.system.length, user_chars: req.user.reduce((n, x) => n + x.length, 0), in: u?.input_tokens ?? null, out: u?.output_tokens ?? null,
      first_ms: r.first_token_ms ?? null, total_ms: Math.round(r.total_ms), hint_id: opt.spend?.hint_id ?? null }, wall0);
    return r;
  };
  if (!key) return done({ ok: false, cls: 'config_error', status: 0, message: 'no Pokee key', total_ms: 0 });
  const ac = new AbortController();
  const onAbort = () => ac.abort(opt.signal?.reason ?? 'aborted');
  opt.signal?.addEventListener('abort', onAbort, { once: true });
  let why: ErrorClass = 'network';
  let timer: NodeJS.Timeout | undefined;
  const arm = (ms: number, cls: ErrorClass) => { if (timer) clearTimeout(timer); timer = setTimeout(() => { why = cls; ac.abort(cls); }, ms); };
  const total = setTimeout(() => { why = 'timeout'; ac.abort('total'); }, opt.totalMs);
  let text = '', first: number | undefined, usage: Usage | undefined, finish = '';
  try {
    if (opt.signal?.aborted) { why = 'aborted'; throw new Error('aborted'); }
    arm(CONNECT_MS, 'network');
    const res = await fetch(`${BASE_URL}/chat/completions`, { method: 'POST', signal: ac.signal,
      headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json', Accept: 'text/event-stream' }, body: JSON.stringify(body) });
    if (!res.ok || !res.body) {
      const msg = (await res.text().catch(() => '')).slice(0, 300);
      return done({ ok: false, cls: classifyHttp(res.status), status: res.status, message: msg, total_ms: performance.now() - t0 });
    }
    arm(IDLE_MS, 'timeout');
    const dec = new TextDecoder(); let buf = '';
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buf += dec.decode(chunk, { stream: true });
      arm(first === undefined ? IDLE_MS : STALL_MS, 'timeout');
      let i: number;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const ev = buf.slice(0, i); buf = buf.slice(i + 2);
        const lines = ev.split('\n'), name = lines.find((l) => l.startsWith('event:'))?.slice(6).trim();
        const data = lines.filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
        if (!data) continue;   // a heartbeat comment
        if (data === '[DONE]') continue;
        let j: { error?: { message?: string }; usage?: { prompt_tokens?: number; completion_tokens?: number }; choices?: { delta?: { content?: string | null }; finish_reason?: string | null }[] };
        try { j = JSON.parse(data); } catch { continue; }
        if (name === 'error' || j.error) return done({ ok: false, cls: 'server_5xx', status: 200, message: j.error?.message ?? 'error event', total_ms: performance.now() - t0, text, ...(usage ? { usage } : {}) });
        if (j.usage) usage = { input_tokens: j.usage.prompt_tokens ?? 0, output_tokens: j.usage.completion_tokens ?? 0 };
        for (const c of j.choices ?? []) {
          const d = c.delta?.content;
          if (typeof d === 'string' && d) { if (first === undefined) first = performance.now() - t0; text += d; }
          if (c.finish_reason) finish = c.finish_reason;
        }
      }
    }
  } catch (e) {
    return done({ ok: false, cls: opt.signal?.aborted ? 'aborted' : why, status: 0, message: String(ac.signal.reason ?? e), total_ms: performance.now() - t0, ...(first !== undefined ? { first_token_ms: first } : {}), ...(text ? { text } : {}), ...(usage ? { usage } : {}) });
  } finally { if (timer) clearTimeout(timer); clearTimeout(total); opt.signal?.removeEventListener('abort', onAbort); }
  const t = performance.now() - t0;
  if (finish === 'length') return done({ ok: false, cls: 'truncated', status: 200, message: 'length', total_ms: t, text, model: ISAAC_MODEL, ...(first !== undefined ? { first_token_ms: first } : {}), ...(usage ? { usage } : {}) });
  if (!usage || !finish) return done({ ok: false, cls: 'parse_failed', status: 200, message: !usage ? 'no usage' : 'no finish', total_ms: t, text, ...(usage ? { usage } : {}) });
  return done({ ok: true, text, usage, model: ISAAC_MODEL, stop_reason: finish, first_token_ms: first ?? t, total_ms: t });
}

/** The failures a second request a moment later usually gets past: Pokee was not reached, or was busy. */
const PASSING: readonly ErrorClass[] = ['network', 'server_5xx', 'rate_limited'];
const RETRY_AFTER_MS = 500;
/** One request to Isaac, sent once more when the first one failed in passing before it wrote anything. */
export async function askIsaac(key: string, req: IsaacReq, opt: IsaacOpt): Promise<CallResult> {
  const r = await callIsaac(key, req, opt);
  if (r.ok || r.text || !PASSING.includes(r.cls)) return r;
  await new Promise((resolve) => setTimeout(resolve, RETRY_AFTER_MS));
  return opt.signal?.aborted ? r : callIsaac(key, req, opt);
}
