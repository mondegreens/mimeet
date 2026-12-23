import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { matchesRamp, makeSourceRef } from './fixtures/pcm.ts';
import { CAPTURE_INSTANCE, CALL_ID, SPOKEN, journalTexts, withRig, type Rig } from './fixtures/rig.ts';
import type { ScribeSession } from './mock-vendors/scribe.ts';
import { slowOpen } from './fixtures/slow-open.ts';
import { field, quietFor, waitFor } from './fixtures/wait.ts';

const FRAMES_PER_SECOND = 48000;

describe('a restarted worker resumes at the durable cursor', () => {
  // catches: resume from the beginning, or at the live edge
  it('resends the uncommitted audio from the end of the last committed phrase, and nothing before it', () => withRig({}, async (rig) => {
    const first = await rig.scribeSession('remote');
    rig.write('remote', FRAMES_PER_SECOND);
    await first.waitForChunks(10);
    const index = first.commit('first part');
    first.timestamps(index, 'first part', SPOKEN);
    await waitFor(() => rig.sink.finals().length === 1 && rig.journal.keysWithPrefix('meta:').length === 1, 5000, 'the final and its timing');
    rig.write('remote', FRAMES_PER_SECOND);
    await first.waitForChunks(20);
    await waitFor(() => rig.journal.snapshotKeysWithPrefix('cursor:remote:').length === 1, 5000, 'the durable cursor');
    await rig.restart();
    const second = await rig.scribeSession('remote', 2);
    await second.waitForChunks(10);
    assert.equal(second.chunks[0].bytes.readInt16LE(0), FRAMES_PER_SECOND % 32749);
    assert.ok(matchesRamp(second.wireBytes, FRAMES_PER_SECOND));
    assert.equal(rig.sink.finals().length, 1, 'a committed phrase was admitted again after the restart');
  }));
});

describe('a recreated ring is followed in its new epoch', () => {
  // catches: the recreated file is never reopened
  it('opens a new session on the new ring and records the new epoch in coverage', () => withRig({}, async (rig) => {
    const first = await rig.scribeSession('remote');
    rig.write('remote', 9600);
    await first.waitForChunks(2);
    const ring = rig.rings.remote!;
    ring.recreate({ captureEpoch: 2 });
    ring.appendConstant(9600, 7777);
    const fresh = makeSourceRef({ kind: 'remote', rate: 48000, callId: CALL_ID, captureInstance: CAPTURE_INSTANCE, captureEpoch: 2 });
    await rig.path.viewsChanged([fresh]);
    await waitFor(() => rig.scribe.sessions.some((s) => s.chunks.length >= 2 && s.chunks.every((c) => c.bytes.readInt16LE(0) === 7777)), 10000, 'a session fed from the new ring');
    await waitFor(() => field(rig.journal.snapshotOf(rig.journal.snapshotKeysWithPrefix('coverage:remote')[0] ?? 'none')?.payload, 'capture_epoch') === 2, 10000, 'coverage for the new epoch');
  }));
});

describe('submitted audio is never counted as recognized', () => {
  // catches: coverage marks submitted as committed
  it('keeps every submitted interval below committed until the service commits', () => withRig({ preloadFrames: { remote: 96000 } }, async (rig) => {
    const session = await rig.scribeSession('remote');
    await session.waitForChunks(20);
    await waitFor(() => rig.journal.snapshotKeysWithPrefix('coverage:remote').length === 1, 8000, 'the coverage snapshot');
    const states = (rig.journal.snapshotOf('coverage:remote')!.payload as { intervals: { state: string }[] }).intervals.map((i) => i.state);
    assert.ok(states.length > 0);
    assert.ok(states.every((state) => state === 'captured' || state === 'submitted'), `unexpected states ${states.join(',')}`);
  }));
});

describe('a refused source moves to another provider at the live edge and shows the gap', () => {
  // catches: silent consume of the interval between
  it('starts Soniox at the live edge and journals a gap for the interval before it', () => withRig({ preloadFrames: { remote: 24000 }, scribe: { apiKey: 'a-different-key' } }, async (rig) => {
    const stream = await rig.soniox.waitForStream(1);
    // the live edge is the end of what was preloaded: the new provider hears only what is said after it
    rig.write('remote', 4800);
    await waitFor(() => stream.audioBytes.length > 0, 10000, 'audio on the new provider');
    const edge = stream.audioBytes[0].readInt16LE(0);
    assert.ok(edge >= 24000, `the new provider started at ${edge}, before the live edge`);
    const gap = rig.journal.eventsOfKind('gap').find((event) => event.key.startsWith('gap:remote:1:0:'));
    assert.ok(gap, 'no gap record for the skipped interval');
    assert.deepEqual(field(gap.payload, 'interval'), { first: 0, end_exclusive: edge });
  }));
});

describe('a refusal with no other service to go to', () => {
  // catches: a moment later the general reason is raised over it, and the person reads that recognition is down, not that the credit is used up
  it('stays the newest reason while nothing else can recognize', () => withRig({ keys: { soniox: '', deepgram: '' } }, async (rig) => {
    const session = await rig.scribeSession('remote');
    rig.write('remote', FRAMES_PER_SECOND);
    await session.waitForChunks(5);
    session.errorEvent('quota_exceeded', 'You have exceeded your quota.'); session.peer.close(1008, 'quota_exceeded');
    const refused = () => rig.sink.faultReasons('listen').filter((reason) => reason === 'recognizer_refused:quota_exceeded').length;
    await waitFor(() => refused() >= 2, 5000, 'the reason raised again when no service is left');
    assert.equal(rig.sink.faultReasons('listen').includes('recognizer_down'), false);
  }));
});

describe('call end drains the last words and keeps them out of the lane', () => {
  // catches: the short remainder is discarded, or a final reaches the lane after call end began
  it('sends every frame including the remainder, waits for the commit and its metadata, and only journals the last words', () => withRig({ preloadFrames: { remote: 10000 }, scribe: { safeguard: 'accept' } }, async (rig) => {
    const session = await rig.scribeSession('remote');
    // two whole 100 ms chunks of the 10000 frames; the 400-frame remainder goes out only with the drain
    await session.waitForChunks(2);
    session.partial('last words');
    const ending = rig.path.callEnd({ remote: 10000 });
    await session.waitForCommitChunks(1, 5000);
    session.timestamps(0, 'last words', SPOKEN);
    session.diarized(0, 'last words', SPOKEN);
    assert.match(JSON.stringify(await ending), /complete/);
    assert.equal(session.wireBytes.length, 20000);
    assert.deepEqual(journalTexts(rig.journal), ['last words']);
    assert.deepEqual(rig.sink.finalTexts(), []);
  }));

  // catches: a timeout reported as complete
  it('journals a drain timeout with the uncovered interval when the commit is never answered', () => withRig({ preloadFrames: { remote: 10000 }, scribe: { safeguard: 'ignore' }, callEndDrainMs: 1000 }, async (rig) => {
    const session = await rig.scribeSession('remote');
    await session.waitForChunks(2);
    session.partial('unanswered words');
    const outcome = JSON.stringify(await rig.path.callEnd({ remote: 10000 }));
    assert.match(outcome, /timeout/);
    assert.ok(rig.journal.keysWithPrefix('gap:remote:').some((key) => key.endsWith('call_end_drain_timeout')));
  }));
});

describe('recording off closes everything at once and drains nothing', () => {
  // catches: privacy stop drains like a call end
  it('closes every socket and sends no commit', () => withRig({ preloadFrames: { remote: 9600 } }, async (rig) => {
    const session = await rig.scribeSession('remote');
    await session.waitForChunks(2);
    session.partial('still talking');
    await rig.path.privacyStop();
    await waitFor(() => rig.scribe.sockets.size === 0, 3000, 'every socket to close');
    await quietFor(100);
    assert.equal(session.commitChunks.length, 0);
  }));
});

describe('a lost session continues from the end of what was committed', () => {
  // catches: new session starts at the live edge or at the beginning, deleting or repeating words
  it('hands the new session disjoint audio and keeps both phrases', () => withRig({}, async (rig) => {
    const first = await rig.scribeSession('remote');
    rig.write('remote', FRAMES_PER_SECOND);
    await first.waitForChunks(10);
    const index = first.commit('we do not agree');
    first.timestamps(index, 'we do not agree', [{ text: 'we', start: 0, end: 0.5 }, { text: 'agree', start: 0.5, end: 1 }]);
    await waitFor(() => rig.sink.finals().length === 1 && rig.journal.keysWithPrefix('meta:').length === 1, 5000, 'the first phrase and its timing');
    rig.write('remote', FRAMES_PER_SECOND);
    await first.waitForChunks(20);
    first.drop();
    const second = await rig.scribeSession('remote', 2);
    await second.waitForChunks(2, 10000);
    assert.equal(second.chunks[0].bytes.readInt16LE(0), FRAMES_PER_SECOND % 32749);
    second.commit('on the date');
    await waitFor(() => rig.sink.finals().length === 2, 8000, 'the second phrase');
    assert.deepEqual(rig.sink.finalTexts(), ['we do not agree', 'on the date']);
  }));
});

describe('a session the service closed because both sides ended a phrase at once', () => {
  const saidDown = (rig: Rig) => rig.sink.faultReasons('listen').includes('recognizer_down');
  const close = (session: ScribeSession) => { session.errorEvent('commit_throttled', 'Session closed: only 0.00s of uncommitted audio.'); session.peer.close(1008, 'commit_throttled'); };

  // catches: it is taken for a lost service: the next session waits out the back-off and the person is told recognition is down
  it('is replaced at once, from the end of what was committed, with no fault', () => withRig({}, async (rig) => {
    const first = await rig.scribeSession('remote');
    rig.write('remote', FRAMES_PER_SECOND);
    await first.waitForChunks(10);
    const index = first.commit('we do not agree');
    first.timestamps(index, 'we do not agree', [{ text: 'we', start: 0, end: 0.5 }, { text: 'agree', start: 0.5, end: 1 }]);
    await waitFor(() => rig.sink.finals().length === 1 && rig.journal.keysWithPrefix('meta:').length === 1, 5000, 'the first phrase and its timing');
    rig.write('remote', FRAMES_PER_SECOND);
    await first.waitForChunks(20);
    close(first);
    const second = await rig.scribeSession('remote', 2);
    await second.waitForChunks(2, 10000);
    assert.equal(second.chunks[0].bytes.readInt16LE(0), FRAMES_PER_SECOND % 32749);
    second.commit('on the date');
    await waitFor(() => rig.sink.finals().length === 2, 8000, 'the second phrase');
    assert.deepEqual(rig.sink.finalTexts(), ['we do not agree', 'on the date']);
    assert.equal(saidDown(rig), false);
  }));

  // catches: every such closure is excused, so a service that closes each session is asked for a new one without end
  it('is a fault when the next session is closed the same way before it brought any words', () => withRig({}, async (rig) => {
    const first = await rig.scribeSession('remote');
    rig.write('remote', FRAMES_PER_SECOND);
    await first.waitForChunks(5);
    close(first);
    const second = await rig.scribeSession('remote', 2);
    await second.waitForChunks(2, 10000);
    assert.equal(saidDown(rig), false);
    close(second);
    await waitFor(() => saidDown(rig), 5000, 'the visible fault');
  }));
});

describe('a phrase recognized again after a lost connection whose times never come', () => {
  // catches: the phrase stays in the transcript with nothing to say that it was not voiced
  it('is handed over as withheld, not voiced, and the next one is voiced', () => withRig({ capacitySeconds: 120, metadataWaitMs: 600 }, async (rig) => {
    const talk = setInterval(() => rig.write('remote', FRAMES_PER_SECOND / 10), 100);
    const words = (text: string, at: number) => text.split(' ').map((word, i) => ({ text: word, start: at + i * 0.1, end: at + i * 0.1 + 0.09 }));
    const withheld = () => rig.sink.calls.filter((call) => call.method === 'withheld').map((call) => String(field(call.args[1], 'immutable_text')));
    try {
      const first = await rig.scribeSession('remote');
      await first.waitForChunks(5);
      first.timestamps(first.commit('first phrase'), 'first phrase', words('first phrase', 0.1));
      await quietFor(700);
      first.commit('second phrase');
      await quietFor(150);
      first.drop();
      const second = await rig.scribeSession('remote', 2);
      await second.waitForChunks(3, 10000);
      await quietFor(500);
      second.commit('second phrase again');
      await waitFor(() => withheld().length > 0, 5000, 'the withheld phrase');
      assert.deepEqual(withheld(), ['second phrase again']);
      assert.equal(rig.sink.finalTexts().includes('second phrase again'), false);
      second.timestamps(second.commit('fresh words'), 'fresh words', words('fresh words', 1.6));
      await waitFor(() => rig.sink.finalTexts().includes('fresh words'), 8000, 'new speech to flow');
      assert.deepEqual(withheld(), ['second phrase again']);
    } finally { clearInterval(talk); }
  }));
});

describe('a final that cannot be aligned to a cut after a restart does not block new speech', () => {
  // catches: the restored alignment-pending interval is ignored, so words a previous worker already journaled are spoken again
  it('journals a correction interval for the re-recognized words, never admits them, and keeps admitting what is said next', () => withRig({ preloadFrames: { remote: FRAMES_PER_SECOND }, startPath: false }, async (rig) => {
    // a previous worker committed this second without timing: it is recovered from the coverage snapshot (pending finals have no
    // snapshot of their own)
    const source = (rig.hello.sources as Record<string, { capture_epoch: number; view: { view_id: string } }>).remote!;
    rig.journal.seedSnapshot('listen', 'coverage:remote', { capture_epoch: source.capture_epoch, view_id: source.view.view_id,
      intervals: [{ range: { first: 0, end_exclusive: FRAMES_PER_SECOND }, state: 'alignment_pending' }] });
    await rig.path.start(rig.hello);
    const session = await rig.scribeSession('remote');
    await session.waitForChunks(10);
    const again = session.commit('we agree');
    session.timestamps(again, 'we agree', SPOKEN);
    await waitFor(() => rig.journal.keysWithPrefix('correction:remote:').length === 1, 10000, 'the correction record');
    rig.write('remote', FRAMES_PER_SECOND);
    await session.waitForChunks(20);
    const fresh = session.commit('fresh words');
    session.timestamps(fresh, 'fresh words', [{ text: 'fresh', start: 1.2, end: 1.5 }, { text: 'words', start: 1.6, end: 1.9 }]);
    await waitFor(() => rig.sink.finalTexts().includes('fresh words'), 8000, 'new speech to flow');
    assert.equal(rig.sink.finalTexts().includes('we agree'), false);
  }));
});

describe('recognizer health reads the commit profile, not a wordless timer', () => {
  // catches: restore the three second wordless kill
  it('keeps one healthy session through twelve seconds of changing partials with no commit', () => withRig({}, async (rig) => {
    const session = await rig.scribeSession('remote');
    const until = Date.now() + 12000;
    let spoken = 0;
    while (Date.now() < until) {
      session.partial(`words so far ${spoken++}`);
      rig.write('remote', 4800);
      await quietFor(200);
    }
    assert.equal(rig.scribe.sessions.length, 1);
    assert.equal(session.peer.readyState, 1);
    // the remote source feeds Listen; this rig has no microphone source, so Speak reports it unacknowledged
    assert.deepEqual(rig.sink.faultReasons('listen'), []);
    assert.ok(rig.sink.of('partial').length >= 40);
  }));
});

describe('a converter reset ends the old session at the reset', () => {
  // catches: samples joined across a processing generation change
  it('opens a new session when the processing generation changes', () => withRig({}, async (rig) => {
    const first = await rig.scribeSession('remote');
    const ring = rig.rings.remote!;
    rig.write('remote', 7000);
    await waitFor(() => first.audioBytes >= 4800 * 2, 5000, 'the audio before the reset');
    ring.startProcessingGeneration();
    ring.appendRamp(9600);
    const fresh = makeSourceRef({ kind: 'remote', rate: 48000, callId: CALL_ID, captureInstance: CAPTURE_INSTANCE, processingGeneration: 2 });
    await rig.path.viewsChanged([fresh]);
    await rig.scribeSession('remote', 2);
    assert.ok(first.audioBytes <= 7000 * 2, 'the old session was fed samples from after the reset');
  }));
});

describe('a converter reset leaves no audio open behind it', () => {
  const cursorOf = (rig: Rig) => Number(field(rig.journal.snapshotOf('cursor:remote:lane')?.payload, 'sample') ?? -1);
  const reset = async (rig: Rig, session: { chunks: unknown[] } | null) => {
    rig.write('remote', FRAMES_PER_SECOND / 10);
    if (session) await waitFor(() => session.chunks.length >= 1, 5000, 'the audio before the reset');
    else await quietFor(150);
    rig.rings.remote!.startProcessingGeneration();
    rig.write('remote', FRAMES_PER_SECOND);
  };
  /** The words after the reset are committed with their times: nothing before them may still be open. */
  const settles = async (rig: Rig, before: ScribeSession, after: ScribeSession) => {
    // the service answers a phrase it is asked to end and heard no words in with an empty commit
    await before.waitForCommitChunks(1);
    before.commit('');
    await after.waitForChunks(10);
    after.timestamps(after.commit('after the reset'), 'after the reset', SPOKEN);
    await waitFor(() => cursorOf(rig) > FRAMES_PER_SECOND / 10, 5000, `the reading place to pass the reset, not ${cursorOf(rig)}`);
  };

  // catches: a session that was still opening at the reset is closed with its audio unsent; that audio stays open for the whole call,
  // and once the record of a long call is full the lane reads the last quarter of an hour again
  it('when the service was still opening, and the words before the reset are heard', async () => {
    const link = await slowOpen(500);
    try {
      await withRig({ config: { speech: { urls: { elevenlabs: link.url('/v1/speech-to-text/realtime') } } } }, async (rig) => {
        link.to(rig.scribe.endpoint);
        await reset(rig, null);
        await rig.scribeSession('remote', 2);
        await waitFor(() => rig.scribe.sessions.filter((session) => session.audioBytes > 0).length === 2, 5000, 'the audio of both sides of the reset');
        const [before, after] = [...rig.scribe.sessions].sort((a, b) => a.audioBytes - b.audioBytes);
        assert.equal(before.audioBytes, FRAMES_PER_SECOND / 10 * 2);
        await settles(rig, before, after);
      });
    } finally { link.close(); }
  });

  // catches: a session that ended with no words after its last phrase leaves that quiet end open
  it('when the session before it heard no words', () => withRig({}, async (rig) => {
    const before = await rig.scribeSession('remote');
    await reset(rig, before);
    await settles(rig, before, await rig.scribeSession('remote', 2));
  }));
});

describe('a service that closes every session it opens is not hammered', () => {
  // catches: a session counted as healthy the moment it is ready resets the back-off, so a
  // service that closes each new session (a concurrency limit) gets several new paid connections a second
  it('backs off between sessions that close right after they open', () => withRig({ preloadFrames: { remote: 9600 } }, async (rig) => {
    const closed = new Set<unknown>();
    const started = Date.now();
    while (Date.now() - started < 5000) {
      for (const session of rig.scribe.sessions) if (!closed.has(session)) { closed.add(session); session.peer.close(1008, 'too many concurrent sessions'); }
      rig.write('remote', 1600);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(rig.scribe.sessions.length <= 8, `${rig.scribe.sessions.length} sessions opened in 5 s`);
  }));
});
