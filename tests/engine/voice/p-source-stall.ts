// When a recognition session is taken for deaf, and what the person is told of it (mock Scribe). Failures a person would see
// or hear: the session is thrown away the moment somebody speaks after a quiet minute, a red sign for a service that is well, a sign
// that stays for the rest of the call after recognition is back, and a session that really is deaf kept for ever.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { makeSourceRef } from './fixtures/pcm.ts';
import { CALL_ID, CAPTURE_INSTANCE, withRig, type Rig } from './fixtures/rig.ts';
import { waitFor } from './fixtures/wait.ts';

const RATE = 48000;
const DEADLINE_MS = 1200;
/** Real time scaled down: speech without an answer counts after the deadline, once there is a good part of it. */
const SCALED = { source: { progress_deadline_ms: DEADLINE_MS, unanswered_speech_ms: 600, silence_settled_ms: 300, network_deadline_ms: 900 } };
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The other side's audio keeps coming in real time while `body` runs, as it does in a call. */
async function inCall(body: (rig: Rig) => Promise<void>): Promise<void> {
  await withRig({ config: SCALED, capacitySeconds: 60, keys: { soniox: '', deepgram: '' } }, async (rig) => {
    const started = Date.now();
    let tenths = 0;
    const sound = setInterval(() => { while (tenths < Math.floor((Date.now() - started) / 100)) { rig.write('remote', RATE / 10); tenths++; } }, 20);
    try { await body(rig); } finally { clearInterval(sound); }
  });
}
/** Local speech's two messages: speech began (an empty range), and speech of `ms` ended. */
function heard(rig: Rig, ms = 0): void {
  const ref = makeSourceRef({ kind: 'remote', rate: RATE, callId: CALL_ID, captureInstance: CAPTURE_INSTANCE });
  (rig.path as unknown as { local: { emit(event: string, payload: unknown): boolean } }).local
    .emit('vad', { ref, range: { first: 0, end_exclusive: ms * RATE / 1000 }, speech: true });
}
const down = (rig: Rig) => rig.sink.faultReasons('listen').filter((reason) => reason === 'recognizer_down').length;
const recovered = (rig: Rig) => rig.sink.calls.filter((call) => call.method === 'recovered' && call.args[0] === 'listen')
  .flatMap((call) => call.args[1] as string[]);

describe('somebody speaks after a long quiet stretch', () => {
  // catches: the deadline is counted from the last text, so the first sound after a quiet minute is already too late
  it('is heard on the session that was waiting, and nothing is reported', () => inCall(async (rig) => {
    const session = await rig.scribeSession('remote');
    await pause(DEADLINE_MS * 1.5);
    heard(rig);
    await pause(400);
    session.partial('good');
    session.commit('good morning');
    await waitFor(() => rig.sink.finalTexts().includes('good morning'), 3000, 'the phrase after the quiet');
    assert.equal(rig.scribeSessionsOf('remote').length, 1, 'the session was replaced as the person began to speak');
    assert.equal(down(rig), 0);
  }));

  // catches: short sounds are added up for as long as the quiet lasts
  it('keeps the session through rare short sounds in a long quiet stretch', () => inCall(async (rig) => {
    await rig.scribeSession('remote');
    for (let i = 0; i < 7; i++) { heard(rig); await pause(120); heard(rig, 120); await pause(700); }
    assert.equal(rig.scribeSessionsOf('remote').length, 1, 'the session was replaced for sounds that never added up to speech');
  }));

  // catches: any sound counts, so two coughs a while apart look like speech without an answer
  it('keeps the session through short sounds that are no words', () => inCall(async (rig) => {
    await rig.scribeSession('remote');
    for (let i = 0; i < 4; i++) { heard(rig); await pause(100); heard(rig, 100); await pause(600); }
    assert.equal(rig.scribeSessionsOf('remote').length, 1, 'the session was replaced for a few short sounds');
    assert.equal(down(rig), 0);
  }));
});

describe('a session that hears speech and gives no text', () => {
  // catches: speech still going on is not counted, so a deaf session is kept while the person talks on
  it('is replaced while the person is still talking, and nobody is told', () => inCall(async (rig) => {
    await rig.scribeSession('remote');
    heard(rig);
    const second = await rig.scribeSession('remote', 2);
    second.commit('heard now');
    await waitFor(() => rig.sink.finalTexts().includes('heard now'), 3000, 'the phrase on the new session');
    assert.equal(down(rig), 0, 'a red sign for a session replaced at once');
  }));

  // catches: the parts of a talk with pauses are not added up
  it('is replaced when the person speaks with pauses', () => inCall(async (rig) => {
    await rig.scribeSession('remote');
    const talk = (async () => { for (let i = 0; i < 6; i++) { heard(rig); await pause(250); heard(rig, 250); await pause(100); } })();
    await rig.scribeSession('remote', 2);
    await talk;
  }));

  // catches: the reason is never taken back, so the red sign stays for the rest of the call
  it('is reported when the replacement is deaf too, until words come', () => inCall(async (rig) => {
    await rig.scribeSession('remote');
    heard(rig);
    await rig.scribeSession('remote', 2);
    const third = await rig.scribeSession('remote', 3);
    assert.equal(down(rig), 1);
    third.commit('back again');
    await waitFor(() => recovered(rig).includes('recognizer_down'), 3000, 'the reason taken back');
  }));
});

describe('a dropped connection', () => {
  // catches: only words take the reason back, so the sign stays while nobody speaks
  it('is reported, and taken back once the new session has held, with nobody speaking', () => inCall(async (rig) => {
    const first = await rig.scribeSession('remote');
    await first.waitForChunks(3);
    first.drop();
    await waitFor(() => down(rig) === 1, 3000, 'the reason');
    await rig.scribeSession('remote', 2);
    assert.deepEqual(recovered(rig), [], 'taken back before the new session proved itself');
    await waitFor(() => recovered(rig).includes('recognizer_down'), 4000, 'the reason taken back');
  }));
});
