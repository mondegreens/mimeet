// The money policy is opt-in and separate from provider and host capacity. Observe meters everything and changes nothing;
// economical needs a positive limit and the changes the person declared. Nothing here pauses speech, switches a voice or a
// provider, or cancels a call: provider limits and Recording Off apply the same way in both modes.
import { EventEmitter } from 'node:events';

export type Spend = { ts: number; usd: number };
/** The scheduling changes an economical policy may declare. */
export const COST_LEVERS = ['deep_runs', 'analyst', 'automatic_answers', 'answer_models', 'workspace'] as const;
export type CostLever = typeof COST_LEVERS[number];
/** The saved `cost.policy`. The limit is dollars per call hour, compared with the projected hourly spend; observe has no limit and
 *  declares no changes. */
export type CostPolicy =
  | { mode: 'observe'; limit_usd_per_call_hour: null; allowed_optional_changes: [] }
  | { mode: 'economical'; limit_usd_per_call_hour: number; allowed_optional_changes: CostLever[] };
/** Per-mode ceilings a caller may pass explicitly; never read from a saved setting. */
type LegacyCeilings = { default: number; task: number };

export const OBSERVE: CostPolicy = Object.freeze({ mode: 'observe', limit_usd_per_call_hour: null, allowed_optional_changes: [] as [] });
const HOUR_MS = 3_600_000;
const MIN_PROJECTION_WINDOW_MS = 600_000;
const STEP_INTERVAL_MS = 120_000;
const SHED_RATIO = 0.9;
const RESTORE_RATIO = 0.75;
const MAX_LEVEL = 3;

/** The saved policy. Absence is observe; anything that is not a complete explicit policy (a bare number, an old ceiling, a
 *  limit without declared changes) is observe with the error reported, never an opt-in. */
export function readCostPolicy(raw: unknown): { policy: CostPolicy; error?: 'invalid_cost_policy' } {
  if (raw === undefined || raw === null) return { policy: OBSERVE };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { policy: OBSERVE, error: 'invalid_cost_policy' };
  const p = raw as Record<string, unknown>;
  const limit = p.limit_usd_per_call_hour, changes = p.allowed_optional_changes;
  const known = Object.keys(p).every((k) => k === 'mode' || k === 'limit_usd_per_call_hour' || k === 'allowed_optional_changes');
  if (p.mode === 'observe' && known && (limit === undefined || limit === null) &&
      (changes === undefined || (Array.isArray(changes) && !changes.length))) return { policy: OBSERVE };
  if (!known || p.mode !== 'economical' || typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0 || !Array.isArray(changes) || !changes.length ||
      !changes.every((x) => (COST_LEVERS as readonly unknown[]).includes(x))) {
    return { policy: OBSERVE, error: 'invalid_cost_policy' };
  }
  return { policy: { mode: 'economical', limit_usd_per_call_hour: limit, allowed_optional_changes: [...new Set(changes as CostLever[])] } };
}

export class CostGovernor extends EventEmitter {
  level = 0;
  private lastStepMs = -Infinity;
  private selected: CostPolicy = OBSERVE;
  readonly startMs: number;
  counters = { shed: 0, restore: 0 };
  constructor(mode: 'default' | 'task', startMs: number, policy: CostPolicy | LegacyCeilings = OBSERVE) {
    super(); this.startMs = startMs;
    this.setPolicy('default' in policy
      ? { mode: 'economical', limit_usd_per_call_hour: policy[mode], allowed_optional_changes: [...COST_LEVERS] } : policy);
  }
  get policy(): CostPolicy {
    return this.selected.mode === 'economical'
      ? { ...this.selected, allowed_optional_changes: [...this.selected.allowed_optional_changes] }
      : { ...this.selected, allowed_optional_changes: [] };
  }
  get ceiling(): number | null { return this.selected.limit_usd_per_call_hour; }
  /** A changed policy restores normal scheduling at once and says so; the new policy steps from level zero. */
  setPolicy(policy: CostPolicy): void {
    const parsed = readCostPolicy(policy);
    if (parsed.error) throw new Error(parsed.error);
    const previous = this.level;
    this.selected = parsed.policy; this.level = 0; this.lastStepMs = -Infinity;
    if (previous) {
      this.counters.restore++;
      this.emit('step', { level: 0, dir: 'restore', reason: 'policy_changed', projected: null, ratio: null });
    }
  }
  projected(spend: Spend[], nowMs: number): number {
    const lastHour = spend.filter((s) => s.ts <= nowMs && nowMs - s.ts <= HOUR_MS && Number.isFinite(s.usd) && s.usd >= 0)
      .reduce((a, s) => a + s.usd, 0);
    const elapsed = Math.max(MIN_PROJECTION_WINDOW_MS, Math.min(HOUR_MS, nowMs - this.startMs));
    return lastHour * (HOUR_MS / elapsed);
  }
  tick(spend: Spend[], nowMs: number): number {
    const p = this.projected(spend, nowMs), ceiling = this.ceiling;
    this.emit('observation', { projected: p, ceiling, level: this.level, mode: this.selected.mode });
    if (ceiling === null) return 0;
    const ratio = p / ceiling;
    if (nowMs - this.lastStepMs >= STEP_INTERVAL_MS) {
      if (ratio >= SHED_RATIO && this.level < MAX_LEVEL) {
        this.level++; this.lastStepMs = nowMs; this.counters.shed++;
        this.emit('step', { level: this.level, dir: 'shed', projected: +p.toFixed(3), ratio: +ratio.toFixed(3) });
      } else if (ratio < RESTORE_RATIO && this.level > 0) {
        this.level--; this.lastStepMs = nowMs; this.counters.restore++;
        this.emit('step', { level: this.level, dir: 'restore', projected: +p.toFixed(3), ratio: +ratio.toFixed(3) });
      }
    }
    return this.level;
  }
  private allows(lever: CostLever): boolean { return this.selected.mode === 'economical' && this.selected.allowed_optional_changes.includes(lever); }
  get workspaceAutomaticAllowed(): boolean { return !this.allows('workspace') || this.level === 0; }
  get deepRunMinGapMs(): number { return this.allows('deep_runs') && this.level >= 1 ? 600_000 : 60_000; }
  get analystIntervalMs(): number { return this.allows('analyst') ? this.level >= 2 ? 90_000 : this.level >= 1 ? 45_000 : 20_000 : 20_000; }
  get t2AutoRoute(): boolean { return !this.allows('automatic_answers') || this.level < 2; }
  get intentModel(): string { return this.allows('answer_models') && this.level >= 3 ? 'claude-haiku-5-5' : 'claude-opus-5-5'; }
  get fullModel(): string { return this.allows('answer_models') && this.level >= 3 ? 'claude-sonnet-5-5' : 'claude-opus-5-5'; }
}
