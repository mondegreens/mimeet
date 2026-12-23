import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { field } from './fixtures/wait.ts';
import {
  LOCAL_LANGUAGES, OBSERVE, carries, chooseSource, manifestCapabilities, manifestDate, buildVoicePlan, planInput, planOf, synthesisRoute, type Dict,
} from './fixtures/ctl-shapes.ts';

const BOTH_KEYS = { elevenlabs: true, soniox: true };
const sourceFor = (languages: string[], preferred?: string) =>
  chooseSource({ kind: 'remote', preferred, keys: BOTH_KEYS, languages, capabilities: manifestCapabilities() });
const planFor = (overrides: Dict): Dict => buildVoicePlan(planInput(overrides));
const synthesisOf = (result: Dict): Dict => field(planOf(result), 'synthesis') as Dict;

describe('each route class resolves to one exact route or one exact reason', () => {
  // catches: a native Soniox route or a cheaper voice is chosen for a language Scribe and v4 Turbo both cover
  it('routes English with Russian, Ukrainian, French, Greek and Czech through Scribe, Sonnet and v4 Turbo in both directions', () => {
    for (const tag of ['ru', 'uk', 'fr', 'el', 'cs']) {
      assert.deepEqual(sourceFor([tag, 'en']), { provider: 'elevenlabs', reason: 'preferred' }, `${tag} source`);
      const toTag = planFor({ lane: 'speak', target: tag });
      const toEnglish = planFor({ lane: 'listen', target: 'en' });
      for (const [result, label] of [[toTag, `en to ${tag}`], [toEnglish, `${tag} to en`]] as const) {
        assert.equal(field(result, 'ok'), true, label);
        assert.equal(planOf(result).translator_model, 'claude-sonnet-5-5', label);
        assert.equal(synthesisOf(result).model, 'eleven_v4_turbo', label);
        assert.equal(synthesisOf(result).endpoint, 'dialogue_ws', label);
      }
      assert.deepEqual(field(planOf(toTag), 'target'), { bcp47: tag, script: null, region: null });
    }
  });

  // catches: Japanese or Mandarin is refused, or Traditional is relabelled Simplified
  it('routes Japanese and both Mandarin scripts on the v4 Turbo socket with the script kept', () => {
    for (const [target, script] of [['ja', null], ['zh', null], ['zh-Hant', 'Hant'], ['zh-Hans', 'Hans']] as const) {
      const result = planFor({ target });
      assert.equal(field(result, 'ok'), true, target);
      assert.equal(synthesisOf(result).model, 'eleven_v4_turbo', target);
      assert.equal(field(planOf(result).target, 'bcp47'), target);
      assert.equal(field(planOf(result).target, 'script'), script);
    }
    for (const tag of ['ja', 'zh']) assert.deepEqual(sourceFor([tag]), { provider: 'elevenlabs', reason: 'preferred' }, `${tag} source`);
  });

  // catches: a Serbian Cyrillic target is turned into Latin, or refused because the base is listed
  it('routes a Serbian Cyrillic target with its script and never as Latin', () => {
    const cyrillic = planFor({ target: 'sr-Cyrl' });
    const latin = planFor({ target: 'sr-Latn' });
    assert.equal(field(cyrillic, 'ok'), true);
    assert.deepEqual(planOf(cyrillic).target, { bcp47: 'sr-Cyrl', script: 'Cyrl', region: null });
    assert.deepEqual(planOf(latin).target, { bcp47: 'sr-Latn', script: 'Latn', region: null });
    assert.deepEqual(synthesisOf(cyrillic), synthesisOf(planFor({ target: 'sr' })));
  });

  // catches: a healthy Soniox socket that lists no Hausa stays the source
  it('takes Hausa speech from Scribe even when Soniox is the saved preference, and translates it into English', () => {
    assert.deepEqual(sourceFor(['ha'], 'soniox'), { provider: 'elevenlabs', reason: 'preferred_incapable' });
    const result = planFor({ lane: 'listen', target: 'en', source_plan: { ...(planInput().source_plan as Dict), provider: 'elevenlabs' } });
    assert.equal(field(result, 'ok'), true);
    assert.equal(planOf(result).translator_model, 'claude-sonnet-5-5');
    assert.equal(field(planOf(result).source_plan, 'provider'), 'elevenlabs');
  });

  // catches: a price rule rejects Hausa or Yoruba, or a cheaper model is swapped in
  it('routes English into Hausa and Yoruba on v4 Turbo with the configured translator, priced or not', () => {
    for (const target of ['ha', 'yo']) {
      for (const priced of [() => true, () => false]) {
        const result = planFor({ target, priced, settings: { translator_model: 'claude-opus-5-5', translator_effort: 'high', cost_policy: OBSERVE } });
        assert.equal(field(result, 'ok'), true, target);
        assert.equal(planOf(result).translator_model, 'claude-opus-5-5', target);
        assert.equal(synthesisOf(result).model, 'eleven_v4_turbo', target);
      }
    }
  });

  // catches: a Scribe socket that lists none of these languages stays the authority, or the route is dropped
  it('takes Albanian, Basque and Sundanese from Soniox and translates them with the same configured model', () => {
    for (const tag of ['sq', 'eu', 'su']) {
      assert.deepEqual(sourceFor([tag]), { provider: 'soniox', reason: 'preferred_incapable' }, tag);
      const result = planFor({ lane: 'listen', target: 'en', source_plan: { ...(planInput().source_plan as Dict), provider: 'soniox', model: 'stt-rt-v6' } });
      assert.equal(field(result, 'ok'), true, tag);
      assert.equal(field(planOf(result).source_plan, 'provider'), 'soniox', tag);
      assert.equal(planOf(result).translator_model, 'claude-sonnet-5-5', tag);
    }
  });

  // catches: Chichewa and Lingala are dropped, or priced as if they were v4 languages
  it('routes Chichewa and Lingala to the v3 HTTP route with its own price evidence', () => {
    for (const target of ['ny', 'ln']) {
      const priced = planFor({ target });
      assert.equal(synthesisOf(priced).model, 'eleven_v3', target);
      assert.equal(synthesisOf(priced).endpoint, 'dialogue_http_stream', target);
      const unpriced = planFor({ target, priced: (model: string) => model !== 'eleven_v3' });
      assert.equal(field(unpriced, 'ok'), true, `${target} stays selectable without a price`);
      assert.equal(field(planOf(unpriced).evidence, 'route_status'), 'price_unknown', target);
      assert.equal(field(planOf(unpriced).evidence, 'manifest_date'), manifestDate(), target);
    }
  });

  // catches: a target with no voice gets a phonetic stand-in or silently no speech
  it('refuses Igbo, Kabuverdianu, Luo, Northern Sotho, Umbundu and Xhosa targets with the precise reason and no plan', () => {
    for (const target of ['ig', 'kea', 'luo', 'nso', 'umb', 'xh']) {
      const route = synthesisRoute(target);
      assert.equal(route.status, 'unavailable', target);
      assert.equal(route.reason, 'target_unsupported', target);
      const result = planFor({ target });
      assert.equal(field(result, 'ok'), false, target);
      assert.ok(carries(result, 'target_unsupported'), target);
      assert.equal(field(result, 'plan'), undefined, target);
    }
  });

  // catches: the synthesis list is read as incoming-speech evidence for a v4-only language
  it('has no incoming-speech evidence for a language that only v4 can speak', () => {
    const capabilities = manifestCapabilities();
    for (const provider of ['elevenlabs', 'soniox', 'deepgram']) assert.notEqual(capabilities.cloud(provider, 'remote', 'ace'), 'capable', provider);
    assert.equal(synthesisRoute('ace').model, 'eleven_v4_turbo');
  });

  // catches: local recognition is offered as the universal fallback
  it('allows local recovery only for the languages of its own model', () => {
    const capabilities = manifestCapabilities(() => LOCAL_LANGUAGES);
    const local = { kind: 'remote' as const, keys: {}, capabilities };
    assert.deepEqual(chooseSource({ ...local, languages: ['de'] }), { provider: 'local', reason: 'local_last_resort' });
    for (const tag of ['ha', 'ig', 'sq', 'ja', 'zzz']) assert.deepEqual(chooseSource({ ...local, languages: [tag] }), { provider: null, reason: 'none' }, tag);
    // a call that names no language still gets the Mac's transcript with no keys
    assert.deepEqual(chooseSource({ ...local, languages: [] }), { provider: 'local', reason: 'local_last_resort' }, 'an open call with no keys');
    const unknownModel = { ...local, capabilities: manifestCapabilities(() => null) };
    assert.deepEqual(chooseSource({ ...unknownModel, languages: [] }), { provider: null, reason: 'none' }, 'no local model known');
  });
});
