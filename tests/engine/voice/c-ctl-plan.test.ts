import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { field } from './fixtures/wait.ts';
import {
  COST_CHANGES_FIELD, COST_LIMIT_FIELD, DEFAULT_SETTINGS, OBSERVE, OUTPUT_FORMAT, REASONS, buildVoicePlan, carries, deepFreeze, manifestDate, planInput, planOf,
  readPlanSettings, savedPlan, synthesisRoute, type Dict,
} from './fixtures/ctl-shapes.ts';

const issueOn = (key: string) => ({ key, reason: 'route_unavailable' });
const invalidOn = (key: string) => ({ key, reason: 'config_value_invalid' });

describe('plan settings come from the configuration over fixed defaults', () => {
  // catches: a different default model, effort or cost policy
  it('uses Sonnet, high effort and cost observation when nothing is saved', () => {
    assert.deepEqual(readPlanSettings({}), {
      settings: { translator_model: 'claude-sonnet-5-5', translator_effort: 'high',
        cost_policy: { mode: 'observe', limit_usd_per_call_hour: null, allowed_optional_changes: [] } },
      issues: [],
    });
    assert.deepEqual(readPlanSettings({}).settings, DEFAULT_SETTINGS());
  });

  // catches: a valid saved choice is ignored
  it('keeps a saved Opus model and a saved medium effort', () => {
    const result = readPlanSettings({ voice_out: { translator_model: 'claude-opus-5-5', translator_effort: 'medium' } });
    assert.equal(field(result.settings, 'translator_model'), 'claude-opus-5-5');
    assert.equal(field(result.settings, 'translator_effort'), 'medium');
    assert.deepEqual(result.issues, []);
  });

  // catches: a value of the wrong type or out of range is silently replaced or silently accepted
  it('keeps the default and reports a configuration error when a value has the wrong type or is out of range', () => {
    const effort = readPlanSettings({ voice_out: { translator_effort: 'extreme' } });
    assert.equal(field(effort.settings, 'translator_effort'), 'high');
    assert.deepEqual(effort.issues, [invalidOn('voice_out.translator_effort')]);
    const typed = readPlanSettings({ voice_out: { translator_model: 42 } });
    assert.equal(field(typed.settings, 'translator_model'), 'claude-sonnet-5-5');
    assert.deepEqual(typed.issues, [invalidOn('voice_out.translator_model')]);
  });

  // catches: a model the build does not ship is passed on to the translator, or reported as a plain value error
  it('keeps the default and reports an unavailable route when the translator is a string this build does not ship', () => {
    for (const model of ['gpt-5', 'gemini-3', 'claude-haiku-5-5']) {
      const result = readPlanSettings({ voice_out: { translator_model: model } });
      assert.equal(field(result.settings, 'translator_model'), 'claude-sonnet-5-5', model);
      assert.deepEqual(result.issues, [issueOn('voice_out.translator_model')], model);
    }
  });

  // catches: an optional synthesis route shows up as an implemented alternative
  it('reports a saved voice model that is not one of the two shipped synthesis models', () => {
    assert.deepEqual(readPlanSettings({ voice_out: { voice_model: 'eleven_flash_v2_5' } }).issues, [issueOn('voice_out.voice_model')]);
    assert.deepEqual(readPlanSettings({ voice_out: { voice_model: 'eleven_v4_turbo' } }).issues, []);
    assert.deepEqual(readPlanSettings({ voice_out: { voice_model: 'eleven_v3' } }).issues, []);
  });

  // catches: a saved translation mode other than translate is accepted as a route
  it('reports a saved translation mode other than translate', () => {
    assert.deepEqual(readPlanSettings({ voice_out: { translation_mode: 'revoice' } }).issues, [issueOn('voice_out.translation_mode')]);
    assert.deepEqual(readPlanSettings({ voice_out: { translation_mode: 'translate' } }).issues, []);
  });

  // catches: a saved Flux preference for the other side is accepted as a route
  it('reports Flux saved for the other side, and accepts it for the microphone', () => {
    assert.deepEqual(readPlanSettings({ speech: { remote_primary: 'deepgram' } }).issues, [issueOn('speech.remote_primary')]);
    assert.deepEqual(readPlanSettings({ speech: { remote_primary: 'soniox' } }).issues, []);
    assert.deepEqual(readPlanSettings({ speech: { mic_primary: 'deepgram' } }).issues, []);
  });

  // catches: a bare number or an incomplete policy turns on a cost limit, or is accepted without a word
  it('stays on cost observation and reports a configuration error unless the policy is complete', () => {
    const bare = readPlanSettings({ cost: { policy: 5 } });
    assert.deepEqual(field(bare.settings, 'cost_policy'), OBSERVE);
    assert.deepEqual(bare.issues, [invalidOn('cost.policy')]);
    const noLimit = readPlanSettings({ cost: { policy: { mode: 'economical', [COST_LIMIT_FIELD]: 0, [COST_CHANGES_FIELD]: ['voice_model'] } } });
    assert.deepEqual(field(noLimit.settings, 'cost_policy'), OBSERVE);
    assert.deepEqual(noLimit.issues, [invalidOn('cost.policy')]);
    const noChanges = readPlanSettings({ cost: { policy: { mode: 'economical', [COST_LIMIT_FIELD]: 3 } } });
    assert.deepEqual(field(noChanges.settings, 'cost_policy'), OBSERVE);
    assert.deepEqual(noChanges.issues, [invalidOn('cost.policy')]);
    const badChanges = readPlanSettings({ cost: { policy: { mode: 'economical', [COST_LIMIT_FIELD]: 3, [COST_CHANGES_FIELD]: [4] } } });
    assert.deepEqual(field(badChanges.settings, 'cost_policy'), OBSERVE);
    assert.deepEqual(badChanges.issues, [invalidOn('cost.policy')]);
  });

  // catches: the old cost key is read as opt-in
  it('does not read the old cost key', () => {
    assert.deepEqual(field(readPlanSettings({ cost_policy: { usd_per_hour: 5 } }).settings, 'cost_policy'), OBSERVE);
  });

  // catches: a complete economical policy is ignored
  it('accepts a complete economical policy as written', () => {
    const policy = { mode: 'economical', [COST_LIMIT_FIELD]: 3, [COST_CHANGES_FIELD]: ['analyst'] };
    const result = readPlanSettings({ cost: { policy } });
    assert.deepEqual(field(result.settings, 'cost_policy'), policy);
    assert.deepEqual(result.issues, []);
  });

  // catches: the plan accepts a declared change the governor cannot make, such as switching the voice
  it('refuses an economical policy that declares a change outside the cost levers', () => {
    const result = readPlanSettings({ cost: { policy: { mode: 'economical', [COST_LIMIT_FIELD]: 3, [COST_CHANGES_FIELD]: ['voice_model'] } } });
    assert.deepEqual(field(result.settings, 'cost_policy'), OBSERVE);
    assert.deepEqual(result.issues.map((i: { key: string; reason: string }) => [i.key, i.reason]), [['cost.policy', 'config_value_invalid']]);
  });
});

describe('a voice plan is built only after the person chose the API route', () => {
  // catches: the consent check comes after the persisted-plan or target check
  it('refuses first, for every case, when the API route was not selected', () => {
    const cases: Dict[] = [{ target: 'de' }, { target: 'zzz' }, { target: '' }, { target: 'ig' }, { persisted: savedPlan() }];
    for (const overrides of cases) {
      const result = buildVoicePlan(planInput({ ...overrides, api_consent: false }));
      assert.equal(field(result, 'ok'), false, JSON.stringify(overrides));
      assert.ok(carries(result, 'api_route_not_selected'), `${JSON.stringify(overrides)} must be refused as api_route_not_selected, got ${JSON.stringify(result)}`);
    }
  });

  // catches: consent is read as true when it is merely absent
  it('refuses when consent is missing from the input', () => {
    const input = planInput();
    delete input.api_consent;
    assert.ok(carries(buildVoicePlan(input), 'api_route_not_selected'));
  });
});

describe('a new plan uses what the person configured', () => {
  // catches: the plan takes the catalog default voice, model or translator instead of the configured one
  it('builds the plan from the configured translator, the route and the given voice', () => {
    const result = buildVoicePlan(deepFreeze(planInput({ target: 'uk', lane: 'listen', voice_plan_id: 'plan-9',
      voice: { voice_id: 'voice-chosen', preset: 'lower' }, settings: { translator_model: 'claude-opus-5-5', translator_effort: 'medium', cost_policy: OBSERVE } })));
    assert.equal(field(result, 'ok'), true);
    assert.notEqual(field(result, 'reused'), true);
    const plan = planOf(result);
    const route = synthesisRoute('uk');
    assert.equal(plan.voice_plan_id, 'plan-9');
    assert.equal(plan.lane, 'listen');
    assert.deepEqual(plan.source_plan, planInput().source_plan);
    assert.equal(plan.translator_model, 'claude-opus-5-5');
    assert.equal(plan.translator_profile_id, 'claude-opus-5-5:medium');
    assert.deepEqual(field(plan, 'synthesis'), { endpoint: 'dialogue_ws', model: 'eleven_v4_turbo', voice_id: 'voice-chosen', preset: 'lower', output_format: route.output_format });
    assert.match(String(route.output_format), OUTPUT_FORMAT);
    assert.deepEqual(plan.target, { bcp47: 'uk', script: null, region: null });
    assert.deepEqual(plan.cost_policy, OBSERVE);
    assert.deepEqual(plan.evidence, { route_status: route.status, manifest_date: manifestDate() });
  });

  // catches: both directions do not start from the same default route
  it('uses Sonnet, the v4 Turbo socket and cost observation by default in both directions', () => {
    for (const lane of ['speak', 'listen']) {
      const result = buildVoicePlan(planInput({ lane, target: lane === 'speak' ? 'de' : 'en' }));
      assert.equal(field(result, 'ok'), true, lane);
      const plan = planOf(result);
      assert.equal(plan.translator_model, 'claude-sonnet-5-5', lane);
      assert.equal(plan.translator_profile_id, 'claude-sonnet-5-5:high', lane);
      assert.equal(field(plan.synthesis, 'model'), 'eleven_v4_turbo', lane);
      assert.equal(field(plan.synthesis, 'endpoint'), 'dialogue_ws', lane);
      assert.deepEqual(plan.cost_policy, OBSERVE, lane);
    }
  });

  // catches: a missing price replaces the configured translator or the synthesis model with a cheaper one
  it('keeps the configured translator and the route when nothing is priced, and says the price is unknown', () => {
    const result = buildVoicePlan(planInput({ target: 'ha', priced: () => false,
      settings: { translator_model: 'claude-opus-5-5', translator_effort: 'high', cost_policy: OBSERVE } }));
    assert.equal(field(result, 'ok'), true, 'a missing price is not a refusal');
    const plan = planOf(result);
    assert.equal(plan.translator_model, 'claude-opus-5-5');
    assert.equal(field(plan.synthesis, 'model'), 'eleven_v4_turbo');
    assert.equal(field(plan.synthesis, 'endpoint'), 'dialogue_ws');
    assert.deepEqual(plan.evidence, { route_status: 'price_unknown', manifest_date: manifestDate() });
  });

  // catches: the economical policy given in the settings is replaced by observation
  it('carries the settings cost policy into the plan', () => {
    const policy = { mode: 'economical', [COST_LIMIT_FIELD]: 3, [COST_CHANGES_FIELD]: ['voice_model'] };
    const result = buildVoicePlan(planInput({ settings: { ...DEFAULT_SETTINGS(), cost_policy: policy } }));
    assert.deepEqual(planOf(result).cost_policy, policy);
  });

  // catches: Chichewa is sent to the socket route, which does not list it
  it('puts a v3-only language on the v3 HTTP endpoint', () => {
    for (const target of ['ny', 'ln']) {
      const plan = planOf(buildVoicePlan(planInput({ target })));
      assert.equal(field(plan.synthesis, 'model'), 'eleven_v3', target);
      assert.equal(field(plan.synthesis, 'endpoint'), 'dialogue_http_stream', target);
      assert.deepEqual(plan.target, { bcp47: target, script: null, region: null });
    }
  });

  // catches: the target is stored as its base language
  it('keeps the full tag with script and region in the plan target', () => {
    assert.deepEqual(planOf(buildVoicePlan(planInput({ target: 'zh-Hant' }))).target, { bcp47: 'zh-Hant', script: 'Hant', region: null });
    assert.deepEqual(planOf(buildVoicePlan(planInput({ target: 'sr-Cyrl' }))).target, { bcp47: 'sr-Cyrl', script: 'Cyrl', region: null });
    assert.deepEqual(planOf(buildVoicePlan(planInput({ target: 'sr-Latn' }))).target, { bcp47: 'sr-Latn', script: 'Latn', region: null });
    assert.deepEqual(planOf(buildVoicePlan(planInput({ target: 'pt-BR' }))).target, { bcp47: 'pt-BR', script: null, region: 'BR' });
  });

  // catches: the plan target is spelled as the person typed it
  it('stores the canonical spelling of the tag', () => {
    assert.equal(field(planOf(buildVoicePlan(planInput({ target: 'zh-hant' }))).target, 'bcp47'), 'zh-Hant');
  });

  // catches: Hausa and Yoruba are refused by a price rule
  it('builds a plan for Hausa and Yoruba on the v4 Turbo socket', () => {
    for (const target of ['ha', 'yo']) {
      const result = buildVoicePlan(planInput({ target }));
      assert.equal(field(result, 'ok'), true, target);
      assert.equal(field(planOf(result).synthesis, 'model'), 'eleven_v4_turbo', target);
    }
  });
});

describe('a target with no voice is refused with its reason', () => {
  // catches: an invalid or unsupported target gets a made-up plan or a different reason
  it('refuses an invalid tag, an unlisted tag and the languages that have no voice', () => {
    for (const target of ['', 'not a tag', 'en_US', 'zzz', 'ig', 'kea', 'luo', 'nso', 'umb', 'xh']) {
      const result = buildVoicePlan(planInput({ target }));
      assert.equal(field(result, 'ok'), false, JSON.stringify(target));
      assert.ok(carries(result, 'target_unsupported'), `${JSON.stringify(target)} must be refused as target_unsupported, got ${JSON.stringify(result)}`);
      assert.equal(field(result, 'plan'), undefined, JSON.stringify(target));
    }
  });
});

describe('a saved plan is reused unchanged while it still routes the same way', () => {
  // catches: the saved plan is rebuilt from the catalog, replacing its voice, translator and route
  it('returns the persisted plan as it is and marks it reused', () => {
    const persisted = savedPlan();
    const before = JSON.stringify(persisted);
    const result = buildVoicePlan(deepFreeze(planInput({ persisted, target: 'de' })));
    assert.equal(field(result, 'ok'), true);
    assert.equal(field(result, 'reused'), true);
    assert.equal(JSON.stringify(planOf(result)), before);
  });

  // catches: a plan of the other lane is reused
  it('ignores a plan of the other lane', () => {
    const result = buildVoicePlan(planInput({ persisted: savedPlan({ lane: 'listen' }), lane: 'speak', target: 'de' }));
    assert.notEqual(field(result, 'reused'), true);
    assert.equal(planOf(result).lane, 'speak');
    assert.equal(planOf(result).translator_model, 'claude-sonnet-5-5');
  });

  // catches: targets are compared by base language
  it('ignores a plan for another script of the same language', () => {
    const persisted = savedPlan({ target: { bcp47: 'zh-Hant', script: 'Hant', region: null } });
    const result = buildVoicePlan(planInput({ persisted, target: 'zh-Hans' }));
    assert.notEqual(field(result, 'reused'), true);
    assert.equal(field(planOf(result).target, 'bcp47'), 'zh-Hans');
    const baseOnly = buildVoicePlan(planInput({ persisted, target: 'zh' }));
    assert.notEqual(field(baseOnly, 'reused'), true);
    assert.equal(field(planOf(baseOnly).target, 'bcp47'), 'zh');
  });

  // catches: a plan for another target is reused
  it('ignores a plan for another target', () => {
    const result = buildVoicePlan(planInput({ persisted: savedPlan(), target: 'fr' }));
    assert.notEqual(field(result, 'reused'), true);
    assert.equal(field(planOf(result).target, 'bcp47'), 'fr');
    assert.equal(planOf(result).translator_model, 'claude-sonnet-5-5');
  });

  // catches: a saved plan whose translator is no longer shipped is reused and keeps calling it
  it('refuses a persisted plan for the same target whose translator is no longer shipped', () => {
    const result = buildVoicePlan(planInput({ persisted: savedPlan({ translator_model: 'gpt-5', translator_profile_id: 'gpt-5:high' }), target: 'de' }));
    assert.equal(field(result, 'ok'), false);
    assert.equal(field(result, 'reason'), 'route_unavailable');
    assert.equal(field(result, 'detail'), 'persisted plan');
    assert.equal(field(result, 'plan'), undefined);
  });

  // catches: a saved plan whose target now routes to another synthesis model is reused and keeps the old route
  it('refuses a persisted plan for the same target whose synthesis route is no longer the same', () => {
    const stale = savedPlan({ synthesis: { endpoint: 'dialogue_http_stream', model: 'eleven_v3', voice_id: 'voice-saved-9', preset: 'higher', output_format: 'pcm_24000' } });
    const result = buildVoicePlan(planInput({ persisted: stale, target: 'de' }));
    assert.equal(field(result, 'ok'), false);
    assert.ok((REASONS as readonly string[]).includes(String(field(result, 'reason'))), `${String(field(result, 'reason'))} must be a known reason`);
    assert.equal(field(result, 'detail'), 'persisted plan');
    assert.equal(field(result, 'plan'), undefined);
  });
});
