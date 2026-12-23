import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { makeOutbox } from './fixtures/engine-shapes.ts';
import { MemoryJournal } from './fixtures/journal-memory.ts';
import { finalPayloads, finalsKeys, withRig } from './fixtures/rig.ts';
import { field, waitFor } from './fixtures/wait.ts';

const BOTH = { kinds: ['mic' as const, 'remote' as const] };

describe('pressure on one lane pauses only that lane', () => {
  // catches: global stop on pressure
  it('lets the other lane keep admitting while one lane faults, and recovers the paused lane afterwards', () => withRig({ ...BOTH, config: { source: { pressure_retries: 1 } } }, async (rig) => {
    const mic = await rig.scribeSession('mic');
    const remote = await rig.scribeSession('remote');
    rig.journal.injectPressure('speak', 'journal_lane_full');
    mic.commit('mic words');
    await waitFor(() => rig.sink.faultReasons().includes('journal_lane_full'), 10000, 'the visible fault');
    remote.commit('remote words');
    await waitFor(() => rig.sink.finalTexts().includes('remote words'), 5000, 'the other lane to keep going');
    assert.equal(rig.sink.finalCalls().find((call) => JSON.stringify(call.final).includes('remote words'))!.lane, 'listen');
    rig.journal.clearPressure('speak');
    const again = await rig.scribeSession('mic', 2);
    again.commit('mic words again');
    await waitFor(() => rig.sink.finalTexts().includes('mic words again'), 15000, 'the paused lane to recover');
    assert.equal(rig.scribeSessionsOf('mic').length, 2, 'the paused lane opened a connection only to drop it');
  }));
});

describe('local speech fills in only when it carries the lane', () => {
  // catches: a local final is admitted while a cloud service carries the lane, so the same words reach the transcript twice
  it('drops a local final while the cloud session carries the lane', () => withRig({ preloadFrames: { remote: 9600 } }, async (rig) => {
    const session = await rig.scribeSession('remote');
    await session.waitForChunks(1);
    const local = (rig.path as unknown as { local: { emit(event: string, payload: unknown): boolean } }).local;
    local.emit('final', { ref: rig.refs.remote, job_id: 'job-1', words: [{ text: 'shadow', first: 0, end_exclusive: 4800 }, { text: 'words', first: 4800, end_exclusive: 9600 }], range: { first: 0, end_exclusive: 9600 }, language: 'en' });
    session.commit('cloud words');
    await waitFor(() => rig.sink.finalTexts().includes('cloud words'), 5000, 'the cloud final');
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(rig.sink.finalTexts(), ['cloud words']);
  }));
});

describe('a phrase said twice is two lines', () => {
  // catches: a commit whose words were already said is dropped as a repeat, so a second "yes" never reaches the transcript
  it('admits the same words committed twice as two finals', () => withRig({}, async (rig) => {
    const session = await rig.scribeSession('remote');
    session.commit('yes');
    await waitFor(() => rig.sink.finalTexts().filter((text) => text === 'yes').length === 1, 5000, 'the first yes');
    session.commit('yes');
    await waitFor(() => rig.sink.finalTexts().filter((text) => text === 'yes').length === 2, 5000, 'the second yes');
  }));
});

describe('pending work is bounded and evidence is kept', () => {
  // catches: unbounded pending map
  it('raises a bound fault at 512 pending finals, keeps all 600 in the journal and keeps the lane running', () => withRig({ metadataWaitMs: 30000 }, async (rig) => {
    const session = await rig.scribeSession('remote');
    // at the pace of speech, in batches the journal keeps up with: the bound under test is finals waiting for their timing, not the
    // lane's work queue (a burst past that isolates the lane and re-recognizes from the ring)
    for (let batch = 0; batch < 12; batch++) {
      for (let i = 0; i < 50; i++) session.commit(`word ${batch * 50 + i}`);
      await waitFor(() => finalsKeys(rig.journal).length === (batch + 1) * 50, 10000, `batch ${batch + 1} journaled`);
    }
    assert.ok(rig.sink.faultReasons('listen').includes('pending_bound_reached'), 'no bound fault past 512 pending finals');
    assert.equal(finalsKeys(rig.journal).length, 600);
    session.commit('after the bound');
    await waitFor(() => finalPayloads(rig.journal).some((payload) => payload.immutable_text === 'after the bound'), 10000, 'the lane to continue');
  }));
});

describe('main never delays a voice lane', () => {
  // catches: the voice lane waits for the transcript projection
  it('admits every final promptly while no consumer ever acknowledges', () => {
    const journal = new MemoryJournal();
    const outbox = makeOutbox(journal, 10);
    const sent: unknown[] = [];
    return withRig({ journal, outbox }, async (rig) => {
      await outbox.attach({ send: (message) => { sent.push(message); return true; }, close: () => undefined }, 'request-1', 0);
      const session = await rig.scribeSession('remote');
      let slowest = 0;
      for (let i = 1; i <= 30; i++) {
        const started = Date.now();
        session.commit(`line ${i}`);
        await waitFor(() => rig.sink.finals().length === i, 5000, `final ${i}`);
        slowest = Math.max(slowest, Date.now() - started);
      }
      assert.ok(slowest < 500, `a final waited ${slowest} ms while main acknowledged nothing`);
      assert.ok(sent.length > 0);
    });
  });
});

describe('double talk loses no word on either lane', () => {
  // catches: re-add an echo guard or word-bag filter
  it('admits identical and echo-like text on both lanes while the other lane is audible', () => withRig(BOTH, async (rig) => {
    rig.sink.setAudible(() => true);
    const mic = await rig.scribeSession('mic');
    const remote = await rig.scribeSession('remote');
    remote.commit('see you tomorrow');
    mic.commit('see you tomorrow');
    remote.commit('yes');
    mic.commit('yes');
    await waitFor(() => rig.sink.finals().length === 4, 8000, 'all four finals');
    const byLane = (lane: string) => rig.sink.finalCalls().filter((call) => call.lane === lane).map((call) => JSON.stringify(call.final).includes('see you tomorrow') ? 'see you tomorrow' : 'yes');
    assert.deepEqual(byLane('listen').sort(), ['see you tomorrow', 'yes']);
    assert.deepEqual(byLane('speak').sort(), ['see you tomorrow', 'yes']);
    assert.deepEqual(rig.sink.faultReasons(), []);
  }));

  // catches: a standby copy admits the same interval as the primary
  it('admits each source through one owner for the whole call', () => withRig(BOTH, async (rig) => {
    const mic = await rig.scribeSession('mic');
    const remote = await rig.scribeSession('remote');
    mic.commit('one');
    remote.commit('two');
    mic.commit('three');
    remote.commit('four');
    await waitFor(() => rig.sink.finals().length === 4, 5000, 'all four finals');
    const owners = (kind: string) => new Set(finalPayloads(rig.journal).filter((payload) => field(payload, 'id', 'source_kind') === kind).map((payload) => payload.owner_id));
    assert.equal(owners('mic').size, 1);
    assert.equal(owners('remote').size, 1);
  }));
});

describe('several remote talkers keep every word', () => {
  // catches: drop a final whose speaker is not yet known
  it('admits finals with unknown and known speakers alike and keeps the speaker labels as metadata', () => withRig({}, async (rig) => {
    const session = await rig.scribeSession('remote');
    const first = session.commit('we should talk');
    const second = session.commit('i agree');
    const third = session.commit('me too');
    await waitFor(() => rig.sink.finals().length === 3, 5000, 'three finals');
    session.diarized(first, 'we should talk', [{ text: 'we', start: 0, end: 0.3, speaker_id: null }, { text: 'should', start: 0.4, end: 0.7, speaker_id: 'speaker_1' }]);
    session.diarized(second, 'i agree', [{ text: 'i', start: 1, end: 1.2, speaker_id: 'speaker_2' }, { text: 'agree', start: 1.3, end: 1.6, speaker_id: null }]);
    session.diarized(third, 'me too', [{ text: 'me', start: 2, end: 2.2, speaker_id: null }, { text: 'too', start: 2.3, end: 2.5, speaker_id: null }]);
    await waitFor(() => rig.journal.keysWithPrefix('meta:').length === 3, 5000, 'three speaker revisions');
    assert.deepEqual(rig.sink.finalTexts(), ['we should talk', 'i agree', 'me too']);
    const words = rig.journal.eventsOfKind('metadata').flatMap((event) => (event.payload as { words: { speaker_id: string | null }[] }).words.map((word) => word.speaker_id));
    assert.deepEqual(words, [null, 'speaker_1', 'speaker_2', null, null, null]);
  }));
});
