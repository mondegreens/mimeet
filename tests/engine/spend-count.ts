// The spend count (the spend on each model, as an exact count): call() itself writes every billed
// response to the ledger, answered or not; a stream cut off before its final count is an estimate; a request lost before any
// count is counted, never priced; an HTTP error is not billed; web search, Haiku's long-prompt tier and an unknown model are
// priced or flagged right. On the model mock, no paid call. Usage: node --experimental-strip-types e4-spend-count.ts <out.json>
import '../persona.mts';   // the test owner (tests/persona.mts)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.MC_ANTHROPIC_URL = 'http://127.0.0.1:18996';
const { anthropicMock } = await import('./anthropic-mock.ts');
const { call } = await import('../../engine/src/models/anthropic.ts');
const { SpendLedger } = await import('../../engine/src/models/spend.ts');
const out = process.argv[2] ?? 'spend-count.json';
const R: Record<string, unknown> = {}; const rule = (n: string, pass: boolean, d: object) => { R[n] = { pass, ...d }; console.log(n, pass ? 'PASS' : 'FAIL', JSON.stringify(d).slice(0, 400)); };
await anthropicMock(18996, async (r) => {
  const c = String(r.body.system ?? '');
  if (c === 'stall') { await new Promise((x) => setTimeout(x, 2500)); return { text: 'late' }; }
  if (c === 'overloaded') return { status: 529, error: { type: 'overloaded_error', message: 'busy' } };
  if (c === 'cut') return { text: 'a long answer that never ends', firstTokenDelayMs: 2500, keepTiming: true };
  if (c === 'truncated') return { text: 'half', stop: 'max_tokens' };
  if (c === 'refusal') return { text: '', stop: 'refusal' };
  return { text: 'fine' };
});
const W = path.join(os.tmpdir(), 'mc-e4spendcount'); fs.rmSync(W, { recursive: true, force: true }); fs.mkdirSync(W, { recursive: true });
const PRICES = path.resolve(import.meta.dirname, '../../config/prices.json'), P = JSON.parse(fs.readFileSync(PRICES, 'utf8'));
const L = new SpendLedger(path.join(W, 'spend.sqlite'), PRICES);
const H = 'claude-haiku-5-5', S = 'claude-sonnet-5-5';
const ask = (system: string, model = H, stream = false, totalMs = 1000) => call('k', { model, max_tokens: 100, stream, system, messages: [{ role: 'user', content: 'x' }] }, { totalMs, spend: { ledger: L, callId: 'c1', cls: system } });
const rs = { ok: await ask('ok'), ok_stream: await ask('ok', S, true), truncated: await ask('truncated'), refusal: await ask('refusal'), cut: await ask('cut', S, true), stall: await ask('stall'), overloaded: await ask('overloaded') };
// the mock's usage: input 1000, cache read 800, output 50; a stream's message_start carries output 1, as the API's does
const hk = (1000 * P[H].input + 800 * P[H].cache_read + 50 * P[H].output) / 1e6, sn = (1000 * P[S].input + 800 * P[S].cache_read + 50 * P[S].output) / 1e6, snCut = (1000 * P[S].input + 800 * P[S].cache_read + 1 * P[S].output) / 1e6;
const b = L.breakdown('c1'); const near = (a: number, x: number) => Math.abs(a - x) < 1e-12;
const mH = b.models.find((m) => m.model === H), mS = b.models.find((m) => m.model === S);
rule('SC1_answered_truncated_refused_all_billed', !rs.truncated.ok && !rs.refusal.ok && mH?.requests === 3 && near(mH.usd, 3 * hk), { haiku: mH, expected_usd: 3 * hk, classes: [rs.truncated.ok ? 'ok' : (rs.truncated as { cls: string }).cls, rs.refusal.ok ? 'ok' : (rs.refusal as { cls: string }).cls] });
rule('SC2_stream_cut_off_is_an_estimate', !rs.cut.ok && mS?.requests === 2 && near(mS.usd, sn + snCut) && near(b.estimated_usd, snCut), { sonnet: mS, estimated: b.estimated_usd, expected: { total: sn + snCut, estimate: snCut } });
rule('SC3_lost_before_any_count_is_counted_not_priced', !rs.stall.ok && b.lost === 1, { lost: b.lost, stall: (rs.stall as { cls?: string }).cls });
rule('SC4_http_error_not_billed', !rs.overloaded.ok && b.models.reduce((a, m) => a + m.requests, 0) === 5, { requests: b.models.reduce((a, m) => a + m.requests, 0) });
// web search: $0.01 a search on top of the tokens; Haiku over 100K prompt tokens (cache reads count): the long rates
const web = L.price(S, { input_tokens: 1000, output_tokens: 0, server_tool_use: { web_search_requests: 2 } }) - L.price(S, { input_tokens: 1000, output_tokens: 0 });
const long = L.price(H, { input_tokens: 10_000, output_tokens: 100, cache_read_input_tokens: 150_000 });
rule('SC5_web_search_and_haiku_long_tier', near(web, 0.02) && near(long, (10_000 * 0.5 + 150_000 * 0.05 + 100 * 2.5) / 1e6), { web, long });
L.record('c1', 'x', 'claude-unknown-9', 'claude-unknown-9', { input_tokens: 10, output_tokens: 1 }); const b2 = L.breakdown('c1');
rule('SC6_unknown_model_flagged_not_hidden', b2.unpriced === 1 && near(b2.ai_usd, b.ai_usd), { unpriced: b2.unpriced });
L.recordSpeech('c1', 'deepgram', 'mic', 600); const b3 = L.breakdown('c1');
rule('SC7_speech_and_total', near(b3.speech_usd, 600 / 3600 * P.speech_per_hour.deepgram) && near(b3.total_usd, b3.ai_usd + b3.speech_usd) && b3.prices_checked === P._checked, { speech: b3.speech, total: b3.total_usd, checked: b3.prices_checked });
const all = Object.values(R).every((r) => (r as { pass: boolean }).pass);
fs.writeFileSync(out, JSON.stringify({ rules: R, all_pass: all }, null, 1)); console.log('ALL', all); process.exit(0);
