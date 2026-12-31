// The microphone buttons of the text fields. Failures a person meets: with a speech key their words are still written in the wrong
// language, one service being down leaves them with nothing though the other key is there, or what it cost is not counted.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { SpendLedger, pricesFile } from '../../../engine/src/models/spend.ts';
import { voiceOutCmd } from '../../../engine/src/voice/cli.ts';
import { DICTATION, dictate, type DictationOptions } from '../../../engine/src/voice/dictation.ts';
import type { UsageRecord } from '../../../engine/src/voice/interfaces.ts';
import { writeWav } from '../../../engine/src/voice/recorded-sentence.ts';
import { ScribeMock } from './mock-vendors/scribe.ts';
import { SonioxMock, wordTokens } from './mock-vendors/soniox.ts';

process.env.COPILOT_TEST = '1';
const SAID = 'メニューはいつ印刷しますか。', RATE = 16_000;
const recording = (seconds = 1): Buffer => {
  const pcm = Buffer.alloc(seconds * RATE * 2);
  for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(Math.round(6000 * Math.sin(i / 9)), i * 2);
  return writeWav(pcm, RATE);
};

describe('dictation into a text field', () => {
  let scribe: ScribeMock, soniox: SonioxMock, usage: UsageRecord[];
  before(async () => { scribe = new ScribeMock(); soniox = new SonioxMock({ apiKey: 'test-soniox-key' }); await scribe.listen(); await soniox.listen(); });
  after(async () => { await scribe.close(); await soniox.close(); });
  beforeEach(() => { usage = []; });

  const keys = { elevenlabs: 'test-elevenlabs-key', soniox: 'test-soniox-key' };
  const options = (changes: Partial<DictationOptions> = {}): DictationOptions => ({ recording: recording(), key: (service) => keys[service],
    config: { speech: { urls: { elevenlabs: scribe.endpoint, soniox: soniox.endpoint } } }, onUsage: (records) => { usage.push(...records); }, ...changes });
  const scribeAnswers = async (text: string): Promise<void> => {
    const session = await scribe.waitForSession(scribe.sessions.length + 1);
    await session.waitForCommitChunks(1);
    const index = session.commit(text);
    if (text) { session.timestamps(index, text, [{ text, start: 0, end: 1 }], 'jpn'); session.diarized(index, text, [{ text, start: 0, end: 1 }]); }
  };
  /** It writes the words while it hears them, and finishes when the sound ends. */
  const sonioxAnswers = async (): Promise<void> => {
    const stream = await soniox.waitForStream(soniox.streams.length + 1);
    await stream.waitForRequests(1);
    stream.emit(wordTokens([SAID], 0, 280, '1', 'ja'));
  };

  // catches: the language of this Mac is assumed
  it('writes the words in the language they were said in', async () => {
    const [r] = await Promise.all([dictate(options()), scribeAnswers(SAID)]);
    assert.deepEqual(r, { ok: true, heard: SAID, language: 'ja' });
    assert.deepEqual(usage.map((u) => [u.call_id, u.provider, u.quantity]), [[DICTATION, 'elevenlabs', 1]]);
  });
  // mutants: only ElevenLabs is asked; a Soniox key alone is not enough
  it('asks Soniox when its key is the only one, and when ElevenLabs refuses', async () => {
    const [alone] = await Promise.all([dictate(options({ key: (service) => service === 'soniox' ? keys.soniox : '' })), sonioxAnswers()]);
    assert.deepEqual(alone, { ok: true, heard: SAID, language: 'ja' });
    const [second] = await Promise.all([dictate(options({ key: (service) => service === 'soniox' ? keys.soniox : 'wrong-key' })), sonioxAnswers()]);
    assert.deepEqual(second, { ok: true, heard: SAID, language: 'ja' });
    assert.ok(usage.every((u) => u.provider === 'soniox' && u.model === 'stt-rt-v6')); assert.equal(usage.length, 2);
  });
  it('says which service refused, that no words were heard, and asks nobody without a key or a usable recording', async () => {
    const refused = await dictate(options({ key: (service) => service === 'elevenlabs' ? 'wrong-key' : '' }));
    assert.ok(!refused.ok); assert.match(refused.message, /^ElevenLabs did not answer\. .*its key/);
    const spent = dictate(options({ key: (service) => service === 'elevenlabs' ? keys.elevenlabs : '' })), session = await scribe.waitForSession(scribe.sessions.length + 1);
    session.errorEvent('quota_exceeded', 'no credit');
    const broke = await spent;
    assert.ok(!broke.ok); assert.match(broke.message, /^Your ElevenLabs account has no credit left\./);
    const [silent] = await Promise.all([dictate(options()), scribeAnswers('')]);
    assert.ok(!silent.ok); assert.equal(silent.reason, 'nothing_heard');
    const asked = [scribe.sessions.length, soniox.streams.length];
    const none = await Promise.all([dictate(options({ key: () => '' })), dictate(options({ recording: Buffer.from('not sound') })), dictate(options({ recording: recording(66) }))]);
    assert.deepEqual(none.map((r) => r.ok ? 'ok' : r.reason), ['key_missing', 'recording_unusable', 'recording_unusable']);
    assert.deepEqual([scribe.sessions.length, soniox.streams.length], asked);
  });
  // catches: the cost of dictation is in no ledger
  it('answers the window and keeps the spend', async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-dictation-')), said = path.join(folder, 'said.wav');
    try {
      fs.writeFileSync(said, recording()); fs.writeFileSync(path.join(folder, 'config.json'), JSON.stringify(options().config));
      const [[reply, code]] = await Promise.all([voiceOutCmd('hear', (name) => name === '--file' ? said : undefined, [], { mc: folder, key: (name) => keys[name as 'soniox'], meetings: () => folder }), scribeAnswers(SAID)]);
      assert.deepEqual([code, reply], [0, { ok: true, heard: SAID, language: 'ja' }]);
      const spent = new SpendLedger(path.join(folder, 'spend.sqlite'), pricesFile()).breakdown(DICTATION);
      assert.ok(JSON.stringify(spent).includes('elevenlabs'), JSON.stringify(spent));
    } finally { fs.rmSync(folder, { recursive: true, force: true }); }
  });
});
