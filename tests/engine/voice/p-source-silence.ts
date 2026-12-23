import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { makeSourceRef } from './fixtures/pcm.ts';
import { CALL_ID, CAPTURE_INSTANCE, startRig, type Rig, type RigOptions } from './fixtures/rig.ts';
import { slowOpen } from './fixtures/slow-open.ts';
import { waitFor } from './fixtures/wait.ts';

const RATE = 48000;
const RETENTION_MS = 2000;
const SCRIBE_PATH = '/v1/speech-to-text/realtime';
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** The gaps journaled as lost audio. */
const gaps = (rig: Rig) => rig.journal.eventsOfKind('gap').map((event) => event.key).filter((key) => /^gap:.*:retention_exhausted$/.test(key));

/** Real time scaled down: kept audio, the settling of silence and the service's sign of life keep their real proportions. A rig whose other side keeps sending audio in real time, behind a service that opens after `openMs`. */
async function live(openMs: number, options: RigOptions, body: (rig: Rig, link: Awaited<ReturnType<typeof slowOpen>>) => Promise<void>): Promise<void> {
  const link = await slowOpen(openMs);
  const rig = await startRig({ capacitySeconds: 120, ...options, config: {
    speech: { urls: { elevenlabs: link.url(SCRIBE_PATH) } },
    source: { wire_replay_ms: RETENTION_MS, silence_settled_ms: 400, network_deadline_ms: 900 }, ...options.config } });
  link.to(rig.scribe.endpoint);
  const started = Date.now();
  let tenths = 0;
  const talk = setInterval(() => { while (tenths < Math.floor((Date.now() - started) / 100)) { rig.write('remote', RATE / 10); tenths++; } }, 20);
  try { await body(rig, link); } finally { clearInterval(talk); await rig.close(); link.close(); }
}

describe('a quiet stretch and then a dropped connection', () => {
  for (const quietMs of [RETENTION_MS / 2, RETENTION_MS - 300, RETENTION_MS, RETENTION_MS + 300, RETENTION_MS * 2]) {
    for (const openMs of [300, 700]) {
      // catches: the new session starts at the last phrase, whose audio is gone by the time it opens, and is replaced for ever
      it(`hears the next phrase after ${quietMs} ms of quiet with a service that opens in ${openMs} ms`, () => live(openMs, {}, async (rig) => {
        const first = await rig.scribeSession('remote');
        await pause(quietMs);
        first.drop();
        const second = await rig.scribeSession('remote', 2);
        await second.waitForChunks(3);
        await pause(1000);
        assert.equal(rig.scribeSessionsOf('remote').length, 2, 'the replacement was itself replaced');
        // nothing old waits in front of the next phrase: what was sent is the time since the drop, not the quiet before it
        const behindMs = rig.rings.remote!.writeIndex / RATE * 1000 - second.audioSeconds * 1000;
        assert.ok(behindMs >= quietMs - 1000, `the new session was sent ${Math.round(quietMs - behindMs)} ms of finished silence`);
        second.commit('after the quiet');
        await waitFor(() => rig.sink.finalTexts().includes('after the quiet'), 3000, 'the phrase after the quiet');
        assert.deepEqual(gaps(rig), [], 'silence was reported as lost speech');
      }));
    }
  }
});

describe('a service that opens later than the audio is kept', () => {
  // catches: a session that has sent nothing is replaced when its first audio is gone, so none of them ever starts
  it('starts at the oldest kept audio with one gap, and stays', () => live(RETENTION_MS + 1000, {}, async (rig) => {
    const first = await rig.scribeSession('remote');
    await first.waitForChunks(5);
    first.partial('an open phrase');
    await pause(300);
    first.drop();
    const second = await rig.scribeSession('remote', 2);
    await second.waitForChunks(5);
    await pause(1000);
    assert.equal(rig.scribeSessionsOf('remote').length, 2, 'the replacement was itself replaced');
    assert.equal(gaps(rig).length, 2, `one gap for each late start, not ${gaps(rig).join(' ')}`);
    second.commit('heard again');
    await waitFor(() => rig.sink.finalTexts().includes('heard again'), 3000, 'the lane to hear again');
  }));
});

describe('only silence is finished without words', () => {
  // catches: audio with open text counts as silence, so a drop in the middle of a phrase loses its beginning
  it('sends an unfinished phrase again to the replacement', () => live(100, {}, async (rig) => {
    const first = await rig.scribeSession('remote');
    await pause(800);
    first.partial('the beginning of');
    await pause(900);
    first.drop();
    const second = await rig.scribeSession('remote', 2);
    await waitFor(() => second.audioSeconds >= 1.2, 4000, 'the phrase to be sent again');
  }));

  // catches: words local speech heard and the service never answered count as silence
  it('sends again what local speech heard and the service has not answered', () => live(100, {}, async (rig) => {
    const first = await rig.scribeSession('remote');
    await pause(800);
    const ref = makeSourceRef({ kind: 'remote', rate: RATE, callId: CALL_ID, captureInstance: CAPTURE_INSTANCE });
    (rig.path as unknown as { local: { emit(event: string, payload: unknown): boolean } }).local
      .emit('vad', { ref, range: { first: 0, end_exclusive: RATE }, speech: true });
    await pause(900);
    first.drop();
    const second = await rig.scribeSession('remote', 2);
    await waitFor(() => second.audioSeconds >= 1.2, 4000, 'the unanswered words to be sent again');
  }));
});

describe('a glossary that changes while the service is opening', () => {
  // catches: the change is sent only to a session that is already open, and one still opening never gets the names
  it('reaches the session as soon as it is open', () => {
    let terms: string[] = [];
    return live(500, { keyterms: () => terms }, async (rig, link) => {
      rig.write('remote', RATE / 10);
      await link.opening(1);
      terms = ['Grant', 'Tami'];
      rig.path.keytermsChanged();
      const session = await rig.scribeSession('remote');
      assert.equal(session.query.getAll('keyterms').length, 0, 'the change came before the service was asked to open');
      await waitFor(() => session.keyterms.join() === 'Grant,Tami', 2000, 'the names in the session');
      assert.equal(rig.scribeSessionsOf('remote').length, 1);
    });
  });
});
