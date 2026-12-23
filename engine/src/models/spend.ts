// The spend ledger: every response's usage priced from config/prices.json into spend.sqlite.
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import type { Req, Usage } from './anthropic.ts';
import type { UsageRecord } from '../voice/interfaces.ts';

/** Where the shipped price file lives relative to this module: the repository root in a source checkout (engine/src/models),
 *  Resources/config beside Resources/engine in the app bundle. No environment setting moves it. */
export function priceFileCandidates(moduleDir = import.meta.dirname): string[] {
  return [path.resolve(moduleDir, '../../../config/prices.json'), path.resolve(moduleDir, '../config/prices.json')];
}
export function pricesFile(moduleDir = import.meta.dirname): string {
  const candidates = priceFileCandidates(moduleDir);
  const found = candidates.find((f) => fs.existsSync(f));
  if (!found) throw new Error(`prices_file_missing: ${candidates.join(', ')}`);
  return found;
}
/** One versioned rate of the voice path: `usd` per `per` units of `unit`. */
type UsageRate = { provider: string; model: string; kinds: string[]; unit: UsageRecord['unit']; usd: number; per: number; checked: string };
type UsageRates = { version: string; rates: UsageRate[] };
export type UsageOutcome = 'recorded' | 'duplicate' | 'identity_conflict' | 'duplicate_charge';

type Price = { input: number; output: number; cache_read: number; long_input?: number; long_output?: number; long_cache_read?: number; long_threshold?: number;
  /** billed in whole credits of this many dollars, at least one per request (Pokee) */
  credit_usd?: number };
/** One call's spend, as the window shows it (per model, a clear count). `estimated_usd` is the part priced from a
 *  stream cut off before its final count; `lost` are requests sent and lost before any count (their cost cannot be known). */
export type VoiceBreakdownRow = { provider: string; model: string; kind: string; quantity: number; priced_quantity: number; unpriced_quantity: number; exact_quantity: number; estimated_quantity: number; unit: string; usd: number | null; exact: boolean; reason: string };
export type Breakdown = { total_usd: number; ai_usd: number; speech_usd: number; estimated_usd: number; lost: number; web_searches: number;
  models: { model: string; usd: number; requests: number; input: number; output: number; cache_read: number; cache_write: number }[];
  speech: { vendor: string; usd: number; seconds: number }[];
  voice: VoiceBreakdownRow[];
  prices_checked: string; unpriced: number };
/** Voice usage rows of one call: the rows written before usage records were versioned, then the versioned records. */
const VOICE_ROWS = `(SELECT provider, model, kind, unit, quantity, exact, usd, reason FROM voice_units WHERE call_id=?
  UNION ALL SELECT provider, model, kind, unit, quantity, exact, usd, reason FROM voice_usage WHERE call_id=?)`;
/** The quantity in the unit providers price: recognition journaled as billable samples is billed per second of audio sent, so it
 *  is converted at the record's own rate; a sample count without a rate cannot be priced. */
function pricedQuantity(u: UsageRecord): { unit: UsageRecord['unit']; quantity: number } | null {
  if (u.unit !== 'billable_samples') return { unit: u.unit, quantity: u.quantity };
  return u.sample_rate && u.sample_rate > 0 ? { unit: 'audio_seconds', quantity: u.quantity / u.sample_rate } : null;
}

export class SpendLedger {
  private db: Database.Database;
  private prices: Record<string, Price>;
  private requestBudgets = new Map<string, { limit: number; reserved: number; active: number; retained: number }>();
  zeroCacheReadsInARow: Record<string, number> = {};
  alarms: string[] = [];
  constructor(dbFile: string, pricesFile: string) {
    this.prices = JSON.parse(fs.readFileSync(pricesFile, 'utf8'));
    this.db = new Database(dbFile);
    this.db.pragma('journal_mode = WAL'); this.db.pragma('busy_timeout = 2000');
    this.db.exec(`CREATE TABLE IF NOT EXISTS usage(ts INTEGER, call_id TEXT, class TEXT, model_requested TEXT, model_served TEXT, input INTEGER,
      cache_write_5m INTEGER, cache_write_1h INTEGER, cache_read INTEGER, output INTEGER, usd REAL);
      CREATE TABLE IF NOT EXISTS speech(ts INTEGER, call_id TEXT, vendor TEXT, channel TEXT, connected_s REAL, usd REAL);
      CREATE TABLE IF NOT EXISTS lost(ts INTEGER, call_id TEXT, class TEXT, model TEXT, why TEXT);`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS voice_units(ts INTEGER, call_id TEXT, provider TEXT, model TEXT, kind TEXT,
        unit TEXT, quantity REAL, exact INTEGER, usd REAL, reason TEXT);
      CREATE TABLE IF NOT EXISTS voice_usage(usage_id TEXT PRIMARY KEY, idempotency_key TEXT NOT NULL UNIQUE, body TEXT NOT NULL,
        ts INTEGER, call_id TEXT, lane TEXT, provider TEXT, model TEXT, endpoint TEXT, voice_id TEXT, kind TEXT, role TEXT,
        unit TEXT, quantity REAL, exact INTEGER, usd REAL, price_version TEXT, reason TEXT);`);
    // older ledgers gain the columns for web searches and for rows priced from a cut-off stream
    const cols = (this.db.prepare('PRAGMA table_info(usage)').all() as { name: string }[]).map((c) => c.name);
    if (!cols.includes('web_search')) this.db.exec('ALTER TABLE usage ADD COLUMN web_search INTEGER DEFAULT 0');
    if (!cols.includes('exact')) this.db.exec('ALTER TABLE usage ADD COLUMN exact INTEGER DEFAULT 1');
  }
  price(model: string, u: Usage): number {
    const p = this.prices[model]; if (!p) return NaN;
    const w5 = u.cache_creation?.ephemeral_5m_input_tokens ?? u.cache_creation_input_tokens ?? 0, w1 = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
    const prompt = u.input_tokens + w5 + w1 + (u.cache_read_input_tokens ?? 0);
    const long = p.long_threshold && prompt > p.long_threshold;
    const inP = long ? p.long_input! : p.input, outP = long ? p.long_output! : p.output, readP = long ? p.long_cache_read ?? p.cache_read : p.cache_read;
    // web search: a fixed price per search on top of the tokens (its results arrive as input tokens, priced above)
    const web = (u.server_tool_use?.web_search_requests ?? 0) * (Number((this.prices as unknown as Record<string, unknown>).web_search_per_request) || 0);
    const usd = (u.input_tokens * inP + w5 * inP * 1.25 + w1 * inP * 2 + (u.cache_read_input_tokens ?? 0) * readP + u.output_tokens * outP) / 1e6 + web;
    // whole credits, at least one (Pokee: "positive usage charges round up to whole credits, with a minimum charge of one credit")
    return p.credit_usd ? Math.max(1, Math.ceil(usd / p.credit_usd - 1e-9)) * p.credit_usd : usd;
  }
  /** A narrowly scoped pre-transport ceiling. The reservation uses the largest configured model rates and a byte-based
   * upper bound for input tokens, plus max_tokens for output, so parallel requests cannot spend the same remaining budget. */
  setRequestBudget(callId: string, limitUsd: number): void {
    if (!callId || !Number.isFinite(limitUsd) || limitUsd <= 0) throw new Error('bad_request_budget');
    if (this.requestBudgets.has(callId)) throw new Error('request_budget_exists');
    this.requestBudgets.set(callId, { limit: limitUsd, reserved: 0, active: 0, retained: 0 });
  }
  clearRequestBudget(callId: string): void {
    const budget = this.requestBudgets.get(callId);
    if (budget?.active) throw new Error('request_budget_has_active_requests');
    this.requestBudgets.delete(callId);
  }
  /** Conservative pre-transport bound without changing the isolated readiness lane's reserve policy. */
  requestReservationUpperBound(req: Req): number | null {
    const prices = Object.values(this.prices).filter((v): v is Price => !!v && typeof v === 'object' && Number.isFinite((v as Price).input) && Number.isFinite((v as Price).output));
    const requested = typeof req.model === 'string' ? this.prices[req.model] : undefined;
    if (!prices.length || !requested || !Number.isSafeInteger(req.max_tokens) || req.max_tokens < 1) return null;
    if (Array.isArray(req.tools) && req.tools.length > 0) return null;
    let bytes: number;
    try { bytes = Buffer.byteLength(JSON.stringify(req), 'utf8'); } catch { return null; }
    if (!Number.isSafeInteger(bytes) || bytes < 0) return null;
    const inputTokens = bytes * 2 + 8192;
    const outputTokens = req.max_tokens;
    const rateSet = req.fallbacks !== undefined && !/haiku/i.test(req.model) ? prices : [requested];
    const inputRate = Math.max(...rateSet.flatMap((p) => [p.input, p.long_input ?? p.input, p.cache_read, p.long_cache_read ?? p.cache_read]));
    const outputRate = Math.max(...rateSet.flatMap((p) => [p.output, p.long_output ?? p.output]));
    const usd = ((inputTokens * inputRate * 2) + (outputTokens * outputRate)) / 1e6 * 1.05;
    return Number.isFinite(usd) && usd >= 0 ? usd : null;
  }
  reserveRequest(callId: string, req: { model: string; max_tokens: number; [key: string]: unknown }): { ok: true; usd: number; settle: (state: 'exact' | 'estimated' | 'unknown' | 'not_billed', chargeUsd?: number, persisted?: boolean) => void } | { ok: false; usd: number; total: number; limit: number } | null {
    const budget = this.requestBudgets.get(callId); if (!budget) return null;
    const usd = this.requestReservationUpperBound(req as Req) ?? Infinity;
    const total = this.callTotal(callId) + budget.reserved;
    if (!Number.isFinite(usd) || total + usd > budget.limit) return { ok: false, usd, total, limit: budget.limit };
    budget.reserved += usd; budget.active++;
    let settled = false;
    return { ok: true, usd, settle: (state, chargeUsd = 0, persisted = true) => {
      if (settled) return; settled = true;
      const current = this.requestBudgets.get(callId); if (!current) return;
      current.active = Math.max(0, current.active - 1);
      if (state === 'not_billed') { current.reserved = Math.max(0, current.reserved - usd); return; }
      if (state === 'exact' && persisted && Number.isFinite(chargeUsd) && chargeUsd >= 0) {
        current.reserved = Math.max(0, current.reserved - usd); return;
      }
      const knownEstimate = state === 'estimated' && persisted && Number.isFinite(chargeUsd) && chargeUsd >= 0 ? Math.min(usd, chargeUsd) : 0;
      const keep = Math.max(0, usd - knownEstimate);
      current.reserved = Math.max(0, current.reserved - usd) + keep;
      current.retained += keep;
    } };
  }
  requestBudgetStatus(callId: string): { limit: number; reserved: number; active: number; retained: number; spent: number; unknown: number; estimated_usd: number; lost: number; unpriced: number; write_failures: number } | null {
    const b = this.requestBudgets.get(callId); if (!b) return null;
    const s = this.breakdown(callId);
    return { limit: b.limit, reserved: b.reserved, active: b.active, retained: b.retained, spent: s.total_usd, unknown: b.retained,
      estimated_usd: s.estimated_usd, lost: s.lost, unpriced: s.unpriced, write_failures: this.writeFailures };
  }
  close(): void { this.db.close(); }
  /** The voice path's usage, priced once at the price file's current version; replay never charges twice. The same usage id with
   *  another body, or another usage id with an idempotency key already charged, is reported and not charged. A missing rate keeps the
   *  quantity with no price (never zero). Rows already written are never repriced. */
  recordUsage(callId: string, usage: UsageRecord, nowMs = Date.now()): UsageOutcome {
    if (!usage.usage_id || !usage.idempotency_key || usage.call_id !== callId || !Number.isFinite(usage.quantity) || usage.quantity < 0) throw new Error('invalid_usage_record');
    const body = JSON.stringify(usage);
    return this.db.transaction((): UsageOutcome => {
      const same = this.db.prepare('SELECT body FROM voice_usage WHERE usage_id=?').get(usage.usage_id) as { body: string } | undefined;
      if (same) return same.body === body ? 'duplicate' : 'identity_conflict';
      if (this.db.prepare('SELECT 1 FROM voice_usage WHERE idempotency_key=?').get(usage.idempotency_key)) return 'duplicate_charge';
      const priced = pricedQuantity(usage);
      const rate = priced ? this.usageRate(usage, priced.unit) : null;
      const usd = rate && priced ? priced.quantity * rate.usd / rate.per : null;
      this.db.prepare('INSERT INTO voice_usage VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(usage.usage_id, usage.idempotency_key, body, nowMs, callId,
        usage.lane, usage.provider, usage.model, usage.endpoint, usage.voice_id, usage.kind, usage.role, usage.unit, usage.quantity, usage.exact ? 1 : 0,
        usd, rate ? this.usageRates()!.version : null, rate ? '' : 'price_unknown');
      return 'recorded';
    })();
  }
  private usageRates(): UsageRates | null {
    const table = (this.prices as unknown as Record<string, unknown>).voice_usage as UsageRates | undefined;
    return table && typeof table.version === 'string' && Array.isArray(table.rates) ? table : null;
  }
  private usageRate(u: UsageRecord, unit: UsageRecord['unit']): UsageRate | null {
    const rate = this.usageRates()?.rates.find((r) => r.provider === u.provider && r.model === u.model && r.unit === unit && r.kinds.includes(u.kind));
    return rate && Number.isFinite(rate.usd) && rate.usd >= 0 && Number.isFinite(rate.per) && rate.per > 0 ? rate : null;
  }
  /** Rows that could not be written (a full disk): a write failure never throws into a model call (on a full disk a throw here
   *  ended the answer's own bookkeeping and, ten times a minute, the engine); the count is for the status line and the window. */
  writeFailures = 0; lastWriteError = '';
  private safe(f: () => void): void { try { f(); } catch (e) { this.writeFailures++; this.lastWriteError = String((e as Error)?.message ?? e).slice(0, 160); } }
  record(callId: string, cls: string, requested: string, served: string, u: Usage, exact = true): number {
    const usd = this.price(served, u);
    this.safe(() => this.insertUsage(callId, cls, requested, served, u, usd, exact));
    // two zero cache reads in a row on a cached class raise an alarm
    if (cls === 't1' || cls === 'spine' || cls === 'analyst') {
      this.zeroCacheReadsInARow[cls] = (u.cache_read_input_tokens ?? 0) === 0 ? (this.zeroCacheReadsInARow[cls] ?? 0) + 1 : 0;
      if (this.zeroCacheReadsInARow[cls] === 2) this.alarms.push(`cache_cold:${cls}`);
    }
    return usd;
  }
  private insertUsage(callId: string, cls: string, requested: string, served: string, u: Usage, usd: number, exact: boolean): void {
    this.db.prepare('INSERT INTO usage (ts, call_id, class, model_requested, model_served, input, cache_write_5m, cache_write_1h, cache_read, output, usd, web_search, exact) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(Date.now(), callId, cls, requested, served, u.input_tokens,
      u.cache_creation?.ephemeral_5m_input_tokens ?? u.cache_creation_input_tokens ?? 0, u.cache_creation?.ephemeral_1h_input_tokens ?? 0,
      u.cache_read_input_tokens ?? 0, u.output_tokens, Number.isFinite(usd) ? usd : null, u.server_tool_use?.web_search_requests ?? 0, exact ? 1 : 0);
  }
  /** A request sent and lost before the API gave any count (a timeout or a dropped connection): counted, never priced. */
  recordLost(callId: string, cls: string, model: string, why: string): void {
    this.safe(() => { this.db.prepare('INSERT INTO lost VALUES (?,?,?,?,?)').run(Date.now(), callId, cls, model, why); });
  }
  /** One call's spend by model and by speech service (the window's cost line, after.json). */
  breakdown(callId: string): Breakdown {
    const models = this.db.prepare(`SELECT model_served model, COALESCE(SUM(usd),0) usd, COUNT(*) requests, SUM(input) input, SUM(output) output,
      SUM(cache_read) cache_read, SUM(cache_write_5m + cache_write_1h) cache_write FROM usage WHERE call_id = ? GROUP BY model_served ORDER BY usd DESC`).all(callId) as Breakdown['models'];
    const speech = this.db.prepare('SELECT vendor, COALESCE(SUM(usd),0) usd, COALESCE(SUM(connected_s),0) seconds FROM speech WHERE call_id = ? GROUP BY vendor ORDER BY usd DESC').all(callId) as Breakdown['speech'];
    const est = this.db.prepare('SELECT COALESCE(SUM(usd),0) s FROM usage WHERE call_id = ? AND exact = 0').get(callId) as { s: number };
    const web = this.db.prepare('SELECT COALESCE(SUM(web_search),0) w FROM usage WHERE call_id = ?').get(callId) as { w: number };
    const lost = this.db.prepare('SELECT COUNT(*) n FROM lost WHERE call_id = ?').get(callId) as { n: number };
    const unpriced = this.db.prepare('SELECT (SELECT COUNT(*) FROM usage WHERE call_id = ? AND usd IS NULL) + (SELECT COUNT(*) FROM speech WHERE call_id = ? AND usd IS NULL) n').get(callId, callId) as { n: number };
    const voiceAgg = this.db.prepare(`SELECT COALESCE(SUM(usd),0) usd, SUM(CASE WHEN usd IS NULL THEN 1 ELSE 0 END) unpriced, COALESCE(SUM(CASE WHEN exact=0 THEN usd ELSE 0 END),0) estimated FROM ${VOICE_ROWS}`).get(callId, callId) as { usd: number; unpriced: number | null; estimated: number };
    const voiceRows = this.db.prepare(`SELECT provider, model, kind, unit,
      SUM(quantity) quantity, SUM(CASE WHEN usd IS NOT NULL THEN quantity ELSE 0 END) priced_quantity,
      SUM(CASE WHEN usd IS NULL THEN quantity ELSE 0 END) unpriced_quantity,
      SUM(CASE WHEN exact=1 THEN quantity ELSE 0 END) exact_quantity, SUM(CASE WHEN exact=0 THEN quantity ELSE 0 END) estimated_quantity,
      SUM(usd) usd, MIN(exact) exact, GROUP_CONCAT(DISTINCT reason) reason
      FROM ${VOICE_ROWS} GROUP BY provider, model, kind, unit ORDER BY kind`).all(callId, callId) as { provider: string; model: string; kind: string; quantity: number; priced_quantity: number; unpriced_quantity: number; exact_quantity: number; estimated_quantity: number; unit: string; usd: number | null; exact: number; reason: string }[];
    const voice: VoiceBreakdownRow[] = voiceRows.map(r => ({ provider: r.provider, model: r.model, kind: r.kind, quantity: r.quantity, unit: r.unit, usd: r.usd, exact: r.exact === 1, reason: r.reason ?? '',
      priced_quantity: r.priced_quantity, unpriced_quantity: r.unpriced_quantity, exact_quantity: r.exact_quantity, estimated_quantity: r.estimated_quantity }));
    const ai = models.reduce((a, m) => a + m.usd, 0), sp = speech.reduce((a, x) => a + x.usd, 0) + voiceAgg.usd;
    return { total_usd: ai + sp, ai_usd: ai, speech_usd: sp, estimated_usd: est.s + voiceAgg.estimated, lost: lost.n, web_searches: web.w, models, speech, voice, prices_checked: String((this.prices as unknown as Record<string, unknown>)._checked ?? ''), unpriced: unpriced.n + (voiceAgg.unpriced ?? 0) };
  }
  monthToDate(nowMs = Date.now()): number {
    const d = new Date(nowMs); const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
    const a = this.db.prepare('SELECT COALESCE(SUM(usd),0) s FROM usage WHERE ts >= ?').get(start) as { s: number };
    const b = this.db.prepare('SELECT COALESCE(SUM(usd),0) s FROM speech WHERE ts >= ?').get(start) as { s: number };
    const voice = this.db.prepare('SELECT (SELECT COALESCE(SUM(usd),0) FROM voice_units WHERE ts >= ?) + (SELECT COALESCE(SUM(usd),0) FROM voice_usage WHERE ts >= ?) s').get(start, start) as { s: number };
    return a.s + b.s + voice.s;
  }
  /** Speech services bill by streamed time; each channel's connected seconds per vendor land here. */
  recordSpeech(callId: string, vendor: string, channel: string, connectedS: number, nowMs = Date.now(), options: { keyterms?: boolean } = {}): number {
    const perHour = (this.prices.speech_per_hour as Record<string, number> | undefined)?.[vendor] ?? NaN;
    const keyterms = options.keyterms ? (this.prices.speech_keyterms_per_hour as Record<string, number> | undefined)?.[vendor] ?? 0 : 0;
    const usd = connectedS / 3600 * (perHour + keyterms);
    this.safe(() => { this.db.prepare('INSERT INTO speech VALUES (?,?,?,?,?,?)').run(nowMs, callId, vendor, channel, connectedS, Number.isFinite(usd) ? usd : null); });
    return usd;
  }
  /** A line spoken by a voice service, priced per 1000 characters; kept with speech. */
  recordTts(callId: string, vendor: string, chars: number, nowMs = Date.now()): number {
    const per1k = (this.prices.tts_per_1k_chars as Record<string, number> | undefined)?.[vendor] ?? NaN;
    const usd = chars / 1000 * per1k;
    this.safe(() => { this.db.prepare('INSERT INTO speech VALUES (?,?,?,?,?,?)').run(nowMs, callId, `${vendor}_voice`, 'voice', 0, Number.isFinite(usd) ? usd : null); });
    return usd;
  }
  /** Spend rows of one call (for the cost governor's last-hour projection): model calls and speech. */
  recent(callId: string, sinceMs: number): { ts: number; usd: number }[] {
    return this.db.prepare('SELECT ts, usd FROM usage WHERE call_id = ? AND ts >= ? UNION ALL SELECT ts, usd FROM speech WHERE call_id = ? AND ts >= ? UNION ALL SELECT ts, usd FROM voice_units WHERE call_id = ? AND ts >= ? UNION ALL SELECT ts, usd FROM voice_usage WHERE call_id = ? AND ts >= ?').all(callId, sinceMs, callId, sinceMs, callId, sinceMs, callId, sinceMs) as { ts: number; usd: number }[];
  }
  callTotal(callId: string): number {
    return (this.db.prepare('SELECT (SELECT COALESCE(SUM(usd),0) FROM usage WHERE call_id = ?) + (SELECT COALESCE(SUM(usd),0) FROM speech WHERE call_id = ?) + (SELECT COALESCE(SUM(usd),0) FROM voice_units WHERE call_id = ?) + (SELECT COALESCE(SUM(usd),0) FROM voice_usage WHERE call_id = ?) s').get(callId, callId, callId, callId) as { s: number }).s;
  }
}
