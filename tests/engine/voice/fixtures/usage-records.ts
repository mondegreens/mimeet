export type UsageRecordBody = Record<string, unknown>;

let counter = 0;

export function usageRecord(o: Partial<UsageRecordBody> = {}): UsageRecordBody {
  counter += 1;
  return {
    usage_id: `usage-${counter}`, idempotency_key: `stream-${counter}:0`, call_id: 'call-1', lane: 'speak', provider: 'anthropic', model: 'claude-sonnet-5-5', endpoint: 'messages',
    voice_id: null, kind: 'translation', role: 'primary', quantity: 1000, unit: 'input_tokens', cumulative_watermark: 1000, exact: true, price_version: null, ...o,
  };
}

export const FACT_PRICES = {
  sonnetInputPerMillion: 2,
  sonnetOutputPerMillion: 10,
  sonnetCacheReadPerMillion: 0.1,
  opusInputPerMillion: 4,
  opusOutputPerMillion: 20,
  v4TurboPerThousandCharacters: 0.04,
  scribePerHour: 0.22,
  keytermsPerHour: 0.05,
};

export const SCRIBE_HOUR_SAMPLES_48K = 48000 * 3600;
