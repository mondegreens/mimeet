import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { resolveSourceFor } from './fixtures/engine-shapes.ts';

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

describe('one resolver picks the source from evidence', () => {
  it('keeps the preferred source when it is usable', () => {
    assert.equal(resolveSourceFor({ kind: 'remote', preferred: 'elevenlabs', expectedLanguages: ['en', 'ru'] }).provider, 'elevenlabs');
  });

  // catches: the healthy but ineligible preferred source stays authoritative
  it('prefers a capable source over a healthy preferred one that cannot do the language', () => {
    const picked = resolveSourceFor({ kind: 'remote', preferred: 'elevenlabs', incapable: { elevenlabs: ['sq'] }, expectedLanguages: ['sq'] });
    assert.equal(picked.provider, 'soniox');
  });

  it('falls to the next usable source when the preferred key is missing or the source is unavailable', () => {
    assert.equal(resolveSourceFor({ kind: 'remote', preferred: 'elevenlabs', keys: { elevenlabs: false } }).provider, 'soniox');
    assert.equal(resolveSourceFor({ kind: 'remote', preferred: 'elevenlabs', unavailable: ['elevenlabs'] }).provider, 'soniox');
  });

  // catches: voice setup promotes Flux
  it('never promotes the microphone source because voice setup ran', () => {
    const picked = resolveSourceFor({ kind: 'mic', preferred: 'elevenlabs', voiceSetup: true });
    assert.equal(picked.provider, 'elevenlabs');
  });

  // Failure a person meets: the translation waits for the end of every long sentence, although a connected service can follow it.
  // catches: the interpreter is not asked for
  it('takes the recognizer that follows a translation while there is one, and only when it can serve the lane', () => {
    const base = { kind: 'remote' as const, preferred: 'elevenlabs' as const, interpreter: 'soniox' as const };
    assert.equal(resolveSourceFor(base).provider, 'soniox');
    assert.equal(resolveSourceFor({ ...base, keys: { soniox: false } }).provider, 'elevenlabs');
    assert.equal(resolveSourceFor({ ...base, unavailable: ['soniox'] }).provider, 'elevenlabs');
    assert.equal(resolveSourceFor({ ...base, interpreter: null }).provider, 'elevenlabs');
  });

  it('uses Flux only when the saved preference names it, and never as a fallback', () => {
    assert.equal(resolveSourceFor({ kind: 'mic', preferred: 'deepgram' }).provider, 'deepgram');
    assert.notEqual(resolveSourceFor({ kind: 'mic', preferred: 'elevenlabs', unavailable: ['elevenlabs'] }).provider, 'deepgram');
    assert.notEqual(resolveSourceFor({ kind: 'mic', preferred: 'elevenlabs', keys: { elevenlabs: false, soniox: false } }).provider, 'deepgram');
  });

  it('uses the local model only when it covers every expected language', () => {
    const none = { kind: 'remote' as const, preferred: 'elevenlabs' as const, keys: { elevenlabs: false, soniox: false, deepgram: false } };
    assert.equal(resolveSourceFor({ ...none, expectedLanguages: ['en'], localLanguages: ['en', 'ru'] }).provider, 'local');
    const refused = resolveSourceFor({ ...none, expectedLanguages: ['en', 'sq'], localLanguages: ['en', 'ru'] });
    assert.equal(refused.provider, null);
    assert.equal(refused.reason, 'none');
    assert.equal(resolveSourceFor({ ...none, expectedLanguages: [], localLanguages: ['en', 'ru'] }).provider, 'local', 'no keys and no language named');
  });

  // catches: the resolver writes the choice back to configuration
  it('never writes configuration', () => {
    const config = deepFreeze({ speech: { remote_primary: 'elevenlabs', mic_primary: 'elevenlabs' } });
    const before = JSON.stringify(config);
    resolveSourceFor({ kind: 'remote', preferred: 'elevenlabs', incapable: { elevenlabs: ['sq'] }, expectedLanguages: ['sq'], config });
    assert.equal(JSON.stringify(config), before);
  });
});
