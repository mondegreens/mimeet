import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { ScribeMock, type ScribeMockOptions } from './mock-vendors/scribe.ts';
import { waitFor } from './fixtures/wait.ts';
import { connectClient, connectOrRefusal, jsonMessages, sendText, waitForClose, waitForJson } from './mock-vendors/client-helpers.ts';

const KEY = { 'xi-api-key': 'test-elevenlabs-key' };
const PROFILE: Record<string, string> = {
  model_id: 'scribe_v3_live', audio_format: 'pcm_48000', commit_strategy: 'turn_prediction', end_of_turn_threshold: '0.9',
  vad_silence_threshold_secs: '1.5', include_timestamps: 'true', include_language_detection: 'true', diarize: 'true', multilang_mode: 'true',
};
const mocks: ScribeMock[] = [];

async function start(options: ScribeMockOptions = {}): Promise<ScribeMock> {
  const mock = new ScribeMock(options);
  await mock.listen();
  mocks.push(mock);
  return mock;
}

function queryOf(changes: Record<string, string | null>, extra: [string, string][] = []): string {
  const params = new URLSearchParams();
  const merged: Record<string, string | null> = { ...PROFILE, ...changes };
  for (const [name, value] of Object.entries(merged)) if (value !== null) params.set(name, value);
  for (const [name, value] of extra) params.append(name, value);
  return params.toString();
}

async function outcome(mock: ScribeMock, query: string): Promise<string> {
  const { connected } = await connectOrRefusal(`${mock.endpoint}?${query}`, KEY);
  assert.ok(connected, 'the upgrade itself is accepted for a valid key');
  const first = await waitForJson(connected.tape, () => true);
  return String(first.message_type);
}

function chunk(rate: number, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ message_type: 'input_audio_chunk', audio_base_64: Buffer.alloc(rate / 10 * 2).toString('base64'), commit: false, sample_rate: rate, ...extra });
}

afterEach(async () => {
  while (mocks.length > 0) await mocks.pop()!.close();
});

describe('scribe mock refuses what the real service refuses', () => {
  it('accepts exactly the planned query profile', async () => {
    const mock = await start();
    assert.equal(await outcome(mock, queryOf({})), 'session_started');
    assert.deepEqual(mock.refusals, []);
  });

  it('refuses a connection without the key', async () => {
    const mock = await start();
    const { refusal } = await connectOrRefusal(`${mock.endpoint}?${queryOf({})}`, {});
    assert.match(String(refusal), /401/);
  });

  for (const [label, changes] of [
    ['turn_prediction with the older model', { model_id: 'scribe_v2_realtime', multilang_mode: null }],
    ['an unknown model id', { model_id: 'scribe_v9' }],
    ['an unsupported audio format', { audio_format: 'pcm_12345' }],
    ['an end-of-turn threshold below the range', { end_of_turn_threshold: '0.6' }],
    ['an end-of-turn threshold above the range', { end_of_turn_threshold: '0.96' }],
    ['a silence threshold below the range', { vad_silence_threshold_secs: '0.1' }],
    ['a silence threshold above the range', { vad_silence_threshold_secs: '3.5' }],
    ['a tuning parameter with the manual strategy', { commit_strategy: 'manual' }],
    ['a tuning parameter with no strategy', { commit_strategy: null }],
    ['multilingual mode on the older model', { model_id: 'scribe_v2_realtime', commit_strategy: 'manual', end_of_turn_threshold: null, vad_silence_threshold_secs: null }],
    ['an eager threshold above the end-of-turn threshold', { eager_end_of_turn_threshold: '0.93' }],
  ] as [string, Record<string, string | null>][]) {
    it(`refuses ${label}`, async () => {
      const mock = await start();
      const type = await outcome(mock, queryOf(changes));
      assert.equal(type, 'invalid_request');
      assert.ok(mock.refusals.length >= 1);
    });
  }

  it('refuses a parameter outside the planned profile', async () => {
    const mock = await start();
    for (const name of ['filter_background_audio', 'transcript_edit', 'entity_redaction', 'no_verbatim', 'eager_end_of_turn_threshold']) {
      assert.equal(await outcome(mock, queryOf({ [name]: name === 'eager_end_of_turn_threshold' ? '0.8' : 'true' })), 'invalid_request', name);
    }
  });

  it('refuses the background filter together with timestamps even when parameters beyond the profile are allowed', async () => {
    const mock = await start({ strictProfile: false });
    assert.equal(await outcome(mock, queryOf({ filter_background_audio: 'true' })), 'invalid_request');
  });

  it('refuses 101 keyterms and over 1000 characters of keyterms, accepts the limits', async () => {
    const mock = await start();
    const many: [string, string][] = Array.from({ length: 101 }, (_, i) => ['keyterms', `t${i}`]);
    assert.equal(await outcome(mock, queryOf({}, many)), 'invalid_request');
    assert.equal(await outcome(mock, queryOf({}, [['keyterms', 'x'.repeat(1001)]])), 'invalid_request');
    const exactly: [string, string][] = Array.from({ length: 100 }, (_, i) => ['keyterms', `k${String(i).padStart(2, '0')}`]);
    assert.equal(await outcome(mock, queryOf({}, exactly)), 'session_started');
  });
});

describe('scribe mock refuses malformed chunks', () => {
  async function open(options: ScribeMockOptions = {}): Promise<{ mock: ScribeMock; client: Awaited<ReturnType<typeof connectClient>> }> {
    const mock = await start(options);
    const client = await connectClient(`${mock.endpoint}?${queryOf({})}`, KEY);
    await waitForJson(client.tape, (m) => m.message_type === 'session_started');
    return { mock, client };
  }

  it('refuses a sample rate that disagrees with the session format', async () => {
    const { client } = await open();
    sendText(client.peer, chunk(16000));
    assert.equal((await waitForJson(client.tape, (m) => m.message_type === 'input_error')).message_type, 'input_error');
  });

  it('refuses previous_text after the first chunk and accepts it on the first', async () => {
    const { mock, client } = await open();
    sendText(client.peer, chunk(48000, { previous_text: 'hello' }));
    sendText(client.peer, chunk(48000));
    sendText(client.peer, chunk(48000, { previous_text: 'again' }));
    await waitForJson(client.tape, (m) => m.message_type === 'invalid_request');
    assert.equal(mock.sessions[0].chunks.length, 2);
    assert.equal(mock.sessions[0].chunks[0].previousText, 'hello');
  });

  it('takes a keyterm change mid-session as the service does, and refuses one over its limits without closing', async () => {
    const { mock, client } = await open();
    sendText(client.peer, JSON.stringify({ message_type: 'update_keyterms', keyterms: ['Grant', 'Tami'] }));
    assert.equal((await waitForJson(client.tape, (m) => m.message_type === 'keyterms_updated')).keyterm_count, 2);
    assert.deepEqual(mock.sessions[0].keyterms, ['Grant', 'Tami']);
    sendText(client.peer, JSON.stringify({ message_type: 'update_keyterms', keyterms: Array.from({ length: 101 }, (_, i) => `t${i}`) }));
    assert.equal((await waitForJson(client.tape, (m) => m.message_type === 'keyterms_update_rejected')).reason, 'too_many_terms');
    sendText(client.peer, chunk(48000));
    await waitFor(() => mock.sessions[0].chunks.length === 1, 3000, 'a chunk after the refused change');
    assert.deepEqual(mock.sessions[0].keyterms, ['Grant', 'Tami']);
  });

  it('refuses a chunk with no commit field and a chunk with an unknown field', async () => {
    const first = await open();
    sendText(first.client.peer, JSON.stringify({ message_type: 'input_audio_chunk', audio_base_64: '', sample_rate: 48000 }));
    await waitForJson(first.client.tape, (m) => m.message_type === 'invalid_request');
    const second = await open();
    sendText(second.client.peer, chunk(48000, { speed: 1 }));
    await waitForJson(second.client.tape, (m) => m.message_type === 'invalid_request');
  });
});

describe('scribe mock commit behaviour', () => {
  async function monologue(options: ScribeMockOptions): Promise<{ mock: ScribeMock; client: Awaited<ReturnType<typeof connectClient>> }> {
    const mock = await start(options);
    const client = await connectClient(`${mock.endpoint}?${queryOf({})}`, KEY);
    await waitForJson(client.tape, (m) => m.message_type === 'session_started');
    const session = await mock.waitForSession(1);
    session.partial('long open sentence');
    sendText(client.peer, chunk(48000));
    sendText(client.peer, JSON.stringify({ message_type: 'input_audio_chunk', audio_base_64: '', commit: true, sample_rate: 48000 }));
    await session.waitForCommitChunks(1);
    return { mock, client };
  }

  it('accepts a safeguard commit and answers with a committed transcript', async () => {
    const { client } = await monologue({ safeguard: 'accept' });
    const committed = await waitForJson(client.tape, (m) => m.message_type === 'committed_transcript');
    assert.equal(committed.text, 'long open sentence');
  });

  it('ignores a safeguard commit without any reply', async () => {
    const { mock, client } = await monologue({ safeguard: 'ignore' });
    sendText(client.peer, chunk(48000));
    await mock.sessions[0].waitForChunks(3);
    mock.sessions[0].errorEvent('barrier', 'end of observation');
    await waitForJson(client.tape, (m) => m.message_type === 'barrier');
    assert.equal(jsonMessages(client.tape).some((m) => m.message_type === 'committed_transcript'), false);
  });

  it('refuses a safeguard commit with an invalid request event and keeps the connection', async () => {
    const { mock, client } = await monologue({ safeguard: 'refuse_invalid_request' });
    await waitForJson(client.tape, (m) => m.message_type === 'invalid_request');
    assert.equal(mock.sessions[0].peer.readyState, 1);
  });

  it('answers a throttled commit with the event and closes the connection', async () => {
    const { mock, client } = await monologue({ safeguard: 'refuse_throttled' });
    assert.ok(await waitForJson(client.tape, (m) => m.message_type === 'commit_throttled'));
    await waitFor(() => mock.sessions[0].closedCode !== null, 3000, 'the closed connection');
  });

  it('commits by itself after the server auto-commit audio length without any client commit', async () => {
    const mock = await start({ autoCommitAudioSeconds: 1 });
    const client = await connectClient(`${mock.endpoint}?${queryOf({})}`, KEY);
    const session = await mock.waitForSession(1);
    session.partial('words in progress');
    for (let i = 0; i < 10; i++) sendText(client.peer, chunk(48000));
    const committed = await waitForJson(client.tape, (m) => m.message_type === 'committed_transcript');
    assert.equal(committed.text, 'words in progress');
    assert.equal(session.serverCommits[0].autoInitiated, true);
  });

  it('closes a session that sends nothing for the inactivity limit', async () => {
    const mock = await start({ inactivityMs: 120 });
    const client = await connectClient(`${mock.endpoint}?${queryOf({})}`, KEY);
    await waitForClose(client.tape);
    assert.equal(mock.sessions[0].inactivityClosed, true);
  });

  it('numbers committed segments under diarization and delivers metadata in commit order', async () => {
    const mock = await start();
    const client = await connectClient(`${mock.endpoint}?${queryOf({})}`, KEY);
    const session = await mock.waitForSession(1);
    assert.equal(session.commit('one'), 0);
    assert.equal(session.commit('two'), 1);
    await waitForJson(client.tape, (m) => m.text === 'two');
    const committed = jsonMessages(client.tape).filter((m) => m.message_type === 'committed_transcript');
    assert.deepEqual(committed.map((m) => m.segment_index), [0, 1]);
  });
});
