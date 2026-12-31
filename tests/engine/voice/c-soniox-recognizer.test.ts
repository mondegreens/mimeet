import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { committedTexts, openSonioxRecognizer, reasonsOf, sonioxFinalIndex, type RecognizerRig, type SonioxOptions } from './fixtures/engine-shapes.ts';
import { field, makeTempDir, removeDir, textOf, waitFor } from './fixtures/wait.ts';
import { clauseTokens, END_TOKEN, FIN_TOKEN, SonioxMock, wordTokens, type SonioxMockOptions, type SonioxStream } from './mock-vendors/soniox.ts';

const cleanups: (() => Promise<void> | void)[] = [];

type Opened = { mock: SonioxMock; rig: RecognizerRig; stream: SonioxStream };

async function open(mockOptions: SonioxMockOptions = {}, options: Partial<SonioxOptions> = {}): Promise<Opened> {
  const mock = new SonioxMock(mockOptions);
  await mock.listen();
  const dir = makeTempDir('voicesoniox');
  const rig = openSonioxRecognizer(dir, { url: mock.endpoint, rate: 48000, ...options });
  cleanups.push(async () => { rig.close(); await mock.close(); removeDir(dir); });
  await rig.start();
  const stream = await mock.waitForStream(1);
  return { mock, rig, stream };
}

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

describe('soniox session is opened with exactly the planned start request', () => {
  // catches: key in the start message, wrong rate or missing language identification
  it('sends the documented fields at the view rate and nothing else', async () => {
    const { mock, stream } = await open();
    assert.deepEqual(mock.refusals, []);
    const config = stream.config;
    assert.equal(config.model, 'stt-rt-v6');
    assert.equal(config.audio_format, 'pcm_s16le');
    assert.equal(config.sample_rate, 48000);
    assert.equal(config.num_channels, 1);
    assert.equal(config.enable_language_identification, true);
    assert.equal(config.enable_endpoint_detection, true);
    assert.equal(config.enable_reconnect, true);
    assert.equal(config.max_endpoint_delay_ms, 500);
    assert.equal(config.idle_timeout_ms, 3000);
    assert.equal(typeof config.client_reference_id, 'string');
    assert.equal('api_key' in config, false);
  });

  // catches: people in one room are told apart only while their side is translated
  it('asks who speaks, translated or not', async () => {
    assert.equal((await open()).stream.config.enable_speaker_diarization, true);
    assert.equal((await open({}, { translateTo: 'ru' })).stream.config.enable_speaker_diarization, true);
  });

  it('uses the rate of the view it was given', async () => {
    const { stream } = await open({}, { rate: 16000 });
    assert.equal(stream.config.sample_rate, 16000);
  });
});

// Failures a person meets: the service's own translation is read out or written into the transcript as words the person said; a clause
// holds a word twice or misses one, so the listener does.
describe('a soniox session that translates tells each clause as it is finished', () => {
  // catches: the target is not asked for
  it('asks for one-way translation into the target, and only then', async () => {
    const { mock, stream } = await open({}, { translateTo: 'ru' });
    assert.deepEqual(mock.refusals, []);
    assert.deepEqual(stream.config.translation, { type: 'one_way', target_language: 'ru' });
    assert.equal('translation' in (await open()).stream.config, false);
  });

  // catches: translated tokens are taken for words
  it('never takes a word of the translation for one that was said', async () => {
    const { rig, stream } = await open({}, { translateTo: 'ru' });
    stream.emit([...clauseTokens(['we', 'agree'], 0, 'мы согласны'), ...wordTokens(['and', 'then'], 900, 280, '1', 'en', false)]);
    await rig.tape.waitForCount('partial', 1, 3000);
    stream.emit([...clauseTokens(['and', 'then'], 900, 'и затем'), END_TOKEN]);
    await rig.tape.waitForCount('committed', 1, 3000);
    assert.deepEqual(committedTexts(rig.tape), ['we agree and then']);
    for (const text of rig.tape.named('partial').map(textOf)) assert.doesNotMatch(text, /[а-я]/);
    assert.equal(field(rig.tape.named('committed')[0], 'language_code'), 'en');
  });

  // catches: a clause is counted from the beginning of the phrase each time
  it('gives every word in exactly one clause, as the final will hold it', async () => {
    const { rig, stream } = await open({}, { translateTo: 'ru' });
    stream.emit(clauseTokens(['we', 'agree'], 0));
    stream.emit(clauseTokens(['on', 'the', 'price'], 900));
    stream.emit([END_TOKEN]);
    stream.emit([...clauseTokens(['next', 'one'], 3000), END_TOKEN]);
    await rig.tape.waitForCount('committed', 2, 3000);
    const clauses = rig.tape.named('clause') as { text: string; from: number; start_s: number; end_s: number }[], [first, second] = committedTexts(rig.tape);
    assert.deepEqual(clauses.map((c) => c.text.trim()), ['we agree', 'on the price', 'next one']);
    assert.equal(clauses[0]!.text + clauses[1]!.text, first);
    assert.equal(first!.slice(clauses[1]!.from), clauses[1]!.text);
    assert.equal(clauses[2]!.from, 0);
    assert.equal(clauses[2]!.text.trim(), second!.trim());
    assert.deepEqual([clauses[1]!.start_s, clauses[1]!.end_s > 0.9], [0.9, true]);
  });
});

// Failures a person meets: they hear a long speech twice, because the other side's own app speaks into one endless phrase of two languages;
// or a sentence is cut in pieces at every foreign word in it.
describe('a side that may be heard in two voices, the person and what an app says for them', () => {
  const two = { translateTo: 'ru', twoVoices: true };
  const spoken = (language: string) => (words: string[], at: number) => wordTokens(words, at, 280, '1', language).map((t) => ({ ...t, text: ` ${t.text.trim()}` })), ru = spoken('ru'), en = spoken('en');
  const texts = (rig: RecognizerRig): string[] => committedTexts(rig.tape).map((t) => t.trim());
  // catches: the phrase goes on until somebody is silent
  it('ends a phrase where the words go over into the other language, and back', async () => {
    const { rig, stream } = await open({}, two);
    stream.emit([...en(['we', 'agree', 'on', 'this'], 0), ...ru(['мы', 'согласны', 'с', 'этим'], 1500), ...en(['and', 'then', 'we', 'go'], 3000), END_TOKEN]);
    await rig.tape.waitForCount('committed', 3, 3000);
    assert.deepEqual(texts(rig), ['we agree on this', 'мы согласны с этим', 'and then we go']);
    assert.deepEqual(rig.tape.named('committed').map((c) => field(c, 'language_code')), ['en', 'ru', 'en']);
  });
  // catches: every change of language is another voice
  it('keeps a phrase whole with a word or two of the other language in it or before it', async () => {
    const { rig, stream } = await open({}, two);
    stream.emit([...ru(['ладно'], 0), ...en(['we', 'agree', 'on', 'renting', 'the'], 400), ...ru(['дача', 'опять'], 1900), ...en(['for', 'the', 'summer'], 2600), END_TOKEN]);
    await rig.tape.waitForCount('committed', 1, 3000);
    assert.deepEqual(texts(rig), ['ладно we agree on renting the дача опять for the summer']);
  });
  // catches: the person's own side is cut as well
  it('is told apart only where it was asked for', async () => {
    const { rig, stream } = await open({}, { translateTo: 'ru' });
    stream.emit([...en(['we', 'agree', 'on', 'this'], 0), ...ru(['мы', 'согласны', 'с', 'этим'], 1500), END_TOKEN]);
    await rig.tape.waitForCount('committed', 1, 3000);
    assert.equal(texts(rig).length, 1);
  });
  // catches: a clause takes the first words of the other voice with it, and the phrase no longer holds what was told of it
  it('gives a clause only the words of its own voice', async () => {
    const { rig, stream } = await open({}, two);
    stream.emit([...en(['we', 'agree', 'on', 'this'], 0), ...ru(['мы', 'согласны'], 1500), ...clauseTokens(['now'], 2200, 'сейчас').slice(-1)]);
    await rig.tape.waitForCount('clause', 1, 3000);
    assert.deepEqual((rig.tape.named('clause') as { text: string }[]).map((c) => c.text.trim()), ['we agree on this']);
  });
});

describe('soniox tokens become committed text', () => {
  // catches: control tokens spoken
  it('never lets the endpoint and finalize markers into the text', async () => {
    const { rig, stream } = await open();
    stream.emit([...wordTokens(['hello', 'world'], 0), END_TOKEN, FIN_TOKEN]);
    await rig.tape.waitForCount('committed', 1, 3000);
    assert.deepEqual(committedTexts(rig.tape), ['hello world']);
  });

  it('does not commit partial tokens', async () => {
    const { rig, stream } = await open();
    stream.emitPartialWords(['hello', 'wor'], 0);
    stream.emitFinalWords(['done'], 1000);
    await rig.tape.waitForCount('committed', 1, 3000);
    assert.deepEqual(committedTexts(rig.tape), ['done']);
  });

  // catches: terminal message processed before its payload
  it('commits the tokens of a message that also says finished before the stream is reported finished', async () => {
    const { rig, stream } = await open();
    stream.emitWithFinished([...wordTokens(['last', 'words'], 0), END_TOKEN]);
    await rig.tape.waitForCount('committed', 1, 3000);
    assert.deepEqual(committedTexts(rig.tape), ['last words']);
    const committedAt = rig.tape.orderOf('committed', () => true);
    const drainedAt = rig.tape.orderOf('drained', () => true);
    assert.ok(drainedAt === -1 || committedAt < drainedAt);
  });

  // catches: identity from a text hash
  it('gives two identical replies two identities', async () => {
    const { rig, stream } = await open();
    stream.emitFinalWords(['yes'], 0);
    stream.emitFinalWords(['yes'], 2000);
    await rig.tape.waitForCount('committed', 2, 3000);
    const [first, second] = rig.tape.named('committed');
    assert.equal(typeof field(first, 'provider_segment_index'), 'number');
    assert.notEqual(field(first, 'provider_segment_index'), field(second, 'provider_segment_index'));
    assert.equal(textOf(first), 'yes');
    assert.equal(textOf(second), 'yes');
  });
});

describe('soniox input framing', () => {
  // catches: the ending frame is sent as an empty binary frame
  it('ends input with an empty text frame and never sends an empty binary frame', async () => {
    const { mock, rig, stream } = await open();
    await rig.pump(9600);
    await stream.waitForRequests(2);
    stream.holdFinished = true;
    const draining = rig.drain();
    await waitFor(() => stream.messages.some((message) => message.kind === 'end'), 3000, 'the ending frame');
    assert.equal(stream.messages.filter((message) => message.kind === 'empty_audio').length, 0);
    assert.deepEqual(mock.refusalCodes(), []);
    stream.finish();
    await draining;
  });

  // catches: an empty audio chunk goes out as an empty binary frame, which the service reads as the end of the stream
  it('sends no frame for an empty audio chunk and keeps the stream open', async () => {
    const { mock, rig, stream } = await open();
    await rig.pump(9600);
    await stream.waitForRequests(2);
    const recognizer = rig.recognizer as { sendAudio(chunk: { bytes: Uint8Array; range: { first: number; end_exclusive: number } }): boolean };
    assert.equal(recognizer.sendAudio({ bytes: new Uint8Array(0), range: { first: 9600, end_exclusive: 9600 } }), true);
    await rig.pump(4800);
    assert.equal(stream.messages.filter((message) => message.kind === 'empty_audio').length, 0);
    assert.deepEqual(mock.refusalCodes(), []);
  });

  it('sends the master bytes unchanged', async () => {
    const { rig, stream } = await open();
    await rig.pump(14400);
    await stream.waitForRequests(3);
    assert.equal(Buffer.concat(stream.audioBytes).length, 28800);
  });
});

describe('soniox reconnect resumes the same stream', () => {
  async function dropAfter(reported: number) {
    const opened = await open();
    const { rig, stream } = opened;
    await waitFor(() => typeof stream.token === 'string' && stream.token.length > 0, 3000, 'the reconnect token');
    await rig.pump(4800 * 5);
    await stream.waitForRequests(5);
    const nextPong = stream.pingIds.length + 1;
    await waitFor(() => stream.pongsSent >= nextPong, 6000, 'a pong after the fifth message');
    stream.reportedLastRequest = reported;
    stream.dropAtRequest = 7;
    await rig.pump(4800 * 2);
    await stream.waitForConnections(2, 8000);
    return opened;
  }

  // catches: resend from the beginning
  it('resends only what the service did not receive, after reconnect, with identical bytes', async () => {
    const { rig, stream } = await dropAfter(6);
    await waitFor(() => stream.messages.some((message) => message.connectionIndex === 1), 5000, 'resent messages');
    const resent = stream.messages.filter((message) => message.connectionIndex === 1);
    const original = stream.messages.filter((message) => message.connectionIndex === 0 && message.n === 7);
    assert.equal(resent[0].n, 7);
    assert.ok(resent[0].bytes.equals(original[0].bytes), 'the resent bytes differ from the first send');
    assert.equal(stream.messages.filter((message) => message.connectionIndex === 1 && message.n <= 6).length, 0);
    assert.deepEqual(reasonsOf(rig.tape, 'vendor_error'), []);
  });

  // catches: any message before reconnected, a 1000 close, a replaced connection treated as an error
  it('sends nothing before the confirmation, never closes with 1000 and ignores the replaced connection', async () => {
    const { mock, rig, stream } = await dropAfter(6);
    await waitFor(() => stream.messages.some((message) => message.connectionIndex === 1), 5000, 'resent messages');
    assert.equal(mock.refusalCodes().includes('message_before_reconnected'), false);
    assert.equal(mock.refusalCodes().includes('client_closed_1000'), false);
    assert.deepEqual(reasonsOf(rig.tape, 'vendor_error'), []);
  });

  // catches: resume with a gap that cannot be refilled continues silently
  it('raises a retention fault when the service asks for messages that are no longer kept', async () => {
    const { rig } = await dropAfter(4);
    await rig.tape.waitForCount('vendor_error', 1, 8000);
    assert.ok(reasonsOf(rig.tape, 'vendor_error').some((reason) => reason.includes('retention_exhausted')));
  });

  // catches: ping every idle timeout instead of every quarter
  it('pings every quarter of the idle timeout and treats a missing pong as a lost connection', async () => {
    const { rig, stream } = await open();
    await rig.pump(4800);
    await waitFor(() => stream.pingIds.length >= 2, 6000, 'two pings');
    assert.deepEqual(stream.pingIds.slice(0, 2), [stream.pingIds[0], stream.pingIds[0] + 1]);
    stream.holdPongs = true;
    await stream.waitForConnections(2, 8000);
  });
});

describe('soniox final identity comes from the response sequence and the token position', () => {
  // catches: identity from the text
  it('gives distinct indexes to distinct sequence and token positions and the same index to the same position', () => {
    assert.notDeepEqual(sonioxFinalIndex(1, 0), sonioxFinalIndex(1, 1));
    assert.notDeepEqual(sonioxFinalIndex(1, 0), sonioxFinalIndex(2, 0));
    assert.deepEqual(sonioxFinalIndex(3, 2), sonioxFinalIndex(3, 2));
  });
});
