import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { committedTexts, openSonioxRecognizer, reasonsOf, sonioxFinalIndex, type RecognizerRig, type SonioxOptions } from './fixtures/engine-shapes.ts';
import { field, makeTempDir, removeDir, textOf, waitFor } from './fixtures/wait.ts';
import { END_TOKEN, FIN_TOKEN, SonioxMock, wordTokens, type SonioxMockOptions, type SonioxStream } from './mock-vendors/soniox.ts';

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

  it('uses the rate of the view it was given', async () => {
    const { stream } = await open({}, { rate: 16000 });
    assert.equal(stream.config.sample_rate, 16000);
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
