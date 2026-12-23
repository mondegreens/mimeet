import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { DialogueServer, type DialogueMockOptions } from './mock-vendors/dialogue.ts';
import { DialogueHttpMock } from './mock-vendors/dialogue-http.ts';
import { connectClient, connectOrRefusal, jsonMessages, sendText, waitForClose, waitForJson } from './mock-vendors/client-helpers.ts';
import { matchesPattern } from './fixtures/audio.ts';
import { waitFor } from './fixtures/wait.ts';

const KEY = { 'xi-api-key': 'test-elevenlabs-key' };
const QUERY = 'model_id=eleven_v4_turbo&output_format=pcm_48000&language_code=en';
const VOICE = 'voice-a';
const servers: DialogueServer[] = [];
const https: DialogueHttpMock[] = [];

async function start(options: DialogueMockOptions = {}): Promise<DialogueServer> {
  const server = new DialogueServer(options);
  await server.listen();
  servers.push(server);
  return server;
}

function first(contextId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { context_id: contextId, voices: [VOICE], voice_settings: { stability: 0.5, similarity: 0.75 }, inputs: [{ text: 'Hello there.', voice_id: VOICE }], ...extra };
}

async function open(server: DialogueServer, query = QUERY) {
  return connectClient(`${server.endpoint}/v1/text-to-dialogue/multi-stream-input?${query}`, KEY);
}

async function expectError(server: DialogueServer, messages: Record<string, unknown>[], code: string): Promise<void> {
  const { peer, tape } = await open(server);
  for (const message of messages) sendText(peer, message);
  const error = await waitForJson(tape, (m) => typeof m.code === 'string');
  assert.equal(error.code, code);
  for (const field of ['message', 'error', 'code', 'param']) assert.ok(field in error, `the error carries ${field}`);
  const closed = await waitForClose(tape);
  assert.ok(closed.code > 0);
  assert.ok(server.mock.refusals.some((refusal) => refusal.code === code));
}

function audioBytes(tape: { messages: { data: Buffer; binary: boolean }[] }, contextId: string): Buffer[] {
  return jsonMessages(tape as never).filter((m) => m.context_id === contextId && typeof m.audio === 'string').map((m) => Buffer.from(m.audio as string, 'base64'));
}

afterEach(async () => {
  while (servers.length > 0) await servers.pop()!.close();
  while (https.length > 0) await https.pop()!.close();
});

describe('dialogue mock refuses what the real service refuses at connect', () => {
  it('accepts exactly the documented query and key', async () => {
    const server = await start();
    const { connected } = await connectOrRefusal(`${server.endpoint}/v1/text-to-dialogue/multi-stream-input?${QUERY}`, KEY);
    assert.ok(connected);
    assert.deepEqual(server.mock.refusals, []);
  });

  for (const [label, query, headers, status] of [
    ['a missing key', QUERY, {}, /401/],
    ['a model outside the eleven_v3 and eleven_v4 prefixes', 'model_id=eleven_flash_v2_5&output_format=pcm_48000', KEY, /400/],
    ['an unlisted query parameter', `${QUERY}&speed=1.0`, KEY, /400/],
    ['an output format that is not PCM', 'model_id=eleven_v4_turbo&output_format=mp3_44100_128', KEY, /400/],
    ['a language the model does not list', 'model_id=eleven_v4_turbo&output_format=pcm_48000&language_code=ny', KEY, /400/],
  ] as [string, string, Record<string, string>, RegExp][]) {
    it(`refuses ${label}`, async () => {
      const server = await start();
      const { refusal } = await connectOrRefusal(`${server.endpoint}/v1/text-to-dialogue/multi-stream-input?${query}`, headers);
      assert.match(String(refusal), status);
    });
  }

  it('refuses a model that the variant under test does not accept', async () => {
    const server = await start({ acceptModels: ['eleven_v3'] });
    const { refusal } = await connectOrRefusal(`${server.endpoint}/v1/text-to-dialogue/multi-stream-input?${QUERY}`, KEY);
    assert.match(String(refusal), /400/);
  });
});

describe('dialogue mock refuses every message the real schema refuses, then closes the whole connection', () => {
  const cases: [string, Record<string, unknown>[], string][] = [
    ['a speed field in the voice settings', [first('c1', { voice_settings: { stability: 0.5, speed: 1 } })], 'unknown_field'],
    ['a previous_text field', [first('c1', { previous_text: 'hi' })], 'unknown_field'],
    ['voices in a later message', [first('c1'), { context_id: 'c1', voices: [VOICE], inputs: [{ text: 'x', voice_id: VOICE }] }], 'first_message_only'],
    ['voice settings in a later message', [first('c1'), { context_id: 'c1', voice_settings: { stability: 1 } }], 'first_message_only'],
    ['an input voice that was never registered', [first('c1', { inputs: [{ text: 'x', voice_id: 'voice-b' }] })], 'voice_not_registered'],
    ['a pronunciation locator without a version', [first('c1', { pronunciation_dictionary_locators: [{ pronunciation_dictionary_id: 'd1' }] })], 'locator_incomplete'],
    ['an input field outside the schema', [first('c1', { inputs: [{ text: 'x', voice_id: VOICE, speed: 1 }] })], 'unknown_field'],
    ['a voice given as an object, not its id', [{ context_id: 'c1', voices: [{ voice_id: VOICE }], inputs: [{ text: 'x', voice_id: VOICE }] }], 'validation_error'],
    ['a first message without voices', [{ context_id: 'c1', inputs: [{ text: 'x', voice_id: VOICE }] }], 'voices_required'],
    ['a message without a context id', [{ inputs: [{ text: 'x', voice_id: VOICE }] }], 'context_id_required'],
    ['a flush that is not a boolean', [first('c1'), { context_id: 'c1', flush: 'yes' }], 'not_boolean'],
  ];
  for (const [label, messages, code] of cases) it(`refuses ${label}`, async () => { await expectError(await start(), messages, code); });

  it('refuses a sixth simultaneous context on one connection and fails every context on it', async () => {
    const server = await start();
    const { peer, tape } = await open(server);
    for (let i = 1; i <= 5; i++) sendText(peer, first(`c${i}`));
    sendText(peer, first('c6'));
    const error = await waitForJson(tape, (m) => typeof m.code === 'string');
    assert.equal(error.code, 'too_many_contexts');
    await waitForClose(tape);
    assert.equal(server.mock.peakOpenContexts(), 5);
  });

  it('refuses text for a context that was already closed', async () => {
    const server = await start();
    const { peer, tape } = await open(server);
    sendText(peer, first('c1'));
    sendText(peer, { context_id: 'c1', close_context: true });
    await waitForJson(tape, (m) => m.is_final === true);
    sendText(peer, { context_id: 'c1', inputs: [{ text: 'late', voice_id: VOICE }] });
    const error = await waitForJson(tape, (m) => typeof m.code === 'string');
    assert.equal(error.code, 'context_closed');
  });
});

describe('dialogue mock behaves like the service on the wire', () => {
  it('fragments audio at arbitrary byte boundaries and the fragments rebuild the exact frames', async () => {
    const server = await start({ framesPerChar: 100 });
    const { peer, tape } = await open(server);
    sendText(peer, first('c1'));
    sendText(peer, { context_id: 'c1', close_context: true });
    await waitForJson(tape, (m) => m.is_final === true);
    const parts = audioBytes(tape, 'c1');
    assert.ok(parts.some((part) => part.length % 2 === 1), 'at least one fragment ends inside a frame');
    const whole = Buffer.concat(parts);
    assert.equal(whole.length, 'Hello there.'.length * 100 * 2);
    assert.ok(matchesPattern(whole, 0, 2));
  });

  it('sends the end-of-turn marker before the last audio and the final marker last', async () => {
    const server = await start({ framesPerChar: 100 });
    const { peer, tape } = await open(server);
    sendText(peer, first('c1'));
    sendText(peer, { context_id: 'c1', close_context: true });
    await waitForJson(tape, (m) => m.is_final === true);
    const order = jsonMessages(tape).filter((m) => m.context_id === 'c1').map((m) => (typeof m.audio === 'string' ? 'audio' : m.is_final_audio_for_turn === true ? 'turn' : m.is_final === true ? 'final' : 'other'));
    assert.equal(order[order.length - 1], 'final');
    assert.ok(order.indexOf('turn') < order.lastIndexOf('audio'), 'audio is still arriving after the turn marker');
  });

  it('answers a flush with audio for the pending text and keeps the context open', async () => {
    const server = await start();
    const { peer, tape } = await open(server);
    sendText(peer, first('c1'));
    sendText(peer, { context_id: 'c1', flush: true });
    await waitForJson(tape, (m) => typeof m.audio === 'string');
    assert.equal(server.mock.allContexts()[0].flushes, 1);
    assert.equal(server.mock.allContexts()[0].finalSent, false);
  });

  it('flushes, closes and finishes a context that stays idle, and keep_alive resets the idle clock', async () => {
    const server = await start({ contextIdleMs: 250 });
    const { peer, tape } = await open(server);
    sendText(peer, first('idle'));
    sendText(peer, first('kept', { inputs: [{ text: 'Stay.', voice_id: VOICE }] }));
    const keep = setInterval(() => sendText(peer, { context_id: 'kept', keep_alive: true }), 80);
    try {
      await waitForJson(tape, (m) => m.is_final === true && m.context_id === 'idle', 3000);
      assert.equal(server.mock.allContexts().find((c) => c.id === 'idle')!.idleClosed, true);
      await waitFor(() => server.mock.allContexts().find((c) => c.id === 'kept')!.keepAlives >= 8, 3000, 'eight keep-alives');
      assert.equal(server.mock.allContexts().find((c) => c.id === 'kept')!.finalSent, false);
    } finally { clearInterval(keep); }
  });

  it('closes the whole connection after a service error and fails every context on it', async () => {
    const server = await start();
    server.mock.failNext({ code: 'quota_exceeded', afterAudioMessages: 0 });
    const { peer, tape } = await open(server);
    sendText(peer, first('c1'));
    sendText(peer, first('c2'));
    sendText(peer, { context_id: 'c1', flush: true });
    const error = await waitForJson(tape, (m) => m.code === 'quota_exceeded');
    assert.equal(error.error, 'service_error');
    await waitForClose(tape);
    assert.ok(server.mock.allContexts().every((context) => context.failed));
  });

  it('holds audio while asked to and delivers it afterwards in order', async () => {
    const server = await start({ framesPerChar: 50 });
    const release = server.mock.holdAudio();
    const { peer, tape } = await open(server);
    sendText(peer, first('c1'));
    sendText(peer, { context_id: 'c1', close_context: true });
    await waitFor(() => server.mock.allContexts().some((context) => context.closeRequested), 3000, 'the close to arrive');
    assert.equal(audioBytes(tape, 'c1').length, 0);
    release();
    await waitForJson(tape, (m) => m.is_final === true);
    assert.ok(matchesPattern(Buffer.concat(audioBytes(tape, 'c1')), 0, 2));
  });

  it('serves the in-memory socket with the same refusals as the real one', async () => {
    const server = await start();
    const socket = server.mock.connect(`ws://memory/v1/text-to-dialogue/multi-stream-input?${QUERY}`, KEY);
    const seen: string[] = [];
    socket.on('message', (data: Buffer) => seen.push(data.toString('utf8')));
    await new Promise<void>((resolve) => socket.once('open', () => resolve()));
    socket.send(JSON.stringify(first('c1', { voice_settings: { speed: 1 } })));
    await waitFor(() => seen.some((text) => text.includes('unknown_field')), 3000, 'the error message');
    assert.ok(server.mock.refusals.some((refusal) => refusal.code === 'unknown_field'));
  });
});

describe('http dialogue mock refuses what the real route refuses', () => {
  async function startHttp(): Promise<DialogueHttpMock> {
    const mock = new DialogueHttpMock();
    await mock.listen();
    https.push(mock);
    return mock;
  }

  async function post(mock: DialogueHttpMock, body: unknown, query = 'output_format=pcm_48000', headers: Record<string, string> = { 'xi-api-key': 'test-elevenlabs-key' }) {
    return fetch(`${mock.endpoint}/v1/text-to-dialogue/stream?${query}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  }

  const valid = { model_id: 'eleven_v3', inputs: [{ text: 'Hello.', voice_id: VOICE }] };

  it('streams exact frames for a valid sealed input', async () => {
    const mock = await startHttp();
    const response = await post(mock, valid);
    assert.equal(response.status, 200);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(bytes.length, 'Hello.'.length * 480 * 2);
    assert.ok(matchesPattern(bytes, 0, 2));
  });

  for (const [label, body, query, headers] of [
    ['a speed field', { ...valid, speed: 1 }, 'output_format=pcm_48000', undefined],
    ['voice settings', { ...valid, voice_settings: { stability: 1 } }, 'output_format=pcm_48000', undefined],
    ['a context id', { ...valid, context_id: 'c1' }, 'output_format=pcm_48000', undefined],
    ['a previous_text over 100 characters', { ...valid, previous_text: 'x'.repeat(101) }, 'output_format=pcm_48000', undefined],
    ['four request ids', { ...valid, previous_request_ids: ['a', 'b', 'c', 'd'] }, 'output_format=pcm_48000', undefined],
    ['four locators', { ...valid, pronunciation_dictionary_locators: [1, 2, 3, 4].map((n) => ({ pronunciation_dictionary_id: `d${n}`, version_id: 'v' })) }, 'output_format=pcm_48000', undefined],
    ['a locator without a version', { ...valid, pronunciation_dictionary_locators: [{ pronunciation_dictionary_id: 'd1' }] }, 'output_format=pcm_48000', undefined],
    ['text above the five thousand character request limit', { ...valid, inputs: [{ text: 'x'.repeat(5001), voice_id: VOICE }] }, 'output_format=pcm_48000', undefined],
    ['an input field outside the schema', { ...valid, inputs: [{ text: 'x', voice_id: VOICE, new_turn: true }] }, 'output_format=pcm_48000', undefined],
    ['no output format', valid, '', undefined],
    ['a missing key', valid, 'output_format=pcm_48000', {}],
  ] as [string, unknown, string, Record<string, string> | undefined][]) {
    it(`refuses ${label}`, async () => {
      const mock = await startHttp();
      const response = await post(mock, body, query, headers);
      assert.ok(response.status === 400 || response.status === 401, `status ${response.status}`);
      assert.equal(mock.accepted().length, 0);
    });
  }

  it('records a request above the reliable two thousand characters as accepted so a splitter can be asserted on', async () => {
    const mock = await startHttp();
    const response = await post(mock, { ...valid, inputs: [{ text: 'x'.repeat(2500), voice_id: VOICE }] });
    assert.equal(response.status, 200);
    assert.ok(mock.accepted()[0].text.length > 2000);
  });
});
