import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { field } from './fixtures/wait.ts';
import {
  COST_CHANGES_FIELD, COST_LIMIT_FIELD, OBSERVE, STOCK_HIGHER_VOICE, STOCK_LOWER_VOICE, WITHDRAWN_VOICES, apiConsent, deepFreeze, fluxProfile, isSelectable, manifestDate,
  planOf, resolveInput, resolveVoicePlan, savedPlan, scribeProfile, sonioxProfile, synthesisRoute, targetOptions, tunablesWith, type Dict,
} from './fixtures/ctl-shapes.ts';

const API = { voice_out: { transport: 'api' } };
const configWith = (voiceOut: Dict, rest: Dict = {}): Dict => ({ ...rest, voice_out: { transport: 'api', ...voiceOut } });
const build = (overrides: Dict = {}): Dict => resolveVoicePlan(deepFreeze(resolveInput(overrides)));


describe('a bad saved setting refuses the plan and names its key', () => {
  // catches: a bad setting is replaced by its default and the plan is built anyway
  it('refuses with the reason and the key of the first issue', () => {
    const cases: [Dict, string, string][] = [
      [configWith({ translator_effort: 'extreme' }), 'config_value_invalid', 'voice_out.translator_effort'],
      [configWith({ translator_model: 'gpt-5' }), 'route_unavailable', 'voice_out.translator_model'],
      [configWith({ voice_model: 'eleven_flash_v2_5' }), 'route_unavailable', 'voice_out.voice_model'],
      [configWith({ translation_mode: 'revoice' }), 'route_unavailable', 'voice_out.translation_mode'],
      [configWith({}, { speech: { remote_primary: 'deepgram' } }), 'route_unavailable', 'speech.remote_primary'],
      [configWith({}, { cost: { policy: 5 } }), 'config_value_invalid', 'cost.policy'],
    ];
    for (const [config, reason, key] of cases) {
      const result = build({ config });
      assert.equal(field(result, 'ok'), false, key);
      assert.equal(field(result, 'reason'), reason, key);
      assert.equal(field(result, 'detail'), key, key);
      assert.equal(field(result, 'plan'), undefined, key);
    }
  });
});

describe('the plan is built from configuration, tunables and the lane', () => {
  // catches: the id is random, so a restart builds a different plan for the same switch
  it('names the plan by lane and target generation', () => {
    assert.equal(field(planOf(build({ lane: 'speak', target_generation: 3 })), 'voice_plan_id'), 'speak:3');
    assert.equal(field(planOf(build({ lane: 'listen', target: 'en', target_generation: 7 })), 'voice_plan_id'), 'listen:7');
  });

  // catches: both lanes read the same preference, or the model comes from the saved config
  it('takes the source from the microphone preference for Speak and the remote preference for Listen', () => {
    const tunables = tunablesWith({ mic_primary: 'soniox', remote_primary: 'elevenlabs' });
    const speak = planOf(build({ lane: 'speak', tunables, source_view_id: 'view-mic' }));
    assert.deepEqual(speak.source_plan, { provider: 'soniox', model: 'stt-rt-v6', view_id: 'view-mic', commit: sonioxProfile(tunables) });
    const listen = planOf(build({ lane: 'listen', target: 'en', tunables, source_view_id: 'view-remote' }));
    assert.deepEqual(listen.source_plan, { provider: 'elevenlabs', model: 'scribe_v3_live', view_id: 'view-remote', commit: scribeProfile(tunables) });
  });

  // catches: Flux gets the wrong model or a Scribe commit profile
  it('gives Flux its model and its own commit profile', () => {
    const tunables = tunablesWith({ mic_primary: 'deepgram' });
    const speak = planOf(build({ lane: 'speak', tunables }));
    assert.equal(field(speak.source_plan, 'provider'), 'deepgram');
    assert.equal(field(speak.source_plan, 'model'), 'flux-general-en');
    assert.deepEqual(field(speak.source_plan, 'commit'), fluxProfile(tunables));
  });

  // catches: a tuned commit threshold is lost
  it('carries a tuned commit profile from the tunables', () => {
    const tunables = tunablesWith();
    tunables.speech.scribe.end_of_turn_threshold = 0.8;
    const plan = planOf(build({ lane: 'speak', tunables }));
    assert.equal(field(field(plan.source_plan, 'commit'), 'end_of_turn_threshold'), 0.8);
  });

  // catches: the stock voice or its preset is mixed up
  it('gives Speak its own voice when one is set, otherwise the stock voice of the saved preset', () => {
    const own = planOf(build({ config: configWith({ voice_id: 'my-clone' }) }));
    assert.equal(field(own.synthesis, 'voice_id'), 'my-clone');
    assert.equal(field(own.synthesis, 'preset'), 'own_clone');
    const cases: [string | undefined, string, string][] = [['lower', STOCK_LOWER_VOICE, 'lower'], ['higher', STOCK_HIGHER_VOICE, 'higher'], ['auto', STOCK_LOWER_VOICE, 'auto'], [undefined, STOCK_LOWER_VOICE, 'auto']];
    for (const [saved, voiceId, preset] of cases) {
      const plan = planOf(build({ config: configWith(saved ? { stock_voice: saved } : {}) }));
      assert.equal(field(plan.synthesis, 'voice_id'), voiceId, String(saved));
      assert.equal(field(plan.synthesis, 'preset'), preset, String(saved));
    }
  });

  // failure: after 31 December 2026 nobody without a recorded voice hears any translation
  it('speaks in no voice the service withdraws', () => {
    for (const lane of ['speak', 'listen']) for (const saved of ['lower', 'higher', 'auto']) {
      const voice = String(field(planOf(build({ lane, target: 'en', config: configWith({ stock_voice: saved }) })).synthesis, 'voice_id'));
      assert.ok(!WITHDRAWN_VOICES.includes(voice), `${lane} ${saved} speaks in ${voice}`);
    }
  });

  // catches: Listen uses the Speak voice, or ignores its own voice
  it('gives Listen its own voice when one is set, with the preset of the saved stock voice, otherwise the stock voice', () => {
    const chosen = planOf(build({ lane: 'listen', target: 'en', config: configWith({ voice_id: 'my-clone', listen_voice_id: 'listener-voice', stock_voice: 'higher' }) }));
    assert.equal(field(chosen.synthesis, 'voice_id'), 'listener-voice');
    assert.equal(field(chosen.synthesis, 'preset'), 'higher');
    const stock = planOf(build({ lane: 'listen', target: 'en', config: configWith({ voice_id: 'my-clone', stock_voice: 'higher' }) }));
    assert.equal(field(stock.synthesis, 'voice_id'), STOCK_HIGHER_VOICE);
    assert.equal(field(stock.synthesis, 'preset'), 'higher');
  });

  // catches: configuration is ignored and the defaults used
  it('uses the saved translator, effort and cost policy', () => {
    const policy = { mode: 'economical', [COST_LIMIT_FIELD]: 3, [COST_CHANGES_FIELD]: ['analyst'] };
    const plan = planOf(build({ target: 'zh-Hant', config: configWith({ translator_model: 'claude-opus-5-5', translator_effort: 'medium' }, { cost: { policy } }) }));
    assert.equal(plan.translator_model, 'claude-opus-5-5');
    assert.equal(plan.translator_profile_id, 'claude-opus-5-5:medium');
    assert.deepEqual(plan.cost_policy, policy);
    assert.deepEqual(plan.target, { bcp47: 'zh-Hant', script: 'Hant', region: null });
    assert.deepEqual(plan.evidence, { route_status: synthesisRoute('zh-Hant').status, manifest_date: manifestDate() });
  });

  // catches: observe is not the default policy
  it('observes cost when nothing is saved', () => {
    assert.deepEqual(planOf(build({ config: API })).cost_policy, OBSERVE);
  });

  // catches: a target no voice speaks gets a plan
  it('refuses a tag that is invalid, unlisted or has no voice', () => {
    for (const target of ['', 'not a tag', 'zzz', 'ig', 'xh']) {
      const result = build({ target });
      assert.equal(field(result, 'ok'), false, JSON.stringify(target));
      assert.equal(field(result, 'reason'), 'target_unsupported', JSON.stringify(target));
    }
  });
});

describe('a persisted plan decides the entry point only for its own lane and target', () => {
  // catches: the persisted plan is rebuilt from the saved configuration
  it('returns the persisted plan unchanged when its translator is shipped and its target still routes the same way', () => {
    const persisted = savedPlan();
    const result = build({ persisted, target: 'de', config: configWith({ translator_model: 'claude-sonnet-5-5' }) });
    assert.equal(field(result, 'ok'), true);
    assert.equal(JSON.stringify(planOf(result)), JSON.stringify(savedPlan()));
  });

  // catches: a persisted plan of another target or lane replaces the requested one
  it('ignores a persisted plan for another target or another lane', () => {
    const otherTarget = build({ persisted: savedPlan(), target: 'fr' });
    assert.equal(field(planOf(otherTarget), 'voice_plan_id'), 'speak:3');
    assert.equal(field(field(planOf(otherTarget), 'target'), 'bcp47'), 'fr');
    const otherLane = build({ persisted: savedPlan({ lane: 'listen' }), target: 'de' });
    assert.equal(field(planOf(otherLane), 'voice_plan_id'), 'speak:3');
  });

  // catches: a persisted plan with a translator that is no longer shipped is reused
  it('refuses a persisted plan whose translator is no longer shipped', () => {
    const result = build({ persisted: savedPlan({ translator_model: 'gpt-5', translator_profile_id: 'gpt-5:high' }), target: 'de' });
    assert.equal(field(result, 'ok'), false);
    assert.equal(field(result, 'detail'), 'persisted plan');
  });
});

describe('the target menus keep what the person saved', () => {
  // catches: a call language the person saved vanishes from the menus, or a script variant becomes unavailable
  it('keeps every saved call language as an option, even one no catalog lists', () => {
    const options = targetOptions({ speech: { languages: ['zzz', 'zh-Hant', 'de'] } });
    const named = (tag: string) => options.filter((option) => option.bcp47 === tag);
    assert.equal(named('zzz').length, 1);
    assert.equal(named('zzz')[0]!.label, 'zzz');
    assert.equal(named('zzz')[0]!.status, 'not_established');
    assert.equal(named('zzz')[0]!.reason, 'target_unsupported');
    assert.equal(named('zh-Hant').length, 1);
    assert.equal(isSelectable(named('zh-Hant')[0]!.status), true);
    assert.equal(named('de').length, 1);
    assert.equal(named('ha').length, 1, 'the catalog languages are still listed');
  });
});
