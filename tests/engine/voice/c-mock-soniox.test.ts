import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { SonioxMock, wordTokens, type SonioxMockOptions } from './mock-vendors/soniox.ts';
import { connectClient, connectOrRefusal, jsonMessages, sendText, waitForClose, waitForJson } from './mock-vendors/client-helpers.ts';

const AUTH = { authorization: 'Bearer test-soniox-key' };
const START = {
  model: 'stt-rt-v6', audio_format: 'pcm_s16le', sample_rate: 48000, num_channels: 1, language_hints: ['en'],
  enable_language_identification: true, enable_endpoint_detection: true, max_endpoint_delay_ms: 500, idle_timeout_ms: 3000,
  enable_reconnect: true, client_reference_id: 'call-1:remote',
};
const mocks: SonioxMock[] = [];

async function start(options: SonioxMockOptions = {}): Promise<SonioxMock> {
  const mock = new SonioxMock(options);
  await mock.listen();
  mocks.push(mock);
  return mock;
}

async function begin(mock: SonioxMock, config: Record<string, unknown> = START) {
  const client = await connectClient(mock.endpoint, AUTH);
  sendText(client.peer, config);
  return client;
}

async function startOutcome(mock: SonioxMock, config: Record<string, unknown>): Promise<string> {
  const client = await begin(mock, config);
  const first = await waitForJson(client.tape, () => true);
  return String(first.error_type ?? 'started');
}

afterEach(async () => {
  while (mocks.length > 0) await mocks.pop()!.close();
});

describe('soniox mock refuses what the real service refuses', () => {
  it('accepts the planned start request and sends the reconnect token first', async () => {
    const mock = await start();
    const client = await begin(mock);
    const first = await waitForJson(client.tape, () => true);
    assert.equal(typeof first.reconnect_token, 'string');
    assert.equal(typeof first.reconnect_url, 'string');
    assert.deepEqual(mock.refusals, []);
  });

  it('refuses a connection without credentials', async () => {
    const mock = await start();
    assert.match(String((await connectOrRefusal(mock.endpoint, {})).refusal), /401/);
  });

  it('refuses a connection that carries both credential forms', async () => {
    const mock = await start();
    assert.match(String((await connectOrRefusal(mock.endpoint, AUTH, ['soniox-api-key'])).refusal), /400/);
  });

  for (const [label, change] of [
    ['a key inside the start request', { api_key: 'secret' }],
    ['a removed model', { model: 'stt-rt-v5' }],
    ['raw audio without a sample rate', { sample_rate: undefined }],
    ['raw audio without a channel count', { num_channels: undefined }],
    ['an endpoint delay below the range', { max_endpoint_delay_ms: 100 }],
    ['an endpoint delay above the range', { max_endpoint_delay_ms: 4000 }],
    ['an idle timeout below the range', { idle_timeout_ms: 1000 }],
    ['an idle timeout above the range', { idle_timeout_ms: 30000 }],
    ['a reference id over 256 characters', { client_reference_id: 'r'.repeat(257) }],
    ['a context over 8000 tokens', { context: { text: 'w'.repeat(40000) } }],
    ['a field outside the planned profile', { enable_speaker_diarization: true }],
  ] as [string, Record<string, unknown>][]) {
    it(`refuses ${label}`, async () => {
      const mock = await start();
      assert.equal(await startOutcome(mock, { ...START, ...change }), 'invalid_request');
    });
  }

  it('refuses the eleventh concurrent stream', async () => {
    const mock = await start({ maxConcurrent: 2 });
    await begin(mock);
    await mock.waitForStream(1);
    await begin(mock);
    await mock.waitForStream(2);
    assert.equal(await startOutcome(mock, START), 'max_concurrent_connections_reached');
  });

  it('refuses audio past the stream duration cap', async () => {
    const mock = await start({ maxStreamAudioMs: 1000 });
    const client = await begin(mock);
    await mock.waitForStream(1);
    client.peer.send(Buffer.alloc(48000 * 2 * 2));
    assert.equal((await waitForJson(client.tape, (m) => m.error_type === 'max_duration_reached')).error_code, 413);
  });

  it('refuses a frame over the size limit', async () => {
    const mock = await start();
    const client = await begin(mock);
    await mock.waitForStream(1);
    client.peer.send(Buffer.alloc(2_097_145));
    assert.equal((await waitForJson(client.tape, (m) => m.error_type === 'invalid_request')).error_code, 400);
  });

  it('closes an idle stream with a timeout error', async () => {
    const mock = await start();
    const client = await begin(mock, { ...START, idle_timeout_ms: 3000 });
    const stream = await mock.waitForStream(1);
    assert.equal((await waitForJson(client.tape, (m) => m.error_type === 'request_timeout', 6000)).error_code, 408);
    assert.equal(stream.idleClosed, true);
  });
});

describe('soniox mock request numbering and framing', () => {
  it('counts audio, finalize, keepalive and the ending empty frame but not pings', async () => {
    const mock = await start();
    const client = await begin(mock);
    const stream = await mock.waitForStream(1);
    client.peer.send(Buffer.alloc(960));
    sendText(client.peer, { type: 'ping', id: 1 });
    sendText(client.peer, { type: 'finalize' });
    sendText(client.peer, { type: 'keepalive' });
    await waitForJson(client.tape, (m) => m.type === 'pong');
    await stream.waitForRequests(3);
    assert.deepEqual(stream.messages.map((m) => m.kind), ['audio', 'finalize', 'keepalive']);
    sendText(client.peer, '');
    await waitForJson(client.tape, (m) => m.finished === true);
    assert.equal(stream.requests, 4);
  });

  it('treats an empty binary frame as an empty audio chunk that does not end the stream, and records it as refused', async () => {
    const mock = await start();
    const client = await begin(mock);
    const stream = await mock.waitForStream(1);
    client.peer.send(Buffer.alloc(0));
    client.peer.send(Buffer.alloc(960));
    await stream.waitForRequests(2);
    assert.equal(stream.finished, false);
    assert.deepEqual(mock.refusalCodes(), ['empty_binary_frame']);
  });

  it('answers a response with seq numbers when reconnect is on', async () => {
    const mock = await start();
    const client = await begin(mock);
    const stream = await mock.waitForStream(1);
    stream.emit(wordTokens(['hello'], 0));
    stream.emit(wordTokens(['again'], 300));
    await waitForJson(client.tape, (m) => m.seq === 2);
    assert.deepEqual(jsonMessages(client.tape).filter((m) => m.seq !== undefined).map((m) => m.seq), [1, 2]);
  });
});

describe('soniox mock reconnect rules', () => {
  async function dropped() {
    const mock = await start();
    const client = await begin(mock);
    const stream = await mock.waitForStream(1);
    const hello = await waitForJson(client.tape, (m) => typeof m.reconnect_token === 'string');
    client.peer.send(Buffer.alloc(960));
    client.peer.send(Buffer.alloc(960));
    await stream.waitForRequests(2);
    stream.emit(wordTokens(['one'], 0));
    stream.emit(wordTokens(['two'], 300));
    await waitForJson(client.tape, (m) => m.seq === 2);
    stream.drop();
    await waitForClose(client.tape);
    return { mock, stream, token: String(hello.reconnect_token), url: String(hello.reconnect_url) };
  }

  it('resumes with reconnected, then replays responses after last_seq', async () => {
    const { stream, token, url } = await dropped();
    const second = await connectClient(url, {});
    sendText(second.peer, { type: 'reconnect', reconnect_token: token, last_seq: 1 });
    const reconnected = await waitForJson(second.tape, (m) => m.type === 'reconnected');
    assert.equal(reconnected.last_request, 2);
    assert.notEqual(reconnected.reconnect_token, token);
    await waitForJson(second.tape, (m) => m.seq === 2);
    assert.equal(stream.connections.length, 2);
  });

  it('reports the configured last_request so a test can make the server lag behind', async () => {
    const { stream, token, url } = await dropped();
    stream.reportedLastRequest = 1;
    const second = await connectClient(url, {});
    sendText(second.peer, { type: 'reconnect', reconnect_token: token, last_seq: 2 });
    assert.equal((await waitForJson(second.tape, (m) => m.type === 'reconnected')).last_request, 1);
  });

  it('refuses a stale token after a newer one was issued', async () => {
    const { token, url } = await dropped();
    const second = await connectClient(url, {});
    sendText(second.peer, { type: 'reconnect', reconnect_token: token, last_seq: 2 });
    await waitForJson(second.tape, (m) => m.type === 'reconnected');
    const third = await connectClient(url, {});
    sendText(third.peer, { type: 'reconnect', reconnect_token: token, last_seq: 2 });
    assert.equal((await waitForJson(third.tape, (m) => m.error_type === 'reconnect_failed')).error_code, 400);
  });

  it('refuses a last_seq outside the retained window', async () => {
    const { token, url } = await dropped();
    const second = await connectClient(url, {});
    sendText(second.peer, { type: 'reconnect', reconnect_token: token, last_seq: 99 });
    assert.equal((await waitForJson(second.tape, (m) => m.error_type === 'reconnect_failed')).error_code, 400);
  });

  it('refuses any message sent before reconnected', async () => {
    const { mock, stream, token, url } = await dropped();
    stream.holdReconnected = true;
    const second = await connectClient(url, {});
    sendText(second.peer, { type: 'reconnect', reconnect_token: token, last_seq: 2 });
    second.peer.send(Buffer.alloc(960));
    await waitForClose(second.tape);
    assert.deepEqual(mock.refusalCodes(), ['message_before_reconnected']);
  });

  it('tells the replaced connection it was replaced and records a client 1000 close as a refusal', async () => {
    const mock = await start();
    const first = await begin(mock);
    const stream = await mock.waitForStream(1);
    const hello = await waitForJson(first.tape, (m) => typeof m.reconnect_token === 'string');
    const second = await connectClient(String(hello.reconnect_url), {});
    sendText(second.peer, { type: 'reconnect', reconnect_token: hello.reconnect_token, last_seq: 0 });
    await waitForJson(second.tape, (m) => m.type === 'reconnected');
    await waitForJson(first.tape, (m) => m.error_type === 'connection_replaced');
    second.peer.close(1000);
    await waitForClose(second.tape);
    assert.deepEqual(mock.refusalCodes(), ['client_closed_1000']);
    assert.equal(stream.finished, false);
  });
});
