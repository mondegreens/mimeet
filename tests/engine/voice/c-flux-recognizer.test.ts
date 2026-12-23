import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { committedTexts, fluxUrlOf, openFluxRecognizer, type FluxOptions, type RecognizerRig } from './fixtures/engine-shapes.ts';
import { makeTempDir, quietFor, removeDir, waitFor } from './fixtures/wait.ts';
import { FluxMock, type FluxMockOptions, type FluxSession } from './mock-vendors/flux.ts';

const cleanups: (() => Promise<void> | void)[] = [];

type Opened = { mock: FluxMock; rig: RecognizerRig; session: FluxSession };

async function open(mockOptions: FluxMockOptions = {}, options: Partial<FluxOptions> = {}): Promise<Opened> {
  const mock = new FluxMock(mockOptions);
  await mock.listen();
  const dir = makeTempDir('voiceflux');
  const rig = openFluxRecognizer(dir, { url: mock.endpoint, rate: 48000, ...options });
  cleanups.push(async () => { rig.close(); await mock.close(); removeDir(dir); });
  await rig.start();
  const session = await mock.waitForSession(1);
  return { mock, rig, session };
}

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

describe('flux session is opened with exactly the planned query', () => {
  // catches: eager end-of-turn threshold set
  it('names the model, encoding, rate and thresholds and no eager threshold', () => {
    const url = fluxUrlOf({ url: 'wss://example.test/v2/listen', rate: 48000 });
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      model: 'flux-general-en', encoding: 'linear16', sample_rate: '48000', eot_threshold: '0.7', eot_timeout_ms: '5000',
    });
    assert.equal(url.pathname, '/v2/listen');
  });

  it('uses the multilingual model when asked and the view rate', () => {
    const url = fluxUrlOf({ url: 'wss://example.test/v2/listen', rate: 16000, multilingual: true });
    assert.equal(url.searchParams.get('model'), 'flux-general-multi');
    assert.equal(url.searchParams.get('sample_rate'), '16000');
  });

  it('is accepted by a service that refuses everything outside the profile', async () => {
    const { mock, session } = await open();
    assert.deepEqual(mock.refusals, []);
    assert.equal(session.eagerEnabled, false);
    assert.equal(session.rate, 48000);
  });
});

describe('flux turns become committed text', () => {
  // catches: an update is committed
  it('commits only at the end of a turn', async () => {
    const { rig, session } = await open();
    session.update('hello wor');
    session.update('hello world');
    session.endTurn('hello world');
    await rig.tape.waitForCount('committed', 1, 3000);
    assert.deepEqual(committedTexts(rig.tape), ['hello world']);
  });
});

describe('flux drain closes only after the turn has ended', () => {
  // catches: close the stream first, which ends no turn
  it('forces the open turn to end, waits for it, then closes and reports drained', async () => {
    const { mock, rig, session } = await open({ holdForcedEnd: true });
    session.update('last words of the call');
    await waitFor(() => rig.tape.count('partial') >= 1, 3000, 'the open turn at the recognizer');
    const draining = rig.drain();
    await session.waitForControl('ForceEndTurn');
    await quietFor(300);
    assert.deepEqual(session.controls, ['ForceEndTurn']);
    session.forcedEnd();
    await draining;
    await waitFor(() => session.closedCode !== null, 3000, 'the connection to close');
    assert.deepEqual(session.controls, ['ForceEndTurn', 'CloseStream']);
    assert.deepEqual(committedTexts(rig.tape), ['last words of the call']);
    assert.equal(rig.tape.count('drained'), 1);
    assert.deepEqual(mock.refusals, []);
  });

  // catches: the turn opened by buffered audio at close is lost
  it('commits the turn that buffered audio opens at close from its last update, then reports drained', async () => {
    const { rig, session } = await open({ closeUpdate: 'buffered tail words' });
    await rig.drain();
    assert.deepEqual(session.controls, ['CloseStream']);
    assert.deepEqual(committedTexts(rig.tape), ['buffered tail words']);
    assert.ok(rig.tape.orderOf('committed', () => true) < rig.tape.orderOf('drained', () => true));
  });

  it('closes at once when no turn is open', async () => {
    const { rig, session } = await open();
    await rig.drain();
    assert.deepEqual(session.controls, ['CloseStream']);
  });

  // catches: keepalive sent as a JSON message
  it('never sends a keepalive message, which the service refuses', async () => {
    const { mock, rig, session } = await open();
    await rig.pump(9600);
    await session.waitForAudio(2);
    assert.equal(mock.refusalCodes().includes('keepalive_message'), false);
  });
});
