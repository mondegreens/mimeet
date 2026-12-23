import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import * as spend from '../../../engine/src/models/spend.ts';
import { construct } from './fixtures/bind.ts';
import { FACT_PRICES, SCRIBE_HOUR_SAMPLES_48K, usageRecord } from './fixtures/usage-records.ts';
import { makeTempDir, removeDir } from './fixtures/wait.ts';

type Ledger = {
  recordUsage(callId: string, usage: Record<string, unknown>, nowMs: number): string;
  recordSpeech(callId: string, provider: string, side: string, seconds: number, nowMs: number): unknown;
  recent(callId: string, sinceMs: number): { ts: number; usd: number | null }[];
  close(): void;
};

const REPO = path.resolve(import.meta.dirname, '../../..');
const PRICES = path.join(REPO, 'config/prices.json');
const requireFromHere = createRequire(import.meta.url);
const Database = requireFromHere('../../../engine/node_modules/better-sqlite3') as new (file: string, options?: Record<string, unknown>) => { prepare(sql: string): { all(): Record<string, unknown>[] }; close(): void };
const dirs: string[] = [];
const ledgers: Ledger[] = [];
const NOW = 1_800_000_000_000;

function workDir(): string {
  const dir = makeTempDir('voiceledger');
  dirs.push(dir);
  return dir;
}

function openLedger(dir: string, prices = PRICES): Ledger {
  const ledger = construct<Ledger>(spend, 'SpendLedger', path.join(dir, 'spend.sqlite'), prices);
  ledgers.push(ledger);
  return ledger;
}

function total(ledger: Ledger, callId = 'call-1'): number {
  return ledger.recent(callId, 0).reduce((sum, row) => sum + (row.usd ?? 0), 0);
}

function usageRows(dir: string): Record<string, unknown>[] {
  const db = new Database(path.join(dir, 'spend.sqlite'), { readonly: true });
  try { return db.prepare('SELECT * FROM voice_usage').all(); } finally { db.close(); }
}

function pricesWith(dir: string, change: (file: Record<string, any>) => void): string {
  const copy = JSON.parse(fs.readFileSync(PRICES, 'utf8')) as Record<string, any>;
  change(copy);
  const target = path.join(dir, 'prices.json');
  fs.writeFileSync(target, JSON.stringify(copy));
  return target;
}

afterEach(() => {
  while (ledgers.length > 0) { try { ledgers.pop()!.close(); } catch { /* already closed by the test */ } }
  while (dirs.length > 0) removeDir(dirs.pop()!);
});

describe('every voice quantity is priced from the price file in its own unit', () => {
  const cases: [string, Record<string, unknown>, number][] = [
    ['one million Sonnet input tokens', { quantity: 1_000_000, unit: 'input_tokens' }, FACT_PRICES.sonnetInputPerMillion],
    ['one million Sonnet output tokens', { quantity: 1_000_000, unit: 'output_tokens' }, FACT_PRICES.sonnetOutputPerMillion],
    ['one million Sonnet cache read tokens', { quantity: 1_000_000, unit: 'cache_read_tokens' }, FACT_PRICES.sonnetCacheReadPerMillion],
    ['one million Opus input tokens', { model: 'claude-opus-5-5', quantity: 1_000_000, unit: 'input_tokens' }, FACT_PRICES.opusInputPerMillion],
    ['one million Opus output tokens', { model: 'claude-opus-5-5', quantity: 1_000_000, unit: 'output_tokens' }, FACT_PRICES.opusOutputPerMillion],
    ['ten thousand characters of v4 Turbo speech', { provider: 'elevenlabs', model: 'eleven_v4_turbo', endpoint: 'dialogue_ws', voice_id: 'voice-a', kind: 'synthesis', unit: 'characters', quantity: 10_000 }, FACT_PRICES.v4TurboPerThousandCharacters * 10],
    ['one hour of Scribe billable samples', { provider: 'elevenlabs', model: 'scribe_v3_live', endpoint: 'realtime', kind: 'recognition', unit: 'billable_samples', sample_rate: 48000, quantity: SCRIBE_HOUR_SAMPLES_48K, lane: 'listen' }, FACT_PRICES.scribePerHour],
    ['one hour of the keyterm add-on', { provider: 'elevenlabs', model: 'scribe_v3_live', endpoint: 'realtime', kind: 'keyterms', unit: 'audio_seconds', quantity: 3600, lane: 'listen' }, FACT_PRICES.keytermsPerHour],
  ];
  for (const [label, body, expected] of cases) {
    it(`charges ${label} exactly`, () => {
      const dir = workDir();
      const ledger = openLedger(dir);
      assert.equal(ledger.recordUsage('call-1', usageRecord(body), NOW), 'recorded');
      assert.ok(Math.abs(total(ledger) - expected) < 1e-9, `charged ${total(ledger)} instead of ${expected}`);
      const row = usageRows(dir)[0];
      assert.ok(row.price_version !== null && row.price_version !== undefined, 'the row carries the price version');
    });
  }

  it('changes every total by the independently computed amount for a voice-only fixture', () => {
    const dir = workDir();
    const ledger = openLedger(dir);
    const fixture = [
      usageRecord({ quantity: 120_000, unit: 'input_tokens' }), usageRecord({ quantity: 30_000, unit: 'output_tokens' }),
      usageRecord({ provider: 'elevenlabs', model: 'eleven_v4_turbo', kind: 'synthesis', unit: 'characters', quantity: 2500, voice_id: 'voice-a', endpoint: 'dialogue_ws' }),
      usageRecord({ provider: 'elevenlabs', model: 'scribe_v3_live', kind: 'recognition', unit: 'billable_samples', sample_rate: 48000, quantity: SCRIBE_HOUR_SAMPLES_48K / 2, endpoint: 'realtime' }),
    ];
    const expected = 120_000 * 2 / 1e6 + 30_000 * 10 / 1e6 + 2.5 * 0.04 + 0.11;
    assert.equal(total(ledger), 0);
    for (const record of fixture) assert.equal(ledger.recordUsage('call-1', record, NOW), 'recorded');
    assert.ok(Math.abs(total(ledger) - expected) < 1e-9, `total ${total(ledger)} expected ${expected}`);
  });
});

describe('a replay never charges twice and a conflict is surfaced', () => {
  it('answers a repeated record as a duplicate and leaves the total alone', () => {
    const ledger = openLedger(workDir());
    const record = usageRecord({ quantity: 1_000_000 });
    assert.equal(ledger.recordUsage('call-1', record, NOW), 'recorded');
    const once = total(ledger);
    assert.equal(ledger.recordUsage('call-1', { ...record }, NOW + 1000), 'duplicate');
    assert.equal(total(ledger), once);
  });

  it('refuses the same identity with another body and charges nothing for it', () => {
    const ledger = openLedger(workDir());
    const record = usageRecord({ quantity: 1_000_000 });
    ledger.recordUsage('call-1', record, NOW);
    const once = total(ledger);
    assert.equal(ledger.recordUsage('call-1', { ...record, quantity: 2_000_000 }, NOW), 'identity_conflict');
    assert.equal(total(ledger), once);
  });

  it('refuses a second charge for an idempotency key that was already charged under another id', () => {
    const ledger = openLedger(workDir());
    const record = usageRecord({ quantity: 1_000_000, idempotency_key: 'anthropic:request-9:input_tokens' });
    ledger.recordUsage('call-1', record, NOW);
    const once = total(ledger);
    assert.equal(ledger.recordUsage('call-1', { ...record, usage_id: 'usage-other' }, NOW), 'duplicate_charge');
    assert.equal(total(ledger), once);
  });

  it('still recognizes a replay after the ledger was reopened', () => {
    const dir = workDir();
    const first = openLedger(dir);
    const record = usageRecord({ quantity: 1_000_000 });
    first.recordUsage('call-1', record, NOW);
    first.close();
    const second = openLedger(dir);
    assert.equal(second.recordUsage('call-1', record, NOW + 5000), 'duplicate');
    assert.ok(Math.abs(total(second) - FACT_PRICES.sonnetInputPerMillion) < 1e-9);
  });
});

describe('an unknown price stays unknown and never becomes zero', () => {
  it('stores no amount and no price version, and names the reason', () => {
    const dir = workDir();
    const ledger = openLedger(dir);
    assert.equal(ledger.recordUsage('call-1', usageRecord({ model: 'claude-future-9', quantity: 1_000_000 }), NOW), 'recorded');
    const row = usageRows(dir)[0];
    assert.equal(row.usd, null);
    assert.equal(row.price_version, null);
    assert.match(JSON.stringify(row), /price_unknown/);
    assert.equal(total(ledger), 0, 'an unknown amount adds nothing to the known total');
  });

  it('keeps exact and estimated quantities distinguishable', () => {
    const dir = workDir();
    const ledger = openLedger(dir);
    ledger.recordUsage('call-1', usageRecord({ quantity: 1000, exact: true }), NOW);
    ledger.recordUsage('call-1', usageRecord({ quantity: 1000, exact: false }), NOW);
    const rows = usageRows(dir);
    const flags = new Set(rows.map((row) => Number(row.exact)));
    assert.deepEqual([...flags].sort(), [0, 1]);
  });
});

describe('history is never repriced when the price file changes', () => {
  it('keeps old rows at their version and prices new rows at the new version', () => {
    const dir = workDir();
    const oldPrices = pricesWith(dir, (file) => { file.voice_usage.version = 'v-old'; });
    const first = openLedger(dir, oldPrices);
    first.recordUsage('call-1', usageRecord({ quantity: 1_000_000 }), NOW);
    first.close();
    const newPrices = pricesWith(dir, (file) => {
      file.voice_usage.version = 'v-new';
      for (const rate of file.voice_usage.rates) if (rate.provider === 'anthropic' && rate.model === 'claude-sonnet-5-5' && rate.unit === 'input_tokens') rate.usd *= 10;
    });
    const second = openLedger(dir, newPrices);
    second.recordUsage('call-1', usageRecord({ quantity: 1_000_000 }), NOW + 1000);
    const rows = usageRows(dir);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].price_version, 'v-old');
    assert.ok(Math.abs(Number(rows[0].usd) - FACT_PRICES.sonnetInputPerMillion) < 1e-9, 'the first row keeps its amount');
    assert.equal(rows[1].price_version, 'v-new');
    assert.ok(Math.abs(Number(rows[1].usd) - FACT_PRICES.sonnetInputPerMillion * 10) < 1e-9);
  });

  it('sums older speech rows beside the new voice rows without changing them', () => {
    const dir = workDir();
    const ledger = openLedger(dir);
    ledger.recordSpeech('call-1', 'elevenlabs', 'remote', 3600, NOW);
    const speechOnly = total(ledger);
    assert.ok(speechOnly > 0);
    ledger.recordUsage('call-1', usageRecord({ quantity: 1_000_000 }), NOW + 1000);
    assert.ok(Math.abs(total(ledger) - (speechOnly + FACT_PRICES.sonnetInputPerMillion)) < 1e-9);
  });
});
