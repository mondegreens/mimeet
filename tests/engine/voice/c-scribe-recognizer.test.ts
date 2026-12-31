import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { committedTexts, openScribeRecognizer, reasonsOf, scribeUrlOf, type RecognizerRig, type ScribeOptions } from './fixtures/engine-shapes.ts';
import { matchesRamp } from './fixtures/pcm.ts';
import { field, makeTempDir, quietFor, removeDir, waitFor } from './fixtures/wait.ts';
import { ScribeMock, type ScribeMockOptions, type ScribeSession } from './mock-vendors/scribe.ts';

const cleanups: (() => Promise<void> | void)[] = [];
const FAST_PROFILE = { safeguard_after_ms: 300, safeguard_reply_timeout_ms: 300 };
const WORDS = [{ text: 'closing', start: 0, end: 0.4 }, { text: 'words', start: 0.5, end: 0.9 }];

type Opened = { mock: ScribeMock; rig: RecognizerRig; session: ScribeSession };

async function open(mockOptions: ScribeMockOptions = {}, options: Partial<ScribeOptions> = {}): Promise<Opened> {
  const mock = new ScribeMock({ autoCommitAudioSeconds: null, ...mockOptions });
  await mock.listen();
  const dir = makeTempDir('voicescribe');
  const rig = openScribeRecognizer(dir, { url: mock.endpoint, rate: 48000, ...options });
  cleanups.push(async () => { rig.close(); await mock.close(); removeDir(dir); });
  await rig.start();
  const session = await mock.waitForSession(1);
  return { mock, rig, session };
}

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

describe('scribe session is opened with exactly the planned profile', () => {
  const FORBIDDEN = ['filter_background_audio', 'entity_redaction', 'entity_detection', 'transcript_edit', 'eager_end_of_turn_threshold', 'no_verbatim', 'language_code', 'keepalive_interval_ms', 'token'];

  // catches: add filter_background_audio=true
  it('asks for turn prediction, timestamps, language detection, diarization and multilingual mode at the view rate', () => {
    const url = scribeUrlOf({ url: 'wss://example.test/v1/speech-to-text/realtime', rate: 48000 });
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      model_id: 'scribe_v3_live', audio_format: 'pcm_48000', commit_strategy: 'turn_prediction', end_of_turn_threshold: '0.9',
      vad_silence_threshold_secs: '1.5', include_timestamps: 'true', include_language_detection: 'true', diarize: 'true', multilang_mode: 'true',
    });
    for (const name of FORBIDDEN) assert.equal(url.searchParams.has(name), false, name);
  });

  // catches: only the first language is named, or a language is named for a side nobody knows
  it('names every language it was told to expect, and none otherwise', () => {
    const url = scribeUrlOf({ url: 'wss://example.test/x', rate: 48000, languages: ['en', 'ru', 'hi'] });
    assert.equal(url.searchParams.get('language_code'), 'en');
    assert.deepEqual(url.searchParams.getAll('secondary_languages'), ['ru', 'hi']);
    assert.equal(url.searchParams.get('multilang_mode'), 'true');
    assert.equal(scribeUrlOf({ url: 'wss://example.test/x', rate: 48000, languages: [] }).searchParams.has('language_code'), false);
  });

  // catches: hardcode 16000
  it('names the actual view rate and never a fixed one', () => {
    assert.equal(scribeUrlOf({ url: 'wss://example.test/x', rate: 16000 }).searchParams.get('audio_format'), 'pcm_16000');
    assert.equal(scribeUrlOf({ url: 'wss://example.test/x', rate: 44100 }).searchParams.get('audio_format'), 'pcm_44100');
    assert.equal(scribeUrlOf({ url: 'wss://example.test/x', rate: 48000 }).searchParams.get('audio_format'), 'pcm_48000');
  });

  it('sends the configured thresholds and only with the turn prediction strategy', () => {
    const url = scribeUrlOf({ url: 'wss://example.test/x', rate: 48000, profile: { end_of_turn_threshold: 0.8, vad_silence_threshold_secs: 2 } });
    assert.equal(url.searchParams.get('end_of_turn_threshold'), '0.8');
    assert.equal(url.searchParams.get('vad_silence_threshold_secs'), '2');
    assert.equal(url.searchParams.get('commit_strategy'), 'turn_prediction');
  });

  // catches: keyterms not bounded
  it('refuses more than 100 keyterms or more than 1000 characters and accepts the limits', () => {
    const many = Array.from({ length: 101 }, (_, i) => `t${String(i).padStart(3, '0')}`);
    assert.throws(() => scribeUrlOf({ url: 'wss://example.test/x', rate: 48000, keyterms: many }));
    assert.throws(() => scribeUrlOf({ url: 'wss://example.test/x', rate: 48000, keyterms: ['x'.repeat(1001)] }));
    const exact = Array.from({ length: 100 }, (_, i) => `k${String(i).padStart(2, '0')}`);
    const url = scribeUrlOf({ url: 'wss://example.test/x', rate: 48000, keyterms: exact });
    assert.ok(decodeURIComponent(url.search).includes('k99'));
  });

  it('is accepted by a service that refuses everything outside the profile', async () => {
    const { mock, session } = await open();
    assert.deepEqual(mock.refusals, []);
    assert.equal(session.query.get('model_id'), 'scribe_v3_live');
  });
});

describe('scribe audio goes out as the retained wire bytes', () => {
  // catches: audio resampled to 16 kHz before it is sent
  it('sends the master bytes unchanged at the master rate with no commit flag', async () => {
    const { rig, session } = await open();
    await rig.pump(14400);
    await session.waitForChunks(3);
    assert.ok(session.chunks.every((chunk) => chunk.sampleRate === 48000 && !chunk.commit));
    assert.ok(matchesRamp(session.wireBytes, 0));
    assert.equal(session.wireBytes.length, 28800);
  });
});

describe('scribe partial and committed text', () => {
  // catches: a stable partial is admitted
  it('never turns a partial into a committed phrase', async () => {
    const { rig, session } = await open();
    session.partial('да');
    session.partial('да, конечно');
    await rig.tape.waitForCount('partial', 2, 3000);
    session.commit('ok then');
    await rig.tape.waitForCount('committed', 1, 3000);
    assert.deepEqual(committedTexts(rig.tape), ['ok then']);
  });

  // catches: the message is read as it came
  it('writes the stops of an English line as English does, in the text and in its words', async () => {
    const { rig, session } = await open();
    session.partial('OK，this');
    const index = session.commit('OK，this is it。Really？ At 10：30');
    await rig.tape.waitForCount('committed', 1, 3000);
    session.timestamps(index, 'OK，this is it。Really？ At 10：30', [{ text: 'OK，this', start: 0, end: 0.4 }, { text: 'is', start: 0.5, end: 0.6 },
      { text: 'it。Really？', start: 0.6, end: 0.9 }, { text: 'At', start: 1, end: 1.1 }, { text: '10：30', start: 1.1, end: 1.5 }]);
    await rig.tape.waitForCount('metadata', 1, 3000);
    assert.equal(field(rig.tape.named('partial')[0], 'text'), 'OK, this');
    assert.deepEqual(committedTexts(rig.tape), ['OK, this is it. Really? At 10:30']);
    const words = field(rig.tape.named('metadata')[0], 'words') as { text: string }[];
    assert.deepEqual(words.map((w) => w.text), ['OK, this', 'is', 'it. Really?', 'At', '10:30']);
  });

  // catches: wide stops are changed in every line
  it('leaves the stops of Chinese and Japanese alone, and of a line that mixes them with another script', async () => {
    const { rig, session } = await open();
    for (const text of ['好，谢谢。', 'はい、そうです。', 'Wow！哈，you']) session.commit(text);
    await rig.tape.waitForCount('committed', 3, 3000);
    assert.deepEqual(committedTexts(rig.tape), ['好，谢谢。', 'はい、そうです。', 'Wow！哈，you']);
  });

  // catches: admit from the diarization event
  it('commits once and brings timestamps and speakers later as two metadata revisions', async () => {
    const { rig, session } = await open();
    const index = session.commit('closing words');
    await rig.tape.waitForCount('committed', 1, 3000);
    session.timestamps(index, 'closing words', WORDS);
    session.diarized(index, 'closing words', WORDS.map((word) => ({ ...word, speaker_id: 'speaker_0' })));
    await rig.tape.waitForCount('metadata', 2, 3000);
    assert.equal(rig.tape.count('committed'), 1);
  });

  // catches: commit order not carried, so metadata joins the wrong final
  it('numbers commits in order so later metadata joins the right one', async () => {
    const { rig, session } = await open();
    session.commit('first');
    session.commit('second');
    await rig.tape.waitForCount('committed', 2, 3000);
    const [first, second] = rig.tape.named('committed').map((payload) => Number(field(payload, 'commit_seq')));
    assert.ok(Number.isFinite(first) && Number.isFinite(second));
    assert.ok(second > first);
  });

  // catches: a malformed metadata item ends the session
  it('drops a malformed metadata item as a health observation and keeps the session', async () => {
    const { rig, session } = await open();
    session.commit('keep going');
    await rig.tape.waitForCount('committed', 1, 3000);
    session.peer.send(JSON.stringify({ message_type: 'committed_transcript_with_timestamps', text: 'keep going', words: 'not a list' }));
    await waitFor(() => reasonsOf(rig.tape, 'health').includes('protocol_item_dropped'), 3000, 'the dropped item observation');
    session.commit('still alive');
    await rig.tape.waitForCount('committed', 2, 3000);
    assert.equal(session.peer.readyState, 1);
  });

  // catches: empty text admitted
  it('reports an empty commit as health and never as committed text', async () => {
    const { rig, session } = await open();
    session.commit('');
    await rig.tape.waitForMatch('health', () => true, 3000);
    session.commit('real words');
    await rig.tape.waitForCount('committed', 1, 3000);
    assert.deepEqual(committedTexts(rig.tape), ['real words']);
    assert.ok(reasonsOf(rig.tape, 'health').some((reason) => reason.includes('empty_commit')));
  });

  // catches: the timing of a phrase closed without words is given to the phrase before it
  it('keeps the timing of a phrase without words away from the phrase before it', async () => {
    const { rig, session } = await open();
    session.commit('closing words', false);
    const empty = session.commit('', false);
    session.timestamps(empty, '', []);
    session.diarized(empty, '', []);
    session.timestamps(0, 'closing words', WORDS);
    await rig.tape.waitForCount('metadata', 1, 3000);
    await quietFor(200);
    assert.equal(rig.tape.count('metadata'), 1);
    assert.equal((field(rig.tape.named('metadata')[0], 'words') as unknown[]).length, 2);
  });

  it('reports a refusal from the service as a visible vendor error', async () => {
    const { rig, session } = await open();
    session.errorEvent('quota_exceeded', 'no quota');
    await rig.tape.waitForCount('vendor_error', 1, 3000);
    assert.ok(reasonsOf(rig.tape, 'vendor_error').some((reason) => reason.includes('quota_exceeded')));
  });
});

describe('a long speaker is heard piece by piece while still speaking', () => {
  const TALK = 24000, SHORT_PAUSE = 19200, LONG_PAUSE = 33600, AFTER = { pieceAfterMs: 300 };
  /** Someone talking for longer than the age of a piece, with this text open. */
  async function talking(text: string): Promise<Opened> {
    const opened = await open({ safeguard: 'accept' }, AFTER);
    opened.session.partial(text);
    await opened.rig.pump(TALK);
    await quietFor(400);
    await opened.rig.pump(TALK);
    return opened;
  }

  // catches: a long phrase is only ended by the service, so nothing is translated until the speaker stops
  it('ends the piece at a short pause after a clause, as a finished phrase', async () => {
    const { rig, session } = await talking('we looked at the report,');
    assert.equal(session.commitChunks.length, 0, 'the piece was ended while the speaker was talking');
    await rig.quiet(SHORT_PAUSE);
    await rig.tape.waitForCount('committed', 1, 2000);
    assert.deepEqual(committedTexts(rig.tape), ['we looked at the report,']);
    assert.equal(field(rig.tape.named('committed')[0], 'cause'), 'finalize');
    await rig.quiet(SHORT_PAUSE);
    await quietFor(200);
    assert.equal(session.commitChunks.length, 1);
  });

  // catches: every pause ends a piece, so a number or an unfinished thought is cut in half
  for (const [what, text] of [['a number', 'it will cost us 25'], ['a number and a comma', 'it will cost us 25,'], ['words with no clause end', 'and then we decided to']] as const) {
    it(`does not end the piece at a short pause after ${what}`, async () => {
      const { rig, session } = await talking(text);
      await rig.quiet(SHORT_PAUSE);
      await quietFor(200);
      assert.equal(session.commitChunks.length, 0);
    });
  }

  // catches: a speaker whose text has no clause ends is never heard before the safeguard
  it('ends a much longer piece at a longer pause even with no clause end, and never after a number', async () => {
    const words = await talking('and then we decided to');
    await quietFor(300);
    await words.rig.quiet(LONG_PAUSE);
    await words.rig.tape.waitForCount('committed', 1, 2000);
    const number = await talking('it will cost us 25');
    await quietFor(300);
    await number.rig.quiet(LONG_PAUSE);
    await quietFor(200);
    assert.equal(number.session.commitChunks.length, 0);
  });

  /** Someone says this for so many half seconds, and the text is older than the pause that follows. */
  async function saying(text: string, halves = 4, turnProbability?: number): Promise<Opened> {
    const opened = await open({ safeguard: 'accept' }, { pieceAfterMs: 5000 });
    opened.session.partial(text, turnProbability);
    for (let i = 0; i < halves; i++) await opened.rig.pump(TALK);
    await opened.rig.tape.waitForCount('partial', 1, 2000);
    await quietFor(600);
    return opened;
  }

  // catches: a finished sentence waits for the service, which adds a second to every reply
  it('ends a finished sentence at a pause long before a piece is old enough', async () => {
    const { rig, session } = await saying('we agree with all of it.');
    await rig.quiet(LONG_PAUSE);
    await rig.tape.waitForCount('committed', 1, 2000);
    assert.deepEqual(committedTexts(rig.tape), ['we agree with all of it.']);
    assert.equal(session.commitChunks.length, 1);
  });

  // catches: the service is asked to end what it is ending already, finds no sound left to end and closes the session
  it('leaves a phrase to the service once the service is sure that it is over', async () => {
    const { rig, session } = await saying('we agree with all of it.', 4, 0.93);
    await rig.quiet(LONG_PAUSE);
    await quietFor(200);
    assert.equal(session.commitChunks.length, 0);
  });

  // catches: a word the service drafts over a quiet moment is made a phrase, and the quiet after it brings the next one
  for (const [what, text, halves] of [['a word nobody had the time to say', 'Yes.', 1], ['a thought broken off', 'I am just reading here and it...', 4]] as const) {
    it(`leaves ${what} to the service`, async () => {
      const { rig, session } = await saying(text, halves);
      await rig.quiet(LONG_PAUSE);
      await quietFor(200);
      assert.equal(session.commitChunks.length, 0);
    });
  }

  // catches: the text of before the pause is taken for all that was said, so the last words are cut off into a phrase of their own
  it('waits at a short pause for text as new as the pause', async () => {
    const { rig, session } = await saying('we agree.');
    await rig.quiet(SHORT_PAUSE);
    await quietFor(100);
    assert.equal(session.commitChunks.length, 0, 'the phrase was ended on old text');
    session.partial('we agree. on Monday.');
    await rig.tape.waitForCount('partial', 2, 2000);
    await rig.quiet(SHORT_PAUSE);
    await rig.tape.waitForCount('committed', 1, 2000);
    assert.deepEqual(committedTexts(rig.tape), ['we agree. on Monday.']);
  });

  // catches: the pause is not reported, or reported again with every chunk of it
  it('reports the open text once at a pause, and again only when it changed', async () => {
    const { rig, session } = await saying('and then we decided to');
    assert.equal(rig.tape.named('paused').length, 0, 'reported while the speaker was talking');
    await rig.quiet(SHORT_PAUSE);
    await rig.tape.waitForCount('paused', 1, 2000);
    await rig.quiet(4800);
    await quietFor(50);
    assert.deepEqual(rig.tape.named('paused').map((p) => field(p, 'text')), ['and then we decided to']);
    session.partial('and then we decided to go');
    await rig.tape.waitForCount('paused', 2, 2000);
    assert.equal(field(rig.tape.named('paused')[1], 'text'), 'and then we decided to go');
  });

  it('leaves a short phrase to the service', async () => {
    const { rig, session } = await open({ safeguard: 'accept' }, { pieceAfterMs: 5000 });
    session.partial('we looked at the report,');
    await rig.pump(TALK);
    await rig.quiet(LONG_PAUSE);
    await quietFor(200);
    assert.equal(session.commitChunks.length, 0);
  });
});

describe('scribe safeguard commit for a long speaker', () => {
  // catches: safeguard sent every few seconds
  it('sends exactly one empty commit chunk after the configured age and accepts the answer', async () => {
    const { rig, session } = await open({ safeguard: 'accept' }, { profile: FAST_PROFILE });
    session.partial('first words');
    await session.waitForCommitChunks(1, 4000);
    await rig.tape.waitForCount('committed', 1, 3000);
    const chunk = session.commitChunks[0];
    assert.equal(chunk.bytes.length, 0);
    assert.equal(chunk.commit, true);
    assert.equal(chunk.sampleRate, 48000);
    assert.equal(session.commitChunks.length, 1);
    assert.deepEqual(committedTexts(rig.tape), ['first words']);
    assert.deepEqual(reasonsOf(rig.tape, 'health'), []);
  });

  it('arms the safeguard again after a commit arrives', async () => {
    const { rig, session } = await open({ safeguard: 'accept' }, { profile: FAST_PROFILE });
    session.partial('one');
    await rig.tape.waitForCount('committed', 1, 4000);
    await rig.pump(24000);
    session.partial('two');
    await session.waitForCommitChunks(2, 4000);
    await rig.tape.waitForCount('committed', 2, 3000);
  });

  // catches: an unanswered safeguard is retried in a burst
  it('raises one visible fault when the commit is ignored, sends no more, keeps the session and keeps every word', async () => {
    const { rig, session } = await open({ safeguard: 'ignore' }, { profile: FAST_PROFILE });
    session.partial('long monologue');
    await session.waitForCommitChunks(1, 4000);
    await waitFor(() => reasonsOf(rig.tape, 'health').includes('commit_safeguard_unavailable'), 3000, 'the safeguard fault');
    await quietFor(900);
    assert.equal(session.commitChunks.length, 1);
    assert.equal(session.peer.readyState, 1);
    assert.equal(reasonsOf(rig.tape, 'health').filter((reason) => reason === 'commit_safeguard_unavailable').length, 1);
    session.commit('long monologue continues');
    await rig.tape.waitForCount('committed', 1, 3000);
    assert.deepEqual(committedTexts(rig.tape), ['long monologue continues']);
  });

  it('treats an invalid request answer as the same visible fault without ending the session', async () => {
    const { rig, session } = await open({ safeguard: 'refuse_invalid_request' }, { profile: FAST_PROFILE });
    session.partial('long monologue');
    await waitFor(() => reasonsOf(rig.tape, 'health').includes('commit_safeguard_unavailable'), 4000, 'the safeguard fault');
    await quietFor(700);
    assert.equal(session.commitChunks.length, 1);
    assert.equal(session.peer.readyState, 1);
  });

  // catches: the closing answer to a crossed commit is taken for a refusal that leaves the session open
  it('reports a throttled commit as the end of the session, which the service closes', async () => {
    const { rig, session } = await open({ safeguard: 'refuse_throttled' }, { profile: FAST_PROFILE });
    session.partial('long monologue');
    await rig.tape.waitForCount('vendor_error', 1, 4000);
    assert.equal(field(rig.tape.named('vendor_error')[0], 'type'), 'commit_throttled');
    assert.equal(field(rig.tape.named('vendor_error')[0], 'fatal'), true);
    assert.equal(reasonsOf(rig.tape, 'health').includes('commit_safeguard_unavailable'), false);
  });

  // catches: a commit the adapter did not ask for is treated as an error
  it('handles a commit started by the service exactly like any other commit', async () => {
    const { rig, session } = await open({ autoCommitAudioSeconds: 0.3 });
    session.partial('words in progress');
    await rig.pump(14400);
    await rig.tape.waitForCount('committed', 1, 3000);
    assert.deepEqual(committedTexts(rig.tape), ['words in progress']);
    assert.deepEqual(reasonsOf(rig.tape, 'vendor_error'), []);
  });
});

describe('a repeated partial is still open speech', () => {
  // catches: a partial repeated unchanged is taken as the speaker's committed words
  it('commits nothing when the same partial comes twice', async () => {
    const { rig, session } = await open({ safeguard: 'accept' });
    session.partial('we will ship on friday');
    await rig.tape.waitForCount('partial', 1, 3000);
    session.partial('we will ship on friday');
    await quietFor(400);
    assert.equal(rig.tape.count('committed'), 0);
  });
});

describe('scribe drain waits for the provider, not for a timer', () => {
  // catches: an unanswered drain commit is given up after a fixed 300 ms instead of the configured reply bound
  it('waits the configured reply bound for an unanswered drain commit before reporting it', async () => {
    const { rig, session } = await open({ safeguard: 'ignore' }, { profile: { safeguard_after_ms: 20_000, safeguard_reply_timeout_ms: 1500 } });
    session.partial('closing words');
    await rig.tape.waitForCount('partial', 1, 3000);
    // the drain itself ends on the owner's bound, not here
    rig.drain().catch(() => undefined);
    await session.waitForCommitChunks(1, 3000);
    await quietFor(700);
    assert.ok(!reasonsOf(rig.tape, 'health').includes('commit_safeguard_unavailable'), 'the drain commit was given up before its reply bound');
    await waitFor(() => reasonsOf(rig.tape, 'health').includes('commit_safeguard_unavailable'), 4000, 'the unanswered drain commit reported');
  });

  // catches: the drain right after a phrase the service ended is answered by a closed connection and never completes
  it('is drained when the last commit crosses one of the service and no text is open', async () => {
    const { rig, session } = await open({ safeguard: 'accept' });
    await rig.pump(24000);
    session.partial('closing words');
    session.commit('closing words');
    session.timestamps(0, 'closing words', WORDS);
    session.diarized(0, 'closing words', WORDS);
    await rig.tape.waitForCount('metadata', 2, 3000);
    await rig.drain();
    assert.equal(rig.tape.count('drained'), 1);
    assert.equal(rig.tape.count('vendor_error'), 0);
    assert.deepEqual(committedTexts(rig.tape), ['closing words']);
  });

  // catches: close at the first final plus 300 ms
  it('sends one commit, and reports drained only after the commit and the delayed metadata arrived', async () => {
    const { rig, session } = await open({ safeguard: 'accept' });
    session.partial('closing words');
    await rig.tape.waitForCount('partial', 1, 3000);
    const draining = rig.drain();
    await session.waitForCommitChunks(1, 3000);
    await rig.tape.waitForCount('committed', 1, 3000);
    await quietFor(400);
    assert.equal(rig.tape.count('drained'), 0, 'drained before the metadata of the last commit');
    assert.equal(session.peer.readyState, 1);
    session.timestamps(0, 'closing words', WORDS);
    session.diarized(0, 'closing words', WORDS);
    await draining;
    assert.equal(session.commitChunks.length, 1);
    assert.equal(rig.tape.count('drained'), 1);
  });
});
