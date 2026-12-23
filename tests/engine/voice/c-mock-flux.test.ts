import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { FluxMock, type FluxMockOptions } from './mock-vendors/flux.ts';
import { connectClient, connectOrRefusal, jsonMessages, sendText, waitForClose, waitForJson } from './mock-vendors/client-helpers.ts';

const AUTH = { authorization: 'Token test-deepgram-key' };
const mocks: FluxMock[] = [];

async function start(options: FluxMockOptions = {}): Promise<FluxMock> {
  const mock = new FluxMock(options);
  await mock.listen();
  mocks.push(mock);
  return mock;
}

function query(changes: Record<string, string | null> = {}): string {
  const params = new URLSearchParams();
  const merged: Record<string, string | null> = { model: 'flux-general-en', encoding: 'linear16', sample_rate: '48000', eot_threshold: '0.7', eot_timeout_ms: '5000', ...changes };
  for (const [name, value] of Object.entries(merged)) if (value !== null) params.set(name, value);
  return params.toString();
}

async function outcome(mock: FluxMock, changes: Record<string, string | null> = {}): Promise<string> {
  const { connected } = await connectOrRefusal(`${mock.endpoint}?${query(changes)}`, AUTH);
  assert.ok(connected);
  return String((await waitForJson(connected.tape, () => true)).type);
}

afterEach(async () => {
  while (mocks.length > 0) await mocks.pop()!.close();
});

describe('flux mock refuses what the real service refuses', () => {
  it('accepts the planned query and announces the connection', async () => {
    const mock = await start();
    assert.equal(await outcome(mock), 'Connected');
    assert.deepEqual(mock.refusals, []);
    assert.equal(mock.sessions[0].eagerEnabled, false);
  });

  it('refuses a connection without the token and the old path', async () => {
    const mock = await start();
    assert.match(String((await connectOrRefusal(`${mock.endpoint}?${query()}`, {})).refusal), /401/);
    assert.match(String((await connectOrRefusal(`${mock.url}/v1/listen?${query()}`, AUTH)).refusal), /404/);
  });

  for (const [label, changes] of [
    ['an unsupported sample rate', { sample_rate: '12345' }],
    ['an unknown model', { model: 'nova-3' }],
    ['a threshold below the range', { eot_threshold: '0.4' }],
    ['a timeout above the range', { eot_timeout_ms: '90000' }],
    ['an eager threshold above the end-of-turn threshold', { eager_eot_threshold: '0.8' }],
    ['a parameter outside the profile', { punctuate: 'true' }],
  ] as [string, Record<string, string | null>][]) {
    it(`refuses ${label}`, async () => {
      const mock = await start();
      assert.equal(await outcome(mock, changes), 'Error');
      assert.ok(mock.refusals.length >= 1);
    });
  }
});

describe('flux mock control messages', () => {
  it('refuses a KeepAlive message and closes the connection', async () => {
    const mock = await start();
    const client = await connectClient(`${mock.endpoint}?${query()}`, AUTH);
    sendText(client.peer, { type: 'KeepAlive' });
    await waitForClose(client.tape);
    assert.deepEqual(mock.refusalCodes(), ['keepalive_message']);
  });

  it('ends an open turn on ForceEndTurn with a manual trigger', async () => {
    const mock = await start();
    const client = await connectClient(`${mock.endpoint}?${query()}`, AUTH);
    const session = await mock.waitForSession(1);
    session.update('hello there');
    sendText(client.peer, { type: 'ForceEndTurn' });
    const end = await waitForJson(client.tape, (m) => m.event === 'EndOfTurn');
    assert.equal(end.trigger, 'manual');
    assert.equal(end.transcript, 'hello there');
  });

  it('closes on CloseStream without an end of turn for an open turn', async () => {
    const mock = await start();
    const client = await connectClient(`${mock.endpoint}?${query()}`, AUTH);
    const session = await mock.waitForSession(1);
    session.update('unfinished words');
    sendText(client.peer, { type: 'CloseStream' });
    await waitForClose(client.tape);
    assert.equal(jsonMessages(client.tape).some((m) => m.event === 'EndOfTurn'), false);
  });

  it('counts protocol pings from the client and closes an inactive client', async () => {
    const mock = await start({ inactivityMs: 150 });
    const client = await connectClient(`${mock.endpoint}?${query()}`, AUTH);
    client.peer.ping();
    await waitForClose(client.tape);
    assert.equal(mock.sessions[0].pings, 1);
    assert.equal(mock.sessions[0].inactivityClosed, true);
  });
});
