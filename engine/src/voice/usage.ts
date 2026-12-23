// Usage records of the voice path, in the units each provider bills. Every record carries an idempotency key made of the provider
// stream or request and the billed quantity, so a replay never charges twice; prices are applied in the main engine's ledger, so
// the worker never writes a price (a missing one stays unknown there, never zero).
import type { Usage } from '../models/anthropic.ts';
import type { ProviderName, UsageRecord, VoiceLane } from './interfaces.ts';


export const ANTHROPIC_MESSAGES_ENDPOINT = '/v1/messages';
type TokenUnit = 'input_tokens' | 'output_tokens' | 'cache_write_tokens' | 'cache_read_tokens';

export class UsageMeter {
  private readonly callId: string;
  constructor(callId: string) { this.callId = callId; }
  private record(fields: Omit<UsageRecord, 'call_id' | 'price_version' | 'cumulative_watermark'> & { cumulative_watermark?: number }): UsageRecord {
    return { ...fields, call_id: this.callId, cumulative_watermark: fields.cumulative_watermark ?? fields.quantity, price_version: null };
  }
  /** One record per token unit of a translator or serialization response; a request lost before the API counted it is one
   *  estimated record of zero input tokens, so its existence is never lost. */
  translation(o: { lane: VoiceLane; model: string; requestId: string; usage: Usage | undefined; role: UsageRecord['role']; kind: 'translation' | 'serialization' }): UsageRecord[] {
    const base = { lane: o.lane, provider: 'anthropic' as ProviderName, model: o.model, endpoint: ANTHROPIC_MESSAGES_ENDPOINT, voice_id: null, kind: o.kind, role: o.role };
    if (!o.usage) {
      return [this.record({ ...base, usage_id: `${o.requestId}:input_tokens`, idempotency_key: `anthropic:${o.requestId}:input_tokens`, quantity: 0,
        unit: 'input_tokens', exact: false })];
    }
    const u = o.usage;
    const write = (u.cache_creation?.ephemeral_5m_input_tokens ?? 0) + (u.cache_creation?.ephemeral_1h_input_tokens ?? 0) || (u.cache_creation_input_tokens ?? 0);
    const units: [TokenUnit, number][] = [['input_tokens', u.input_tokens], ['output_tokens', u.output_tokens], ['cache_write_tokens', write],
      ['cache_read_tokens', u.cache_read_input_tokens ?? 0]];
    return units.filter(([, n]) => n > 0).map(([unit, quantity]) => this.record({ ...base, usage_id: `${o.requestId}:${unit}`,
      idempotency_key: `anthropic:${o.requestId}:${unit}`, quantity, unit, exact: true }));
  }
  /** Characters of one synthesis input as sent (the provider bills submitted characters; cancelled generations included). */
  synthesis(o: { lane: VoiceLane; parentKey: string; rangeId: string; model: string; voiceId: string; endpoint: string; text: string; role: UsageRecord['role'] }): UsageRecord {
    const quantity = [...o.text].length;
    return this.record({ usage_id: `${o.parentKey}:${o.rangeId}:characters`, idempotency_key: `elevenlabs:${o.parentKey}:${o.rangeId}`,
      lane: o.lane, provider: 'elevenlabs', model: o.model, endpoint: o.endpoint, voice_id: o.voiceId, kind: 'synthesis', role: o.role,
      quantity, unit: 'characters', exact: false });
  }
  /** The keyterm add-on for a recognition session that streamed with a glossary: billed per hour of the same audio, so it is
   *  measured in whole seconds of audio sent (never connected time). Recognition billed in samples is converted at its rate; the
   *  quantity is the step of the session's cumulative seconds, so a later total of the same session is a new quantity. */
  keyterms(recognition: UsageRecord): UsageRecord | null {
    if (recognition.kind !== 'recognition' || (recognition.provider !== 'elevenlabs' && recognition.provider !== 'deepgram')) return null;
    const perSecond = recognition.unit === 'billable_samples' ? recognition.sample_rate ?? 0 : recognition.unit === 'audio_seconds' ? 1 : 0;
    if (!perSecond) return null;
    const total = Math.floor(recognition.cumulative_watermark / perSecond);
    const before = Math.floor(Math.max(0, recognition.cumulative_watermark - recognition.quantity) / perSecond);
    if (total === before) return null;
    const { sample_rate: _rate, connected_ms: _connected, ...rest } = recognition;
    return { ...rest, usage_id: `${recognition.usage_id}:keyterms`, idempotency_key: `${recognition.idempotency_key}:keyterms`, kind: 'keyterms',
      unit: 'audio_seconds', quantity: total - before, cumulative_watermark: total };
  }
}
