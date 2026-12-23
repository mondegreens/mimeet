import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { iface } from './fixtures/engine-shapes.ts';
import { matchesRamp } from './fixtures/pcm.ts';
import { finalPayloads, finalsKeys, journalTexts, SPOKEN, withRig } from './fixtures/rig.ts';
import { field, quietFor, waitFor } from './fixtures/wait.ts';

const SPEAKERS = [{ text: 'we', start: 0, end: 0.3, speaker_id: 'speaker_0' }, { text: 'agree', start: 0.4, end: 1, speaker_id: 'speaker_1' }];

describe('audio captured before the path started is recognized from its first sample', () => {
  // catches: remove the start cursor wiring and start at the live edge
  it('feeds the service the master bytes from the start cursor at the master rate', () => withRig({ preloadFrames: { remote: 96000 } }, async (rig) => {
    const session = await rig.scribeSession('remote');
    await session.waitForChunks(20);
    assert.equal(session.chunks[0].bytes.readInt16LE(0), 0);
    assert.ok(matchesRamp(session.wireBytes.subarray(0, 96000 * 2), 0));
    assert.equal(session.rate, 48000);
    assert.equal(session.query.get('audio_format'), 'pcm_48000');
    assert.deepEqual(rig.scribe.refusals, []);
    assert.equal(field(rig.sink.healthOf('session_ready')[0], 'provider'), 'elevenlabs');
  }));

  // catches: a burst of retained audio at wire speed
  it('sends a retained backlog at a bounded multiple of real time and loses none of it', () => withRig({ preloadFrames: { remote: 192000 } }, async (rig) => {
    const session = await rig.scribeSession('remote');
    await session.waitForChunks(1);
    await quietFor(400);
    assert.ok(session.audioSeconds <= 1.8, `a 4 s backlog was sent in a burst: ${session.audioSeconds} s after 0.4 s`);
    await waitFor(() => session.audioSeconds >= 4, 10000, 'the whole backlog');
    assert.ok(matchesRamp(session.wireBytes.subarray(0, 4800 * 2), 0));
  }));
});

describe('a glossary change reaches the running Scribe session', () => {
  // the glossary reaches the worker after its sessions opened (main sends it after its hello): the change must not end the session
  // catches: the keyterm change is sent in a shape the service refuses, and the other side fails over to the standby
  it('sends the new keyterms to the open session, which keeps recognizing', () => {
    let terms: string[] = [];
    return withRig({ keyterms: () => terms }, async (rig) => {
      const session = await rig.scribeSession('remote');
      terms = ['Grant', 'Tami'];
      rig.path.keytermsChanged();
      await waitFor(() => session.keyterms.join() === 'Grant,Tami', 5000, 'the open session to take the new keyterms');
      session.commit('still recognized');
      await waitFor(() => rig.sink.finalTexts().includes('still recognized'), 5000, 'a final after the change');
      assert.equal(rig.scribeSessionsOf('remote').length, 1, 'the same session, no reconnect');
      assert.equal(rig.soniox.streams.length, 0, 'no failover to the standby');
    });
  });
});

describe('a committed phrase becomes one journaled final and one admission', () => {
  // catches: publish or admit before the journal reply
  it('journals the final before main or the lane sees it, with its lane, journal cursor and no exclusion', () => withRig({}, async (rig) => {
    const session = await rig.scribeSession('remote');
    session.partial('hello');
    session.commit('hello there');
    await waitFor(() => rig.sink.finals().length === 1, 5000, 'the final');
    const [call] = rig.sink.finalCalls();
    assert.equal(call.lane, 'listen');
    assert.equal(call.excluded == null, true);
    const events = rig.journal.eventsOfKind('source_final');
    assert.equal(events.length, 1);
    assert.equal(call.cursor, events[0].cursor);
    const payload = events[0].payload as Record<string, unknown>;
    assert.equal(payload.immutable_text, 'hello there');
    assert.deepEqual(payload.timing, { state: 'pending' });
    assert.equal(payload.source_event_id, events[0].key);
    const journaledAt = rig.timeline.findIndex((entry) => entry.startsWith('journal:final:'));
    const admittedAt = rig.timeline.findIndex((entry) => entry.startsWith('sink:final:'));
    assert.ok(journaledAt >= 0 && admittedAt > journaledAt, 'the final reached the sink before the journal');
  }));

  // catches: identity from a text hash
  it('keeps two identical replies as two finals with different identities', () => withRig({}, async (rig) => {
    const session = await rig.scribeSession('remote');
    session.commit('yes');
    session.commit('yes');
    await waitFor(() => rig.sink.finals().length === 2, 5000, 'both finals');
    const keys = finalsKeys(rig.journal);
    assert.equal(new Set(keys).size, 2);
    assert.deepEqual(rig.sink.finalTexts(), ['yes', 'yes']);
    assert.notDeepEqual(iface.parseFinalKey(keys[0].slice('final:'.length)), iface.parseFinalKey(keys[1].slice('final:'.length)));
  }));

  // catches: late diarization creates a second spoken unit
  it('brings timestamps and speakers as two metadata revisions of the same final', () => withRig({}, async (rig) => {
    const session = await rig.scribeSession('remote');
    const index = session.commit('we agree');
    await waitFor(() => rig.sink.finals().length === 1, 5000, 'the final');
    session.timestamps(index, 'we agree', SPOKEN);
    session.diarized(index, 'we agree', SPEAKERS);
    await waitFor(() => rig.journal.keysWithPrefix('meta:').length === 2, 5000, 'two revisions');
    const [first, second] = rig.journal.keysWithPrefix('meta:');
    assert.ok(first.endsWith(':1') && second.endsWith(':2'));
    const speakers = ((rig.journal.eventByKey(second)!.payload as Record<string, unknown>).words as Record<string, unknown>[]).map((word) => word.speaker_id);
    assert.deepEqual(speakers, ['speaker_0', 'speaker_1']);
    assert.equal(rig.sink.finals().length, 1);
    assert.equal(rig.sink.of('metadata').length, 2);
    assert.deepEqual(journalTexts(rig.journal), ['we agree']);
  }));

  // catches: enriched text overwrites the committed text
  it('keeps both texts and raises a conflict when the enriched text differs, never touching what was said', () => withRig({}, async (rig) => {
    const session = await rig.scribeSession('remote');
    rig.sink.setAudible(() => true);
    const index = session.commit('we meet at three');
    await waitFor(() => rig.sink.finals().length === 1, 5000, 'the final');
    session.timestamps(index, 'we meet at four', [{ text: 'we', start: 0, end: 0.3 }]);
    await waitFor(() => rig.journal.keysWithPrefix('conflict:').length === 1, 5000, 'the conflict record');
    const conflict = rig.journal.eventsOfKind('conflict')[0].payload as Record<string, unknown>;
    assert.equal(conflict.committed_text, 'we meet at three');
    assert.equal(conflict.enriched_text, 'we meet at four');
    assert.equal(conflict.audible, true);
    assert.deepEqual(journalTexts(rig.journal), ['we meet at three']);
    assert.equal(rig.sink.finals().length, 1);
  }));

  // catches: empty text admitted
  it('reports an empty commit as health and admits nothing for it', () => withRig({}, async (rig) => {
    const session = await rig.scribeSession('remote');
    session.commit('');
    await waitFor(() => rig.sink.healthReasons().includes('empty_commit'), 5000, 'the health observation');
    session.commit('real words');
    await waitFor(() => rig.sink.finals().length === 1, 5000, 'the real final');
    assert.deepEqual(rig.sink.finalTexts(), ['real words']);
    assert.deepEqual(journalTexts(rig.journal), ['real words']);
  }));

  // catches: a stable partial is admitted
  it('shows partials for display only and never journals or admits them', () => withRig({}, async (rig) => {
    const session = await rig.scribeSession('remote');
    session.partial('да');
    session.partial('да, конечно');
    await waitFor(() => rig.sink.of('partial').length >= 2, 5000, 'the displayed partials');
    session.commit('ok then');
    await waitFor(() => rig.sink.finals().length === 1, 5000, 'the final');
    assert.deepEqual(rig.sink.finalTexts(), ['ok then']);
    assert.equal(JSON.stringify(rig.journal.allEvents()).includes('да'), false);
  }));
});

describe('a final is spoken at once and timing joins later', () => {
  // catches: wait for timing before admission, or retire a timing-less final unspoken
  it('admits before any metadata and reports unknown timing after the wait, keeping the final', () => withRig({ metadataWaitMs: 300 }, async (rig) => {
    const session = await rig.scribeSession('remote');
    session.commit('hello');
    await waitFor(() => rig.sink.finals().length === 1, 2000, 'the final before any metadata');
    assert.equal(field(rig.sink.finals()[0], 'timing', 'state'), 'pending');
    await waitFor(() => rig.sink.of('timingUnknown').length === 1, 6000, 'the unknown-timing notice');
    const finalAt = rig.sink.calls.find((call) => call.method === 'final')!.order;
    const unknownAt = rig.sink.calls.find((call) => call.method === 'timingUnknown')!.order;
    assert.ok(finalAt < unknownAt);
    assert.equal(rig.sink.finals().length, 1);
  }));

  // catches: hold a short final for language identification
  it('admits a one-word final of unknown language at once with its language unknown', () => withRig({}, async (rig) => {
    const session = await rig.scribeSession('remote');
    session.commit('ok');
    await waitFor(() => rig.sink.finals().length === 1, 2000, 'the one-word final');
    assert.equal(field(rig.sink.finals()[0], 'language', 'state'), 'unknown');
    assert.equal(finalPayloads(rig.journal).length, 1);
  }));
});

describe('a long speaker is committed by the safeguard and never in a burst', () => {
  // catches: safeguard sent every few seconds
  it('sends one empty commit chunk after the configured age and reports a visible fault when it is ignored', () => withRig({ scribe: { safeguard: 'ignore' },
    config: { speech: { scribe: { safeguard_after_ms: 5000 }, source: { piece_after_ms: 60_000 } } } }, async (rig) => {
    const session = await rig.scribeSession('remote');
    // a person who goes on talking: the text grows all the time, so it never stands still and the session is not replaced
    let said = 'a very long sentence';
    session.partial(said);
    const talking = setInterval(() => { said += ' and on'; session.partial(said); }, 400);
    try {
      await session.waitForCommitChunks(1, 9000);
      assert.equal(session.commitChunks[0].bytes.length, 0);
      await waitFor(() => rig.sink.healthReasons().includes('commit_safeguard_unavailable'), 9000, 'the safeguard fault');
      await new Promise((resolve) => setTimeout(resolve, 1500));
      assert.equal(session.commitChunks.length, 1);
      assert.equal(session.peer.readyState, 1);
    } finally { clearInterval(talking); }
    session.commit(said);
    await waitFor(() => rig.sink.finals().length === 1, 5000, 'the late final');
    assert.deepEqual(rig.sink.finalTexts(), [said]);
  }));
});

describe('the whole session stays inside what the service accepts', () => {
  it('causes no refusal during a normal exchange', () => withRig({ preloadFrames: { remote: 48000 } }, async (rig) => {
    const session = await rig.scribeSession('remote');
    await session.waitForChunks(10);
    const index = session.commit('hello there');
    session.timestamps(index, 'hello there', SPOKEN);
    await waitFor(() => rig.journal.keysWithPrefix('meta:').length === 1, 5000, 'the metadata');
    assert.deepEqual(rig.scribe.refusals, []);
    // the remote source feeds Listen; this rig has no microphone source, so Speak reports it unacknowledged
    assert.deepEqual(rig.sink.faultReasons('listen'), []);
  }));
});
