// Trying the translation before a call. Failures a person meets: it says nothing where it should name what is wrong (no words heard, their
// own language chosen, no credit), it speaks something other than the translation, or what it cost is not counted.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { SpendLedger, pricesFile } from '../../../engine/src/models/spend.ts';
import { voiceOutCmd } from '../../../engine/src/voice/cli.ts';
import type { UsageRecord } from '../../../engine/src/voice/interfaces.ts';
import { readWav, writeWav } from '../../../engine/src/voice/recorded-sentence.ts';
import { tryOut, type TryOutOptions } from '../../../engine/src/voice/try-out.ts';
import { AnthropicMock } from './mock-vendors/anthropic.ts';
import { DialogueServer } from './mock-vendors/dialogue.ts';
import { ScribeMock, type ScribeSession } from './mock-vendors/scribe.ts';

process.env.COPILOT_TEST = '1';
const SAID = 'Good morning, how are you?', TRANSLATED = 'Guten Morgen, wie geht es Ihnen?';
const RATE = 16_000;
const recording = (seconds = 1): Buffer => {
  const pcm = Buffer.alloc(seconds * RATE * 2);
  for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(Math.round(6000 * Math.sin(i / 9)), i * 2);
  return writeWav(pcm, RATE);
};

describe('a try-out of the translation', () => {
  let scribe: ScribeMock, voice: DialogueServer, claude: AnthropicMock, usage: UsageRecord[];
  before(async () => { scribe = new ScribeMock(); voice = new DialogueServer(); await scribe.listen(); await voice.listen(); });
  after(async () => { await scribe.close(); await voice.close(); });
  beforeEach(() => { claude = new AnthropicMock({ translations: { [SAID]: TRANSLATED } }); usage = []; });

  const options = (changes: Partial<TryOutOptions> = {}): TryOutOptions => ({
    recording: recording(), target: 'de', key: (service) => service === 'elevenlabs' ? 'test-elevenlabs-key' : 'test-anthropic-key',
    config: { voice_out: { transport: 'api', urls: { dialogue: voice.endpoint } }, speech: { urls: { elevenlabs: scribe.endpoint } } },
    callFn: claude.callFn as unknown as TryOutOptions['callFn'], onUsage: (records) => { usage.push(...records); }, ...changes,
  });
  /** The service's side of one session: when asked to finish, it writes these words in this language. */
  const answering = async (text: string, language: string): Promise<ScribeSession> => {
    const session = await scribe.waitForSession(scribe.sessions.length + 1);
    await session.waitForCommitChunks(1);
    const index = session.commit(text);
    if (text) { session.timestamps(index, text, [{ text, start: 0, end: 1 }], language); session.diarized(index, text, [{ text, start: 0, end: 1 }]); }
    return session;
  };

  // mutants: the recognized words are spoken instead of the translation; part of the recording is not sent; a service's usage is lost
  it('gives back what was heard, its translation and the sound of the translation, and counts all three services', async () => {
    const [result, session] = await Promise.all([tryOut(options()), answering(SAID, 'eng')]);
    assert.ok(result.ok, JSON.stringify(result));
    assert.deepEqual([result.heard, result.language, result.translated], [SAID, 'en', TRANSLATED]);
    assert.deepEqual(session.wireBytes, readWav(recording())!.pcm, 'the whole recording was heard');
    assert.deepEqual(voice.mock.textsSent(), [TRANSLATED]);
    const sound = readWav(result.sound)!;
    assert.equal(sound.rate, 48_000); assert.ok(sound.pcm.some((b) => b !== 0), 'it can be heard');
    assert.deepEqual([...new Set(usage.map((u) => u.kind))].sort(), ['recognition', 'synthesis', 'translation']);
    assert.equal(usage.find((u) => u.kind === 'recognition')!.quantity, 1);
    assert.ok(usage.every((u) => u.call_id === 'try-out'));
  });
  it('says that it heard no words, and asks for no translation', async () => {
    const [result] = await Promise.all([tryOut(options()), answering('', 'eng')]);
    assert.ok(!result.ok); assert.equal(result.reason, 'nothing_heard'); assert.match(result.message, /microphone/); assert.equal(claude.calls.length, 0);
  });
  it('says that the person spoke the language they chose', async () => {
    const [result] = await Promise.all([tryOut(options({ target: 'en-GB' })), answering(SAID, 'eng')]);
    assert.ok(!result.ok); assert.equal(result.reason, 'same_language'); assert.equal(claude.calls.length, 0);
  });
  // catches: every refusal of a service reads as "could not connect"
  it('names a refused key and an account without credit', async () => {
    const wrong = await tryOut(options({ key: () => 'wrong-key' }));
    assert.ok(!wrong.ok); assert.match(wrong.message, /ElevenLabs key/);
    const spent = tryOut(options()), session = await scribe.waitForSession(scribe.sessions.length + 1);
    session.errorEvent('quota_exceeded', 'no credit');
    const result = await spent;
    assert.ok(!result.ok); assert.match(result.message, /no credit left/);
  });
  it('sends nothing without both keys, a readable recording and a language the voice speaks', async () => {
    const sessions = scribe.sessions.length;
    const reasons = await Promise.all([
      tryOut(options({ key: (service) => service === 'elevenlabs' ? 'test-elevenlabs-key' : '' })), tryOut(options({ recording: Buffer.from('not sound') })),
      tryOut(options({ recording: recording(16) })), tryOut(options({ target: 'xx' })),
    ]);
    assert.deepEqual(reasons.map((r) => r.ok ? 'ok' : r.reason), ['key_missing', 'recording_unusable', 'recording_unusable', 'target_unsupported']);
    assert.ok(reasons.every((r) => !r.ok && r.message.length > 20)); assert.equal(scribe.sessions.length, sessions);
  });
  // mutants: the sound is not written where the window plays it from; the spend is not kept
  it('answers the window: the words as its reply, the sound in the file it named, the spend in the ledger', async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-try-out-')), said = path.join(folder, 'said.wav'), out = path.join(folder, 'translated.wav');
    await claude.listen();
    try {
      fs.writeFileSync(said, recording());
      const { config, key } = options();
      (config.voice_out as { urls: Record<string, string> }).urls.anthropic = claude.endpoint;
      fs.writeFileSync(path.join(folder, 'config.json'), JSON.stringify(config));
      const named: Record<string, string> = { '--file': said, '--to': 'de', '--out': out };
      const [[reply, code]] = await Promise.all([
        voiceOutCmd('try', (name) => named[name], [], { mc: folder, key: (name) => key(name as 'elevenlabs'), meetings: () => folder }), answering(SAID, 'eng'),
      ]);
      assert.deepEqual([code, reply], [0, { ok: true, heard: SAID, language: 'en', translated: TRANSLATED }]);
      assert.ok(readWav(fs.readFileSync(out))!.pcm.length > 0);
      assert.equal(fs.statSync(out).mode & 0o077, 0, 'nobody else on this Mac can read it');
      const spent = new SpendLedger(path.join(folder, 'spend.sqlite'), pricesFile()).breakdown('try-out');
      assert.ok(spent.total_usd > 0 && spent.unpriced === 0, JSON.stringify(spent));
    } finally { await claude.close(); fs.rmSync(folder, { recursive: true, force: true }); }
  });
  it('reads a recording as the window writes it, and no other file', () => {
    const wav = recording(), extra = Buffer.concat([wav.subarray(0, 12), Buffer.from('FLLR'), Buffer.from([4, 0, 0, 0]), Buffer.alloc(4), wav.subarray(12)]);
    assert.deepEqual(readWav(extra), readWav(wav), 'a filler chunk before the sound, as macOS writes one');
    assert.equal(readWav(Buffer.alloc(100)), null);
    const float = Buffer.from(wav); float.writeUInt16LE(3, 20); assert.equal(readWav(float), null);
  });
});
