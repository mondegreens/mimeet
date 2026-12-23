// What the voice worker and its journal thread agree on beyond the messages themselves: the bounds the thread enforces and the
// one canonical JSON form that makes "the same record committed again" a byte comparison.
import type { JournalKind, JournalLane, VoiceTunables } from './interfaces.ts';

export const JOURNAL_LANES: readonly JournalLane[] = ['speak', 'listen', 'shared', 'terminal'];
export const JOURNAL_KINDS: readonly JournalKind[] = ['source_final', 'metadata', 'conflict', 'gap', 'admission', 'target_range', 'output_lease',
  'progress', 'disposition', 'usage', 'cut', 'context'];
/** The terminal reserve holds only the evidence a stopping lane must still write when its own share is full. */
export const TERMINAL_KINDS: readonly JournalKind[] = ['disposition', 'progress', 'gap'];
export const MAX_KEY_LENGTH = 4096;
export const MAX_REPLAY_LIMIT = 64;
export const MAX_CONSUMERS = 32;

export type JournalLimits = {
  lane_bytes: Record<JournalLane, number>; total_bytes: number;
  record_bytes: number; transaction_bytes: number; transaction_records: number;
};
export const journalLimits = (t: VoiceTunables): JournalLimits => ({
  lane_bytes: { ...t.journal.lane_bytes }, total_bytes: t.journal.total_bytes,
  record_bytes: t.journal.record_bytes, transaction_bytes: t.journal.transaction_bytes, transaction_records: t.journal.transaction_records,
});

/** Canonical JSON: object keys sorted at every depth; a value JSON cannot carry exactly (NaN, a function, a class instance) is
 *  refused rather than silently changed, so a re-commit compares equal only when its content is equal. */
export function journalJSON(value: unknown): string {
  const normalize = (x: unknown): unknown => {
    if (x === null || typeof x === 'string' || typeof x === 'boolean') return x;
    if (typeof x === 'number' && Number.isFinite(x)) return x;
    if (Array.isArray(x)) return x.map(normalize);
    if (typeof x === 'object' && Object.getPrototypeOf(x) === Object.prototype) {
      const o = x as Record<string, unknown>;
      return Object.fromEntries(Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => [k, normalize(o[k])]));
    }
    throw new Error('journal_non_json_value');
  };
  return JSON.stringify(normalize(value));
}
