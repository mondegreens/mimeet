import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as languages from '../../../engine/src/voice/languages.ts';
import * as routes from '../../../engine/src/voice/route-resolver.ts';
import { exported, serialized } from './fixtures/bind.ts';

type Settings = Record<string, unknown>;

function read(voiceOut: Record<string, unknown> = {}): { settings: Settings; issues: string[] } {
  const result = exported(languages, 'readVoiceSettings')({ voice_out: voiceOut }) as { settings: Settings; issues?: unknown[] };
  return { settings: result.settings, issues: (result.issues ?? []).map(String) };
}

// The translator model and effort and each lane's voice come from the lane's VoicePlan (route-resolver.ts); c-ctl-plan and
// c-ctl-plan-config test them. The worker's own voice setting is the playback speed.
describe('the worker keeps the configured speed inside its range', () => {
  it('defaults to a speed of 1.0 with no issue', () => {
    const { settings, issues } = read();
    assert.equal(settings.speed, 1);
    assert.deepEqual(issues, []);
  });

  it('keeps an explicit speed inside the allowed range unchanged', () => {
    assert.equal(read({ speed: 0.85 }).settings.speed, 0.85);
    assert.equal(read({ speed: 1.2 }).settings.speed, 1.2);
    assert.equal(read({ speed: 0.7 }).settings.speed, 0.7);
  });

  for (const [label, value] of [['a speed above the range', 2], ['a speed below the range', 0.3], ['a speed that is not a number', 'fast']] as [string, unknown][]) {
    it(`keeps the default and lists the key for ${label}`, () => {
      const { settings, issues } = read({ speed: value });
      assert.equal(settings.speed, 1);
      assert.deepEqual(issues, ['voice_out.speed']);
    });
  }
});

describe('the other side is told unless the person turned it off', () => {
  it('is on by default, off when set, and on with an issue for a value that is neither', () => {
    assert.equal(read().settings.notice, true);
    assert.equal(read({ notice: false }).settings.notice, false);
    assert.deepEqual([read({ notice: 'no' }).settings.notice, read({ notice: 'no' }).issues], [true, ['voice_out.notice']]);
  });
});

describe('the output format comes from the endpoint', () => {
  for (const [endpoint, tag] of [['dialogue_ws', 'de'], ['dialogue_http_stream', 'ny']] as [string, string][]) {
    it(`resolves 48 kHz mono signed 16-bit PCM for ${endpoint}`, () => {
      const route = exported(routes, 'synthesisRoute')(tag) as { endpoint: string; output_format: string };
      assert.equal(route.endpoint, endpoint);
      assert.equal(route.output_format, 'pcm_48000');
      const text = serialized(exported(languages, 'parseOutputFormat')(endpoint, route.output_format));
      assert.match(text, /48000/);
      assert.match(text, /s16le/);
      assert.ok(!/24000/.test(text), 'no 24 kHz assumption');
    });
  }

  it('refuses a format the endpoint does not list', () => {
    assert.throws(() => exported(languages, 'parseOutputFormat')('dialogue_ws', 'pcm_12345'), /format_unsupported/);
    assert.throws(() => exported(languages, 'parseOutputFormat')('dialogue_ws', 'mp3_44100_128'), /format_unsupported/);
  });
});

describe('speech already in the target language is content that is revoiced', () => {
  const same = (bcp47: string | null, target: string): boolean => exported(languages, 'sameLanguage')(bcp47 === null ? { state: 'unknown' } : { state: 'known', bcp47, vendor_code: bcp47.split('-')[0] }, target) as boolean;

  it('matches the same language, with the region ignored when the target names none', () => {
    assert.equal(same('en', 'en'), true);
    assert.equal(same('en-US', 'en'), true);
  });

  it('keeps a script or region the target names', () => {
    assert.equal(same('sr-Latn', 'sr-Cyrl'), false);
    assert.equal(same('en-GB', 'en-US'), false);
    assert.equal(same('zh-Hant', 'zh-Hans'), false);
  });

  it('never treats another language or an unknown language as the target', () => {
    assert.equal(same('ru', 'en'), false);
    assert.equal(same(null, 'en'), false);
  });
});
