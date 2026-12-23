import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as usage from '../../../engine/src/voice/usage.ts';
import { construct } from './fixtures/bind.ts';

type Rec = Record<string, unknown>;
type RealMeter = {
  translation(o: { lane: string; model: string; requestId: string; usage: Rec | undefined; role: string; kind: string }): Rec[];
  synthesis(o: { lane: string; parentKey: string; rangeId: string; model: string; voiceId: string; endpoint: string; text: string; role: string }): Rec;
  keyterms(recognition: Rec): Rec | null;
};
/** The meter with positional helpers, so each case reads as one line. */
const meter = () => {
  const m = construct<RealMeter>(usage, 'UsageMeter', 'call-1');
  return {
    translation: (lane: string, model: string, requestId: string, used: Rec | null, role: string, kind: string): Rec[] =>
      m.translation({ lane, model, requestId, usage: used ?? undefined, role, kind }),
    synthesis: (lane: string, parentKey: string, rangeId: string, model: string, voiceId: string, endpoint: string, text: string, role: string): Rec =>
      m.synthesis({ lane, parentKey, rangeId, model, voiceId, endpoint, text, role }),
    keyterms: (recognition: Rec): Rec[] => { const k = m.keyterms(recognition); return k ? [k] : []; },
  };
};
const list = (value: Rec | Rec[]): Rec[] => (Array.isArray(value) ? value : [value]);
const byUnit = (records: Rec[], unit: string): Rec => records.find((record) => record.unit === unit)!;
const PARENT = JSON.stringify(['call-1', 'speak', 'parent-1', 0, 1]);
const RETRY_PARENT = JSON.stringify(['call-1', 'speak', 'parent-1', 1, 1]);
const TOKENS = { input_tokens: 1000, output_tokens: 200, cache_creation_input_tokens: 300, cache_read_input_tokens: 400 };

describe('a translation response is metered in each of its four token units', () => {
  it('writes one record per unit with the request id in its idempotency key', () => {
    const records = list(meter().translation('speak', 'claude-sonnet-5-5', 'req-1', TOKENS, 'primary', 'translation'));
    for (const [unit, quantity] of [['input_tokens', 1000], ['output_tokens', 200], ['cache_write_tokens', 300], ['cache_read_tokens', 400]] as [string, number][]) {
      const record = byUnit(records, unit);
      assert.ok(record, `a record for ${unit}`);
      assert.equal(record.quantity, quantity);
      assert.equal(record.idempotency_key, `anthropic:req-1:${unit}`);
      assert.equal(record.provider, 'anthropic');
      assert.equal(record.model, 'claude-sonnet-5-5');
      assert.equal(record.kind, 'translation');
      assert.equal(record.role, 'primary');
      assert.equal(record.lane, 'speak');
      assert.equal(record.exact, true);
      assert.equal(record.price_version, null, 'the worker never prices');
    }
  });

  it('keeps the role of a retry and the kind of a serialization request', () => {
    const retry = list(meter().translation('listen', 'claude-opus-5-5', 'req-2', TOKENS, 'retry', 'translation'));
    assert.ok(retry.every((record) => record.role === 'retry'));
    const serialization = list(meter().translation('speak', 'claude-sonnet-5-5', 'req-3', TOKENS, 'primary', 'serialization'));
    assert.ok(serialization.every((record) => record.kind === 'serialization'));
  });

  it('gives the same record for the same response so a replay is recognized', () => {
    const first = list(meter().translation('speak', 'claude-sonnet-5-5', 'req-1', TOKENS, 'primary', 'translation'));
    const second = list(meter().translation('speak', 'claude-sonnet-5-5', 'req-1', TOKENS, 'primary', 'translation'));
    assert.deepEqual(first.map((record) => record.idempotency_key), second.map((record) => record.idempotency_key));
    assert.deepEqual(first.map((record) => record.quantity), second.map((record) => record.quantity));
  });

  it('records a request lost before any count as zero and not exact', () => {
    const records = list(meter().translation('speak', 'claude-sonnet-5-5', 'req-lost', null, 'primary', 'translation'));
    assert.ok(records.length >= 1);
    assert.ok(records.every((record) => record.quantity === 0 && record.exact === false));
  });
});

describe('synthesis is metered in characters per sent input', () => {
  const send = (parentKey: string, rangeId: string, role = 'primary', text = 'Hello there.'): Rec[] => list(meter().synthesis('speak', parentKey, rangeId, 'eleven_v4_turbo', 'voice-a', 'dialogue_ws', text, role));

  it('counts the characters of the input text under the parent and range', () => {
    const [record] = send(PARENT, 'range-1');
    assert.equal(record.unit, 'characters');
    assert.equal(record.quantity, 'Hello there.'.length);
    assert.equal(record.idempotency_key, `elevenlabs:${PARENT}:range-1`);
    assert.equal(record.provider, 'elevenlabs');
    assert.equal(record.model, 'eleven_v4_turbo');
    assert.equal(record.voice_id, 'voice-a');
    assert.equal(record.endpoint, 'dialogue_ws');
    assert.equal(record.kind, 'synthesis');
    assert.equal(record.role, 'primary');
  });

  // catches: a retried attempt reuses the first attempt's key and its characters are charged once
  it('keys a retried attempt apart from the first, so both are charged', () => {
    const [record] = send(RETRY_PARENT, 'range-1', 'retry');
    assert.equal(record.role, 'retry');
    assert.notEqual(record.idempotency_key, send(PARENT, 'range-1')[0].idempotency_key);
  });

  it('separates two ranges of one parent', () => {
    assert.notEqual(send(PARENT, 'range-1')[0].idempotency_key, send(PARENT, 'range-2')[0].idempotency_key);
  });

  it('meters a cancelled generation under its own role', () => {
    assert.equal(send(PARENT, 'range-9', 'cancelled')[0].role, 'cancelled');
  });
});

describe('recognition with an active glossary adds one keyterm record of the same audio seconds', () => {
  const recognition = (changes: Rec = {}): Rec => ({
    usage_id: 'usage-r1', idempotency_key: 'scribe:session-1:480000', call_id: 'call-1', lane: 'listen', provider: 'elevenlabs', model: 'scribe_v3_live', endpoint: 'realtime', voice_id: null,
    kind: 'recognition', role: 'primary', quantity: 480000, unit: 'billable_samples', sample_rate: 48000, cumulative_watermark: 480000, exact: true, price_version: null, connected_ms: 600000, ...changes,
  });

  it('measures the add-on by audio sent, never by connected time', () => {
    const [record] = list(meter().keyterms(recognition()));
    assert.equal(record.kind, 'keyterms');
    assert.equal(record.unit, 'audio_seconds');
    assert.equal(record.quantity, 10);
    assert.equal(record.provider, 'elevenlabs');
    assert.notEqual(record.idempotency_key, 'scribe:session-1:480000');
    assert.match(String(record.idempotency_key), /keyterms/);
  });

  it('follows the watermark so a later total of the same session is a new quantity', () => {
    const [later] = list(meter().keyterms(recognition({ quantity: 960000, cumulative_watermark: 960000, idempotency_key: 'scribe:session-1:960000' })));
    assert.equal(later.quantity, 20);
  });
});
