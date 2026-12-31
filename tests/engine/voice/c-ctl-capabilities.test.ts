import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { field } from './fixtures/wait.ts';
import { offText, VOICE_REASON_PREFIX_WORDS } from '../../../engine/src/keys/capabilities.ts';
import {
  LEAKS, MUTED_CLAIMS, NO_KEYS, PREFIXED_REASONS, REASONS, can, keys, missingKeysOf, reasonPrefixWords, reasonWords, voiceReasonText, voiceStageList, voiceStages,
} from './fixtures/ctl-shapes.ts';

/** A catalogue reason the shared reason list may not hold. */
const CATALOGUE_ONLY_REASONS = ['config_value_invalid'];
const EVERY_PLAIN_REASON: readonly string[] = [...REASONS, ...CATALOGUE_ONLY_REASONS];

function assertPlainWords(text: unknown, label: string, forbiddenFragments: readonly string[] = []): void {
  assert.equal(typeof text, 'string', `${label} must have words`);
  const words = String(text);
  assert.ok(words.trim().split(/\s+/).length >= 3, `${label} must be a sentence, got ${JSON.stringify(words)}`);
  for (const [what, pattern] of LEAKS) assert.doesNotMatch(words, pattern, `${label} shows ${what}: ${JSON.stringify(words)}`);
  for (const fragment of forbiddenFragments) assert.ok(!words.includes(fragment), `${label} shows ${fragment}: ${JSON.stringify(words)}`);
}

describe('a feature that needs a key is off until the key is there', () => {
  // catches: a request is allowed with an empty key
  it('turns every keyed feature off on a Mac with no keys', () => {
    for (const feature of ['voice', 'ask', 'catch_up']) assert.equal(can(feature, NO_KEYS), false, feature);
  });

  // catches: voice translation is on with a missing stage, or counts a key that is no stage of it
  it('needs recognition, translation and synthesis keys for voice translation', () => {
    assert.equal(can('voice', keys('elevenlabs', 'anthropic')), true);
    assert.equal(can('voice', keys('elevenlabs', 'soniox', 'anthropic')), true);
    assert.equal(can('voice', keys('elevenlabs')), false, 'no translation key');
    assert.equal(can('voice', keys('anthropic')), false, 'no recognition and no voice key');
    assert.equal(can('voice', keys('soniox', 'anthropic')), false, 'no voice key, whichever recognizer is there');
    assert.equal(can('voice', keys('deepgram', 'pokee', 'anthropic')), false, 'a key that is no stage of the chain counts for nothing');
  });

  // catches: Ask needs a key it does not need, or Pokee alone does not turn it on
  it('lets either an Anthropic or a Pokee key turn Ask on', () => {
    assert.equal(can('ask', keys('anthropic')), true);
    assert.equal(can('ask', keys('pokee')), true);
    assert.equal(can('ask', keys('elevenlabs', 'soniox', 'deepgram')), false);
  });
});

describe('telling apart the people in one room', () => {
  // catches: a recognizer that writes no speakers counts as one that does
  it('needs a service that says who speaks, and either of the two is enough', () => {
    for (const service of ['elevenlabs', 'soniox'] as const) assert.equal(can('room_voices', keys(service)), true, service);
    for (const have of [NO_KEYS, keys('deepgram'), keys('anthropic')]) assert.equal(can('room_voices', have), false);
  });
  it('says which key would do it and what the transcript is until then, and nothing once it is there', () => {
    const words = offText('room_voices', NO_KEYS as never);
    assertPlainWords(words, 'room_voices'); assert.match(words, /ElevenLabs or Soniox key/); assert.match(words, /written as you/);
    assert.equal(offText('room_voices', keys('soniox') as never), '');
  });
});

describe('voice translation is shown as the real chain of stages', () => {
  // catches: a stage is missing from the chain
  it('has recognition, translation and synthesis in that order', () => {
    assert.equal(voiceStageList().length, 3);
    assert.equal(voiceStages(keys('elevenlabs', 'anthropic')).length, 3);
  });

  // catches: a stage is on without its key, or names the wrong key as missing
  it('names the missing keys of each stage when nothing is there', () => {
    const stages = voiceStages(NO_KEYS);
    assert.deepEqual(stages.map((stage) => field(stage, 'on')), [false, false, false]);
    assert.deepEqual([...missingKeysOf(stages[0]!)].sort(), ['elevenlabs', 'soniox']);
    assert.deepEqual(missingKeysOf(stages[1]!), ['anthropic']);
    assert.deepEqual(missingKeysOf(stages[2]!), ['elevenlabs']);
  });

  // catches: recognition needs both recognizers, or a stage with its key still lists a missing one
  it('turns recognition on with either recognizer and lists nothing missing', () => {
    for (const recognizer of ['elevenlabs', 'soniox'] as const) {
      const stages = voiceStages(keys(recognizer, 'anthropic'));
      assert.equal(field(stages[0], 'on'), true, recognizer);
      assert.deepEqual(missingKeysOf(stages[0]!), [], recognizer);
      assert.equal(field(stages[1], 'on'), true);
      assert.deepEqual(missingKeysOf(stages[1]!), []);
    }
    const onlySoniox = voiceStages(keys('soniox', 'anthropic'));
    assert.equal(field(onlySoniox[2], 'on'), false, 'Soniox does not speak');
    assert.deepEqual(missingKeysOf(onlySoniox[2]!), ['elevenlabs']);
  });

  // catches: the chain is off with every key, or the whole chain says on while a stage is off
  it('turns every stage on when all the keys are there', () => {
    const stages = voiceStages(keys('elevenlabs', 'soniox', 'anthropic'));
    assert.deepEqual(stages.map((stage) => field(stage, 'on')), [true, true, true]);
    for (const stage of stages) assert.deepEqual(missingKeysOf(stage), []);
  });
});

describe('every reason reaches the person as plain words', () => {
  // catches: a reason has no words and the window falls back to the raw code
  it('has words in the table the window receives for every reason', () => {
    const table = reasonWords();
    for (const reason of EVERY_PLAIN_REASON) {
      assert.equal(typeof table[reason], 'string', `${reason} has no words in the table`);
      assert.equal(voiceReasonText(reason), table[reason], reason);
    }
  });

  // catches: the code, a model id, a price, a status or an internal word is shown
  it('never shows a code, a model id, a price, a status or an internal word', () => {
    for (const reason of EVERY_PLAIN_REASON) assertPlainWords(voiceReasonText(reason), reason, [reason]);
  });

  // catches: a saved setting with a bad value reaches the window as a bare code
  it('has words for a saved setting that holds a bad value', () => {
    assertPlainWords(voiceReasonText('config_value_invalid'), 'config_value_invalid', ['config_value_invalid']);
  });

  // catches: the vendor's own error text or code after the colon is shown
  it('gives the reasons that carry a vendor detail words without the detail', () => {
    for (const { reason, detail, prefix } of PREFIXED_REASONS) {
      assertPlainWords(voiceReasonText(reason), reason, [reason, detail, prefix]);
      assert.equal(voiceReasonText(reason), voiceReasonText(`${prefix}another_detail`), `${prefix} words must not depend on the detail`);
    }
  });

  // catches: an account with no credit left is sent to check a key that is right
  it('says that the credit is used up, not that the key is wrong', () => {
    const words = voiceReasonText('recognizer_refused:quota_exceeded');
    assertPlainWords(words, 'recognizer_refused:quota_exceeded', ['recognizer_refused', 'quota']);
    assert.match(words, /no credit left/);
    assert.notEqual(words, voiceReasonText('recognizer_refused:auth_error'));
  });

  // catches: a voice the service withdrew, or a plan or credit that ran out, is blamed on a key that is right
  it('names the voice, the plan or the credit when one of them stopped the voice, not the key', () => {
    const cases: [string, RegExp][] = [['voice_not_found', /no longer has this voice/], ['subscription_required', /plan/], ['voice_access_denied', /plan/],
      ['quota_exceeded', /no credit left/], ['insufficient_credits', /no credit left/],
      // ElevenLabs gives this one name to both: no credit left, and a library voice asked for on its free plan
      ['payment_required', /plan .*credit/], ['paid_plan_required', /plan .*credit/], ['http_402', /plan .*credit/]];
    for (const [code, says] of cases) {
      const words = voiceReasonText(`synthesis_refused:${code}`);
      assertPlainWords(words, code, ['synthesis_refused', code]);
      assert.match(words, says, code);
      assert.doesNotMatch(words, /\bkey\b/i, code);
    }
    assert.match(voiceReasonText('synthesis_refused:http_401'), /\bkey\b/i);
  });

  // catches: the prefixed reasons have no entry in the table the window receives
  it('has words for each prefix in the prefix table the window receives', () => {
    const table = reasonPrefixWords();
    for (const { prefix, reason } of PREFIXED_REASONS) {
      const entry = Object.keys(table).find((key) => reason.startsWith(key));
      assert.ok(entry !== undefined, `${prefix} has no entry in the prefix table`);
      assert.equal(typeof table[entry!], 'string');
      assert.equal(voiceReasonText(reason), table[entry!], prefix);
    }
  });

  // catches: an unknown reason is shown raw
  it('gives a reason nobody listed a general sentence without its code', () => {
    const words = voiceReasonText('flux_capacitor_overload');
    assertPlainWords(words, 'an unknown reason', ['flux_capacitor_overload', 'flux']);
    assert.equal(voiceReasonText('another_unlisted_reason'), words, 'the general sentence is one sentence');
  });

  // catches: a stable reason borrows another one's words
  it('tells a lost key apart from a stale call and from a failed device', () => {
    const texts = ['key_missing', 'stale_call', 'device_lost'].map(voiceReasonText);
    assert.equal(new Set(texts).size, 3);
  });
});

describe('no words claim the other side heard anything', () => {
  // catches: local playback or a BlackHole write is reported to the person as heard by the other side
  it('labels playback evidence as local and never claims remote hearing', () => {
    const everyText = [...EVERY_PLAIN_REASON, ...PREFIXED_REASONS.map((entry) => entry.reason), 'an_unlisted_reason'].map(voiceReasonText);
    const REMOTE_HEARING = /\b(?:they|the other side|others|participants?|everyone)\b[^.]*\b(?:heard|hears|can hear|will hear)\b/i;
    for (const text of everyText) assert.doesNotMatch(text, REMOTE_HEARING, `a remote-hearing claim in ${JSON.stringify(text)}`);
  });
});

describe('no reason says the person is muted on the call app', () => {
  // catches: the gate claims to mute the conference's own microphone route
  it('makes no muted claim in any reason text', () => {
    const everyText = [...EVERY_PLAIN_REASON, ...PREFIXED_REASONS.map((entry) => entry.reason), 'an_unlisted_reason'].map(voiceReasonText);
    for (const text of everyText) for (const claim of MUTED_CLAIMS) assert.doesNotMatch(text, claim, `a muted claim in ${JSON.stringify(text)}`);
  });

  // catches: the uplink and unmute reasons promise something about the call app's physical microphone
  it('does not promise anything about the call app for the uplink and unmute reasons', () => {
    for (const reason of ['uplink_unavailable', 'unmute_failed', 'device_lost', 'route_changed']) {
      const text = voiceReasonText(reason);
      assert.doesNotMatch(text, /\b(?:muted|silenced)\b.*\b(?:call|conference|meeting)\b/i, `${reason}: ${text}`);
      assert.doesNotMatch(text, /\b(?:call|conference|meeting)\b.*\b(?:muted|silenced)\b/i, `${reason}: ${text}`);
    }
  });
});

describe('a voice fault says what the person will hear and why', () => {
  // catches: the echo warning says the other side is muted, the opposite of what happens, so the person stops watching for echo
  it('warns that their voice may come back as an echo because echo removal is off', () => {
    const words = VOICE_REASON_PREFIX_WORDS.return_echo_bypassed!;
    assert.match(words, /echo/i);
    assert.match(words, /echo removal is off/i);
    assert.doesNotMatch(words, /muted|cannot echo/i);
  });
});
