import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { journalTexts, withRig, type Rig } from './fixtures/rig.ts';
import { field, waitFor } from './fixtures/wait.ts';

const TAIL = { source: { final_tail_ms: 400 } };
const RATE = 48000;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The other side's audio keeps coming in real time while `body` runs, as it does in a call. */
async function whileTalking(rig: Rig, body: () => Promise<void>): Promise<void> {
  const started = Date.now();
  let tenths = 0;
  const talk = setInterval(() => { while (tenths < Math.floor((Date.now() - started) / 100)) { rig.write('remote', RATE / 10); tenths++; } }, 20);
  try { await body(); } finally { clearInterval(talk); }
}

describe('a short reply that the service never finalizes is recovered, not invented', () => {
  // catches: a single clock, or the tail timer turns the partial into a final
  it('shows a visible status and starts bounded recovery without ever creating a final from the partial', () => withRig({ config: TAIL, preloadFrames: { remote: 9600 }, scribe: { safeguard: 'ignore' } }, async (rig) => {
    const session = await rig.scribeSession('remote');
    await session.waitForChunks(2);
    session.partial('yes');
    await waitFor(() => rig.sink.of('status').length + rig.sink.of('fault').length + rig.sink.of('health').filter((arg) => (arg as { reason?: string }).reason !== 'session_ready').length >= 1, 6000, 'a visible status for the stalled reply');
    await waitFor(() => rig.scribe.sessions.length >= 2 || session.commitChunks.length >= 1, 6000, 'bounded recovery');
    assert.deepEqual(rig.sink.finalTexts(), []);
    assert.deepEqual(journalTexts(rig.journal), []);
  }));

  // catches: the tail waits a fixed 3 s instead of its configured bound, so a stalled reply stays unrecovered longer than set
  it('starts recovery on the configured tail, not a fixed one', () => withRig({ config: TAIL, preloadFrames: { remote: 9600 } }, async (rig) => {
    const session = await rig.scribeSession('remote');
    await session.waitForChunks(2);
    session.partial('yes');
    await waitFor(() => rig.scribe.sessions.length >= 2 || session.commitChunks.length >= 1, 2000, 'recovery within 2 s of a 400 ms tail');
  }));

  it('admits the reply exactly once when the service finally commits it', () => withRig({ config: TAIL, preloadFrames: { remote: 9600 }, scribe: { safeguard: 'ignore' } }, async (rig) => {
    const session = await rig.scribeSession('remote');
    session.partial('yes');
    await session.waitForCommitChunks(1, 3000);
    session.commit('yes');
    await waitFor(() => rig.sink.finals().length >= 1, 5000, 'the real final');
    await pause(1200);
    assert.deepEqual(rig.sink.finalTexts(), ['yes']);
  }));
});

describe('a phrase the service closes without words', () => {
  // catches: only a commit with words closes the open text, so a healthy session is thrown away for text it already took back
  it('keeps the session, and the next phrase is heard on it', () => withRig({ config: TAIL }, (rig) => whileTalking(rig, async () => {
    const session = await rig.scribeSession('remote');
    await session.waitForChunks(3);
    session.partial('mm');
    await pause(100);
    const index = session.commit('');
    session.timestamps(index, '', []);
    session.diarized(index, '', []);
    await pause(1500);
    assert.equal(rig.scribeSessionsOf('remote').length, 1, 'the session was replaced for text the service had taken back');
    assert.deepEqual(rig.sink.healthOf('protocol_item_dropped'), [], 'the timing of an empty phrase was taken for a broken message');
    session.commit('the next phrase');
    await waitFor(() => rig.sink.finalTexts().includes('the next phrase'), 3000, 'the next phrase');
  })));
});

describe('text that stands still', () => {
  // catches: a session whose text stands still is replaced without being asked for the phrase
  it('is asked for on the same session, which stays', () => withRig({ config: TAIL, scribe: { safeguard: 'accept' } }, (rig) => whileTalking(rig, async () => {
    const session = await rig.scribeSession('remote');
    await session.waitForChunks(3);
    session.partial('yes');
    await waitFor(() => rig.sink.finalTexts().includes('yes'), 3000, 'the phrase');
    await pause(1200);
    assert.deepEqual(rig.sink.finalTexts(), ['yes']);
    assert.equal(field(rig.sink.finals()[0], 'commit_cause'), 'finalize', 'a phrase that ended is not the middle of a long one');
    assert.equal(rig.scribeSessionsOf('remote').length, 1, 'the session was replaced');
  })));

  // catches: an answer that names no speech counts as no answer
  it('is closed when the service answers that there was no speech', () => withRig({ config: TAIL, scribe: { safeguard: 'refuse_no_speech' } }, (rig) => whileTalking(rig, async () => {
    const session = await rig.scribeSession('remote');
    await session.waitForChunks(3);
    session.partial('mm');
    await session.waitForCommitChunks(1, 3000);
    await pause(1500);
    assert.equal(rig.scribeSessionsOf('remote').length, 1, 'the session was replaced');
    assert.deepEqual(rig.sink.finalTexts(), []);
  })));

  // catches: every replacement is fed the same audio again, so one stretch the service cannot finish holds the lane for ever
  it('is sent to one replacement, and after that the lane goes on from now', () => withRig({ config: TAIL, scribe: { safeguard: 'ignore' } }, (rig) => whileTalking(rig, async () => {
    const first = await rig.scribeSession('remote');
    await first.waitForChunks(3);
    first.partial('mm');
    const second = await rig.scribeSession('remote', 2);
    await second.waitForChunks(3);
    second.partial('mm');
    const third = await rig.scribeSession('remote', 3);
    await third.waitForChunks(5);
    await pause(1500);
    assert.equal(rig.scribeSessionsOf('remote').length, 3);
    const behind = rig.rings.remote!.writeIndex / RATE - third.audioSeconds;
    assert.ok(behind > 1, `the third session was fed the same ${behind.toFixed(1)} s again`);
    assert.ok(rig.journal.eventsOfKind('gap').some((event) => /^gap:.*:source_gap$/.test(event.key)), 'the skipped stretch was not reported');
    third.commit('heard now');
    await waitFor(() => rig.sink.finalTexts().includes('heard now'), 3000, 'the lane to hear again');
  })));
});
