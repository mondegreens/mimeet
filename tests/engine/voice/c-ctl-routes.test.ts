import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  LOCAL_LANGUAGES, chooseSource, findObjects, hasFunction, isSelectable, manifest, manifestCapabilities, manifestDate, parseTarget, recognitionCapability,
} from './fixtures/ctl-shapes.ts';

const PROVIDERS = ['elevenlabs', 'soniox', 'deepgram', 'local'] as const;

describe('the route manifest is dated data', () => {
  // catches: no date, or a date that is not a calendar day
  it('carries a calendar date from the month it was written', () => {
    assert.match(manifestDate(), /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(manifestDate() >= '2026-12-01', `${manifestDate()} is older than the catalogs it records`);
    assert.ok(!Number.isNaN(Date.parse(manifestDate())));
  });

  // catches: the manifest holds functions or fetches its lists, so it is not plain data
  it('is plain data that survives a round trip through JSON', () => {
    assert.equal(hasFunction(manifest()), false);
    assert.deepEqual(JSON.parse(JSON.stringify(manifest())), manifest());
  });

  // catches: a recognizer, translator or synthesis model is missing from the manifest
  it('names every recognizer, both translators and both synthesis models', () => {
    const text = JSON.stringify(manifest());
    for (const name of ['elevenlabs', 'soniox', 'deepgram', 'local', 'claude-sonnet-5-5', 'claude-opus-5-5', 'anthropic', 'eleven_v4_turbo', 'eleven_v3']) {
      assert.ok(text.includes(`"${name}"`), `the manifest must name ${name}`);
    }
    assert.ok(text.includes(manifestDate()), 'the manifest must carry its own date');
  });

  // catches: a vendor code replaces the full tag, or the tag loses its script
  it('keeps each language as a full tag beside the vendor code', () => {
    const entries = findObjects(manifest(), ['tag', 'vendor']);
    assert.ok(entries.length > 100, `expected the recognizer catalogs, found ${entries.length} entries`);
    assert.ok(entries.some((entry) => entry.tag === 'af' && entry.vendor === 'afr'), 'Afrikaans must be listed as tag af with vendor code afr');
    for (const entry of entries) {
      assert.equal(typeof entry.tag, 'string');
      assert.equal(typeof entry.vendor, 'string');
      assert.equal(parseTarget(String(entry.tag))?.bcp47, entry.tag, `${String(entry.tag)} must already be a canonical tag`);
    }
  });
});

describe('a language code is read as a full tag and never shortened', () => {
  // catches: script and region are dropped to the base language
  it('keeps script and region and canonical case', () => {
    assert.deepEqual(parseTarget('zh-hant'), { bcp47: 'zh-Hant', base: 'zh', script: 'Hant', region: null });
    assert.deepEqual(parseTarget('SR-cyrl'), { bcp47: 'sr-Cyrl', base: 'sr', script: 'Cyrl', region: null });
    assert.deepEqual(parseTarget('sr-Latn-rs'), { bcp47: 'sr-Latn-RS', base: 'sr', script: 'Latn', region: 'RS' });
    assert.deepEqual(parseTarget('pt-br'), { bcp47: 'pt-BR', base: 'pt', script: null, region: 'BR' });
    assert.deepEqual(parseTarget('de'), { bcp47: 'de', base: 'de', script: null, region: null });
  });

  // catches: an invalid tag is guessed into a language
  it('returns nothing for an empty or invalid tag', () => {
    for (const code of ['', 'x', '123', 'en_US', 'not a tag', 'zh--Hant']) assert.equal(parseTarget(code), null, `${JSON.stringify(code)} is not a tag`);
  });

  // catches: related codes are relabelled as each other
  it('keeps related codes apart', () => {
    assert.equal(parseTarget('tl')?.bcp47, 'tl');
    assert.equal(parseTarget('fil')?.bcp47, 'fil');
    assert.equal(parseTarget('nb')?.bcp47, 'nb');
    assert.equal(parseTarget('no')?.bcp47, 'no');
    assert.equal(parseTarget('yue')?.bcp47, 'yue');
    assert.equal(parseTarget('sr-Latn')?.bcp47, 'sr-Latn');
  });

  // catches: a code no catalog lists cannot be represented
  it('represents a code that no catalog lists', () => {
    assert.deepEqual(parseTarget('zzz'), { bcp47: 'zzz', base: 'zzz', script: null, region: null });
  });
});

describe('recognition capability is read per provider from that provider\'s own list', () => {
  // catches: no evidence text, or a vendor code for a language that is not listed
  it('gives documented languages a vendor code and evidence, and others neither', () => {
    const listed = recognitionCapability('elevenlabs', 'af');
    assert.equal(listed.status, 'documented');
    assert.equal(listed.vendor, 'afr');
    assert.ok(listed.evidence.length > 0);
    const unlisted = recognitionCapability('soniox', 'zzz');
    assert.equal(unlisted.status, 'not_established');
    assert.equal(unlisted.vendor, null);
    assert.ok(unlisted.evidence.length > 0);
  });

  // catches: yue is answered by the zh entry, or zh by the yue entry
  it('does not treat Cantonese as Mandarin', () => {
    assert.equal(recognitionCapability('soniox', 'zh').status, 'documented');
    assert.equal(recognitionCapability('soniox', 'yue').status, 'not_established');
  });

  // catches: nb is answered by the no entry
  it('does not treat Norwegian Bokmal as Norwegian', () => {
    assert.equal(recognitionCapability('soniox', 'no').status, 'documented');
    for (const provider of PROVIDERS) assert.equal(recognitionCapability(provider, 'nb').status, 'not_established', `${provider} lists no nb`);
  });

  // catches: Sorani Kurdish is matched through Kurdish
  it('establishes Central Kurdish nowhere', () => {
    for (const provider of PROVIDERS) assert.equal(recognitionCapability(provider, 'ckb').status, 'not_established', `${provider} lists no ckb`);
  });

  // catches: a code that merely starts with a listed code is matched
  it('never matches a language by the first letters of its code', () => {
    assert.equal(recognitionCapability('soniox', 'kok').status, 'not_established');
    assert.equal(recognitionCapability('local', 'den').status, 'not_established');
    assert.equal(recognitionCapability('local', 'rup').status, 'not_established');
  });

  // catches: the Filipino alias works for one code only
  it('answers Filipino and Tagalog for the same provider alike', () => {
    for (const provider of ['elevenlabs', 'soniox'] as const) {
      const filipino = recognitionCapability(provider, 'fil');
      const tagalog = recognitionCapability(provider, 'tl');
      assert.equal(filipino.status, 'documented', `${provider} fil`);
      assert.equal(tagalog.status, 'documented', `${provider} tl`);
      assert.equal(filipino.vendor, tagalog.vendor);
    }
    assert.equal(recognitionCapability('soniox', 'fil').vendor, 'tl');
  });

  // catches: the synthesis list is read as recognition evidence
  it('finds no recognition evidence for a language only a synthesis model lists', () => {
    for (const provider of PROVIDERS) assert.equal(recognitionCapability(provider, 'ace').status, 'not_established', `${provider} must have no evidence for ace`);
  });

  // catches: Flux is listed for more than English
  it('lists Flux for English only', () => {
    assert.equal(recognitionCapability('deepgram', 'en').status, 'documented');
    for (const tag of ['ru', 'es', 'fr', 'de', 'ja', 'zh']) assert.equal(recognitionCapability('deepgram', tag).status, 'not_established', tag);
  });

  // catches: local recognition is offered for languages outside its model card
  it('lists local recognition for exactly its twenty-five languages', () => {
    assert.equal(LOCAL_LANGUAGES.length, 25);
    for (const tag of LOCAL_LANGUAGES) assert.equal(recognitionCapability('local', tag).status, 'documented', `local ${tag}`);
    for (const tag of ['ja', 'zh', 'ha', 'ca', 'ar', 'tr', 'sq', 'no', 'nb', 'ko', 'ig']) assert.equal(recognitionCapability('local', tag).status, 'not_established', `local ${tag}`);
  });
});

describe('the manifest answers the source resolver per provider', () => {
  // catches: absence from a non-exhaustive list is turned into proof of incapability
  it('says unknown, never incapable, about a language no cloud catalog lists', () => {
    const capabilities = manifestCapabilities();
    for (const provider of ['elevenlabs', 'soniox', 'deepgram']) {
      assert.equal(capabilities.cloud(provider, 'remote', 'zzz'), 'unknown', provider);
      assert.equal(capabilities.cloud(provider, 'remote', 'nb'), 'unknown', provider);
      assert.equal(capabilities.cloud(provider, 'remote', 'ace'), 'unknown', `${provider} must have no evidence for a synthesis-only language`);
    }
  });

  // catches: a language documented for another provider is reported unknown, so the wrong provider stays preferred
  it('ranks the provider that lacks a language as incapable when another provider lists it', () => {
    const capabilities = manifestCapabilities();
    for (const tag of ['sq', 'eu', 'su']) {
      assert.equal(capabilities.cloud('soniox', 'remote', tag), 'capable', `soniox ${tag}`);
      assert.equal(capabilities.cloud('elevenlabs', 'remote', tag), 'incapable', `elevenlabs ${tag}`);
    }
    assert.equal(capabilities.cloud('elevenlabs', 'remote', 'ha'), 'capable');
    assert.equal(capabilities.cloud('soniox', 'remote', 'ha'), 'incapable');
  });

  // catches: microphone and remote kinds are answered differently
  it('answers the same for both sources', () => {
    const capabilities = manifestCapabilities();
    for (const tag of ['en', 'sq', 'ha', 'zzz']) {
      for (const provider of ['elevenlabs', 'soniox', 'deepgram']) {
        assert.equal(capabilities.cloud(provider, 'mic', tag), capabilities.cloud(provider, 'remote', tag), `${provider} ${tag}`);
      }
    }
  });

  // catches: Flux is capable of a language other than English
  it('lets Flux carry English only', () => {
    const capabilities = manifestCapabilities();
    assert.equal(capabilities.cloud('deepgram', 'mic', 'en'), 'capable');
    assert.equal(capabilities.cloud('deepgram', 'mic', 'ru'), 'incapable');
    assert.equal(capabilities.cloud('deepgram', 'mic', 'sq'), 'incapable');
  });

  // catches: the manifest's own local list replaces local speech's live list
  it('reports the local languages the provider reports and nothing from the manifest', () => {
    assert.deepEqual(manifestCapabilities(() => ['en']).localLanguages(), ['en']);
    assert.deepEqual(manifestCapabilities(() => []).localLanguages(), []);
    assert.equal(manifestCapabilities(() => null).localLanguages(), null);
  });
});

describe('the source resolver with the manifest picks the provider that can do the language', () => {
  const both = { elevenlabs: true, soniox: true };

  // catches: the healthy preferred provider stays, though it lists no Albanian, Basque or Sundanese
  it('picks Soniox over the preferred ElevenLabs for Albanian, Basque and Sundanese', () => {
    for (const tag of ['sq', 'eu', 'su']) {
      const choice = chooseSource({ kind: 'remote', keys: both, languages: [tag], capabilities: manifestCapabilities() });
      assert.deepEqual(choice, { provider: 'soniox', reason: 'preferred_incapable' }, tag);
    }
  });

  // catches: a saved Soniox preference keeps a source that lists no Hausa
  it('picks ElevenLabs over a preferred Soniox for Hausa', () => {
    const choice = chooseSource({ kind: 'remote', preferred: 'soniox', keys: both, languages: ['ha'], capabilities: manifestCapabilities() });
    assert.deepEqual(choice, { provider: 'elevenlabs', reason: 'preferred_incapable' });
  });

  // catches: an unknown language disqualifies the preferred provider
  it('keeps the preferred provider for a language nothing lists', () => {
    const choice = chooseSource({ kind: 'remote', keys: both, languages: ['zzz'], capabilities: manifestCapabilities() });
    assert.deepEqual(choice, { provider: 'elevenlabs', reason: 'preferred' });
  });

  // catches: a mix that no single provider covers is given to one of them
  it('picks no provider for languages that no one cloud provider covers together', () => {
    const choice = chooseSource({ kind: 'remote', keys: both, languages: ['sq', 'ha'], capabilities: manifestCapabilities(() => ['en']) });
    assert.deepEqual(choice, { provider: null, reason: 'none' });
  });

  // catches: ElevenLabs is accepted for Albanian merely because its socket is healthy and Soniox has no key
  it('picks nothing for Albanian when only the incapable provider has a key', () => {
    const choice = chooseSource({ kind: 'remote', keys: { elevenlabs: true }, languages: ['sq'], capabilities: manifestCapabilities(() => ['en']) });
    assert.deepEqual(choice, { provider: null, reason: 'none' });
  });

  // catches: local recognition is the fallback for any language
  it('falls back to local recognition only for its own languages', () => {
    const capabilities = manifestCapabilities(() => LOCAL_LANGUAGES);
    assert.deepEqual(chooseSource({ kind: 'remote', keys: {}, languages: ['de', 'fr'], capabilities }), { provider: 'local', reason: 'local_last_resort' });
    assert.deepEqual(chooseSource({ kind: 'remote', keys: {}, languages: ['ha'], capabilities }), { provider: null, reason: 'none' });
    assert.deepEqual(chooseSource({ kind: 'remote', keys: {}, languages: ['de', 'ha'], capabilities }), { provider: null, reason: 'none' });
  });
});

describe('only some statuses can be chosen', () => {
  // catches: a conflict, an unavailable or an unestablished route is selectable, or a missing price blocks a route
  it('accepts documented, eligible, confirmed, observed and unpriced, and refuses the rest', () => {
    for (const status of ['documented', 'metadata_eligible', 'access_confirmed', 'quality_observed', 'price_unknown']) assert.equal(isSelectable(status), true, status);
    for (const status of ['catalog_conflict', 'unavailable', 'not_established']) assert.equal(isSelectable(status), false, status);
  });
});
