// Local Pokee mock (an OpenAI-style chat API, as api.pokee.ai/v1 serves Isaac, per Pokee's API documentation): SSE chunks with
// heartbeats, finish_reason, a usage chunk and [DONE]. It refuses what Pokee refuses: no Bearer key (401), an unknown model (404),
// no credits (402 insufficient_credits); it honours `stop` (the text ends before the first stop string) and `max_tokens`
// (finish_reason "length", about 4 characters a token). A handler decides each reply. Not a model: it proves engine logic only.
import http from 'node:http';

/** ignoreStop: the model runs past the stop string (a stop string the service does not apply, or a different one): the app's own
 *  reading of the reply must keep the first answer */
export type PokeeReply = { text?: string; status?: number; message?: string; errorAfter200?: boolean; firstTokenDelayMs?: number; ignoreStop?: boolean };
export type PokeeReq = { body: { model?: string; max_tokens?: number; stop?: string[]; stream?: boolean; chat_template_kwargs?: { enable_thinking?: boolean };
  messages?: { role: string; content: string }[] }; headers: http.IncomingHttpHeaders; t: number };

export async function pokeeMock(port: number, handler: (r: PokeeReq) => PokeeReply | Promise<PokeeReply>) {
  const log: PokeeReq[] = [];
  const srv = http.createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    const r: PokeeReq = { body: JSON.parse(raw || '{}'), headers: req.headers, t: Date.now() };
    log.push(r);
    const fail = (status: number, code: string, message: string) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { code, message } })); };
    if (!/^Bearer \S+/.test(String(req.headers.authorization ?? ''))) return fail(401, 'invalid_api_key', 'Missing or invalid API key');
    if (r.body.model !== 'pokee-isaac') return fail(404, 'model_not_found', `unknown model ${String(r.body.model)}`);
    const rep = await handler(r);
    if (rep.status && rep.status !== 200) return fail(rep.status, rep.status === 402 ? 'insufficient_credits' : 'error', rep.message ?? 'mock');
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(': heartbeat\n\n');
    if (rep.firstTokenDelayMs) await new Promise((x) => setTimeout(x, rep.firstTokenDelayMs));
    if (rep.errorAfter200) { res.write(`event: error\ndata: ${JSON.stringify({ error: { message: 'upstream failed' } })}\n\n`); res.end(); return; }
    let text = rep.text ?? '{"answer": "ok"}', finish = 'stop';
    if (!rep.ignoreStop) for (const s of r.body.stop ?? []) { const i = text.indexOf(s); if (i >= 0) text = text.slice(0, i); }
    const maxChars = (r.body.max_tokens ?? 1e9) * 4; if (text.length > maxChars) { text = text.slice(0, maxChars); finish = 'length'; }
    for (let i = 0; i < text.length; i += 40) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text.slice(i, i + 40) }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: finish }] })}\n\n`);
    const prompt = (r.body.messages ?? []).reduce((n, m) => n + m.content.length, 0);
    res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: Math.ceil(prompt / 3), completion_tokens: Math.ceil(text.length / 4) } })}\n\n`);
    res.write('data: [DONE]\n\n'); res.end();
  });
  await new Promise<void>((ok) => srv.listen(port, '127.0.0.1', () => ok()));
  return { log, close: () => new Promise<void>((ok) => srv.close(() => ok())) };
}
