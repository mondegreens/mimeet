// What happens to a phrase when something goes wrong exactly while it is being handled: the disk is slow or refuses, the language
// arrives in the middle, a step fails in a way nobody expected. Failures a person meets: one side goes silent for the rest of the
// call, the last phrase waits until somebody speaks again, Play Again loses the phrase together with its mark, a line whose
// translation was never heard looks like every other line.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { dispositions, startTranslating, withWorker, type LaneName, type WorkerRig } from './fixtures/worker-rig.ts';
import { BOTH, echo, heard, HEARING, phrase, random, replay, run, saidCount, sampleNow, toldUnsaid, wait } from './fixtures/phrases.ts';
import type { JournalRecord } from './fixtures/journal-memory.ts';
import type { AnthropicCall } from './mock-vendors/anthropic.ts';
import { VoiceMarks, type VoiceMark } from '../../../engine/src/voice/marks.ts';
import { waitFor } from './fixtures/wait.ts';

type Commit = (lane: string, records: JournalRecord[]) => Promise<number[]>;
/** Runs `around` instead of the journal's own write; `write` is that write. */
function aroundCommits(rig: WorkerRig, around: (records: JournalRecord[], write: () => Promise<number[]>) => Promise<number[]>): void {
  const journal = rig.journal as unknown as { commit: Commit }, commit = journal.commit.bind(rig.journal);
  journal.commit = (lane, records) => around(records, () => commit(lane, records));
}
const refusal = (reason: string): Error => Object.assign(new Error(reason), { reason });
/** The first write holding such a record is stored, but its reply is lost. */
function loseReply(rig: WorkerRig, holds: (record: JournalRecord) => boolean): void {
  let lost = false;
  aroundCommits(rig, async (records, write) => {
    const cursors = await write();
    if (lost || !records.some(holds)) return cursors;
    lost = true;
    await wait(50);
    throw refusal('journal_timeout');
  });
}
const refuseOnce = (rig: WorkerRig, kind: JournalRecord['kind']) =>
  rig.journal.failWhen((_lane, command) => command.op === 'commit' && command.records.some((r) => r.kind === kind), 'journal_timeout', 1);
const payload = (record: JournalRecord) => record.payload as { last?: boolean; state?: string };

const OWN = 'мы посмотрели на этот план вместе, и нам кажется, что он хороший, поэтому давайте начнём с первой его части';
const REWORDED = 'мы посмотрели вместе этот план, и нам кажется, что он очень хороший, поэтому давайте начнём с первой части';
const inParts = { script: (call: AnthropicCall) => (call.source === OWN ? { kind: 'translated' as const, target_text: REWORDED } : echo(call)), chunkMs: 15, chunkChars: 6 };

describe('a side never goes silent because of one phrase', { concurrency: 8 }, () => {
  it('when the language turns out to be the listener\'s own while the first translated words are being saved', run({ anthropic: inParts }, async (rig) => {
    await startTranslating(rig, HEARING);
    // the translation of the first phrase sounds over it, so the listener has it from the voice alone
    const at = sampleNow();
    let said: Awaited<ReturnType<typeof phrase>> | null = null, told = false;
    aroundCommits(rig, async (records, write) => {
      const cursors = await write();
      if (told || !said || !records.some((r) => r.kind === 'target_range' && payload(r).last === false)) return cursors;
      told = true;
      void rig.worker.metadata('listen', { final: said.key, revision: 1, kind: 'timestamps', received_host_ns: String(process.hrtime.bigint()), language: { bcp47: 'ru', vendor_code: 'ru' },
        words: OWN.split(' ').map((text, i) => ({ text, start_frame: at + i * 12000, end_frame: at + (i + 1) * 12000 - 1, type: 'word', speaker_id: 's', logprob: null })) }, said.final, said.cursor);
      return cursors;
    });
    // the first phrase places the talk after the moment translation was turned on; later ones need no times to be translated
    await phrase(rig, 'listen', 'one one');
    await saidCount(rig, 1);
    said = await phrase(rig, 'listen', OWN, { words: false });
    await waitFor(() => told, 5000, 'the first translated words saved');
    await phrase(rig, 'listen', 'two two');
    await phrase(rig, 'listen', 'three three');
    await saidCount(rig, 4);
    assert.deepEqual(heard(rig, 'listen'), ['to one one', OWN, 'to two two', 'to three three']);
  }));

  it('when the first translated words are saved but the reply to that write is lost', run({ anthropic: { ...inParts, script: (call) => (call.source?.startsWith('we looked') ? { kind: 'translated', target_text: REWORDED } : echo(call)) } }, async (rig) => {
    await startTranslating(rig, HEARING);
    loseReply(rig, (r) => r.kind === 'target_range' && payload(r).last === false);
    await phrase(rig, 'listen', 'we looked at the plan together, and it seems good to us, so let us begin with its first part');
    await phrase(rig, 'listen', 'two two');
    await saidCount(rig, 2);
    assert.equal(heard(rig, 'listen').join(' | '), `${REWORDED} | to two two`);
  }));

  it('when saving one phrase fails for a reason that will not pass: it is marked, the original returns, the rest is said', run({ anthropic: { script: echo } }, async (rig) => {
    await startTranslating(rig, HEARING);
    aroundCommits(rig, (records, write) => (records.some((r) => r.kind === 'target_range' && JSON.stringify(r.payload).includes('two two')) ? Promise.reject(refusal('decode_error')) : write()));
    for (const text of ['one one', 'two two', 'three three']) await phrase(rig, 'listen', text);
    await saidCount(rig, 2);
    assert.deepEqual(heard(rig, 'listen'), ['to one one', 'to three three']);
    assert.deepEqual(toldUnsaid(rig).map((u) => u.reason), ['decode_error']);
    assert.equal(rig.capture.of('cancel_lane').length, 1, 'the original did not return');
  }));

  it('when the translator call itself breaks', () => withWorker({ anthropic: { script: echo } }, async (rig) => {
    await startTranslating(rig, HEARING);
    const keys = (rig.worker as { d: { keys: { get(vendor: string): string | null } } }).d.keys, get = keys.get.bind(keys);
    let broken = true;
    keys.get = (vendor) => { if (broken && vendor === 'anthropic') { broken = false; throw refusal('decode_error'); } return get(vendor); };
    for (const text of ['one one', 'two two']) await phrase(rig, 'listen', text);
    await saidCount(rig, 1);
    assert.deepEqual(heard(rig, 'listen'), ['to two two']);
    assert.equal(toldUnsaid(rig).length, 1);
  }));
});

describe('a phrase the disk could not take at once is not forgotten', { concurrency: 8 }, () => {
  for (const kind of ['target_range', 'output_lease'] as const) {
    it(`is said although nobody speaks after it (${kind})`, run({ anthropic: { script: echo } }, async (rig) => {
      await startTranslating(rig, HEARING);
      await phrase(rig, 'listen', 'one one');
      await saidCount(rig, 1);
      refuseOnce(rig, kind);
      await phrase(rig, 'listen', 'two two');
      await saidCount(rig, 2, 4000);
      assert.deepEqual(heard(rig, 'listen'), ['to one one', 'to two two']);
    }));
  }

  it('is marked although the disk refused the mark at first, and holds nobody up', run({ anthropic: { script: (call) => (call.source === 'two two' ? { kind: 'refusal' } : echo(call)) } }, async (rig) => {
    await startTranslating(rig, HEARING);
    const rule = rig.journal.failWhen((_lane, command) => command.op === 'commit' && command.records.some((r) => r.kind === 'disposition' && payload(r).state === 'faulted'), 'journal_timeout', 2);
    for (const text of ['one one', 'two two', 'three three']) await phrase(rig, 'listen', text);
    await saidCount(rig, 2);
    assert.deepEqual(heard(rig, 'listen'), ['to one one', 'to three three']);
    await waitFor(() => toldUnsaid(rig).length === 1, 6000, 'the mark');
    assert.equal(rule.remaining, 0);
    assert.equal(rig.anthropic.calls.filter((call) => call.source === 'two two').length <= 2, true, 'a refused phrase was paid for again');
  }));

  it('its mark reaches main although the reply to that write was lost and later ones overtook it', run({ anthropic: { script: (call) => (call.source === 'two two' ? { kind: 'refusal' } : echo(call)) } }, async (rig) => {
    await startTranslating(rig, HEARING);
    const told: string[] = [];
    await (rig.worker as any).d.outbox.attach({ send: (m: any) => { if (m.type === 'source_event' && m.event.kind === 'unsaid') told.push(m.event.reason); return true; }, close() { /* nothing to close */ } }, 'main-1', 0);
    loseReply(rig, (r) => r.kind === 'disposition' && payload(r).state === 'faulted');
    for (const text of ['one one', 'two two', 'three three']) await phrase(rig, 'listen', text);
    const [lane] = ['listen'] as const;
    await rig.worker.commitUsage([{ usage_id: 'later', idempotency_key: 'later', call_id: 'call-1', lane, provider: 'elevenlabs', model: 'm', endpoint: 'e', voice_id: null, kind: 'recognition', role: 'primary', quantity: 1,
      unit: 'audio_seconds', cumulative_watermark: 1, exact: false, price_version: null }]);
    await saidCount(rig, 2);
    await waitFor(() => told.length > 0, 4000, 'main told that the phrase was not heard');
    assert.deepEqual([...new Set(told)], ['translation_refused']);
  }));
});

describe('Play Again', { concurrency: 8 }, () => {
  const marksOf = (rig: WorkerRig): VoiceMark[] => {
    const marks = new VoiceMarks();
    for (const { event } of rig.voiceEvents) if (event.type === 'translation_done' && event.doubt) marks.doubt({ lane: 'listen', final_ids: event.final_ids, doubt: event.doubt });
    for (const unsaid of toldUnsaid(rig)) marks.unsaid(unsaid as never);
    for (const { event } of rig.voiceEvents) if (event.type === 'replayed') marks.replayed({ lane: 'listen', admission_id: event.admission_id });
    return marks.all();
  };
  for (const [label, landed] of [['refuses it', false], ['saves it but its reply is lost', true]] as const) {
    it(`when the disk ${label}: the mark stays, and a second press says the phrase once`, () => {
      let refuses = true;
      return withWorker({ anthropic: { script: (call) => (call.source === 'two two' && refuses ? { kind: 'refusal' } : echo(call)) } }, async (rig) => {
        await startTranslating(rig, HEARING);
        for (const text of ['one one', 'two two']) await phrase(rig, 'listen', text);
        await waitFor(() => toldUnsaid(rig).length === 1, 8000, 'the phrase marked');
        refuses = false;
        if (landed) loseReply(rig, (r) => r.kind === 'admission'); else refuseOnce(rig, 'admission');
        const id = toldUnsaid(rig)[0]!.admission_id;
        await replay(rig, 'listen', id);
        assert.deepEqual(marksOf(rig).map((m) => m.mark), ['not_heard'], 'the mark went although nothing was said');
        await replay(rig, 'listen', id);
        await saidCount(rig, 2);
        await wait(200);
        assert.deepEqual(heard(rig, 'listen'), ['to one one', 'to two two']);
        assert.deepEqual(marksOf(rig), []);
        assert.equal(new Set(rig.journal.eventsOfKind('admission').map((e) => e.key)).size, 3, 'the same replay was admitted twice');
      });
    });
  }

  it('of a phrase with a doubtful number leaves the line marked as doubtful, for a window that was away too', run({ translations: { 'it costs 1,000 now': 'сейчас это стоит 10 000' }, autoRender: false }, async (rig) => {
    await startTranslating(rig, HEARING);
    await phrase(rig, 'listen', 'it costs 1,000 now');
    for (const attempt of [0, 1]) {
      await waitFor(() => rig.capture.playOrder('listen').length > attempt, 8000, `attempt ${attempt} at capture`);
      rig.worker.captureFault({ type: 'capture_fault', scope: 'listen', reason: 'pcm_file_unavailable', parent_key: rig.capture.playOrder('listen')[attempt], accepted_frames: 0 });
    }
    await waitFor(() => toldUnsaid(rig).length === 1, 8000, 'the phrase marked');
    await replay(rig, 'listen', toldUnsaid(rig)[0]!.admission_id);
    assert.deepEqual(marksOf(rig).map((m) => m.mark), ['numbers']);
    const before = rig.voiceEvents.length;
    rig.worker.replayMarks();
    assert.deepEqual(rig.voiceEvents.slice(before).map(({ event }) => [event.type, event.again]), [['translation_done', true], ['replayed', true]]);
  }));
});

describe('a phrase that may repeat earlier words after a lost connection', { concurrency: 8 }, () => {
  it('is not spoken unasked, its line is marked, and Play Again says it', run({ anthropic: { script: echo } }, async (rig) => {
    await startTranslating(rig, HEARING);
    await phrase(rig, 'listen', 'one one');
    const doubtful = await phrase(rig, 'listen', 'two two', { words: false }).then((said) => said);
    await saidCount(rig, 2);
    const id = { ...doubtful.final.id, provider_segment_index: 77 }, final = { ...doubtful.final, id, source_event_id: 'final:again', immutable_text: 'three three' };
    await rig.worker.withheld('listen', final, 900);
    await waitFor(() => toldUnsaid(rig).length === 1, 3000, 'the line marked');
    assert.equal(toldUnsaid(rig)[0]!.reason, 'handoff_timing_unknown');
    assert.equal(heard(rig, 'listen').length, 2);
    await replay(rig, 'listen', toldUnsaid(rig)[0]!.admission_id);
    await saidCount(rig, 3);
    assert.deepEqual(heard(rig, 'listen'), ['to one one', 'to two two', 'to three three']);
  }));

  it('is left alone on a side that is not translated', run({}, async (rig) => {
    await startTranslating(rig, HEARING);
    const said = await rig.say('speak', 'one one');
    await rig.worker.withheld('speak', { ...said.final, id: { ...said.final.id, provider_segment_index: 77 } }, 900);
    await wait(100);
    assert.deepEqual(toldUnsaid(rig), []);
  }));
});

/** Every phrase carries a mark of its own, so what was heard is told from the sound given to capture alone. */
const NAME = /phr[a-z]{2}x/g;
describe('a lively two-sided talk where services fail and the disk is slow, refuses writes or loses replies', { concurrency: 8 }, () => {
  for (let seed = 1; seed <= 24; seed++) {
    it(`every phrase is heard once and in order, or its line is marked: mix ${seed}`, async () => {
      const next = random(seed), fate = new Map<string, string>(), lines = new Map<string, string>(), order: Record<LaneName, string[]> = { speak: [], listen: [] };
      await withWorker({
        tunables: { 'voice.translator_timeout_ms': 1200 }, dialogue: { framesPerChar: 40, delayMs: (text) => text.length * 7 % 50 },
        anthropic: { chunkMs: 12, chunkChars: 8, script: (call) => {
          const id = call.source?.match(NAME)?.[0] ?? '', target_text = `${id} и мы посмотрели, на этот план вместе, и он хороший, поэтому начнём с первой части`;
          return fate.get(id) === 'refuse' ? { kind: 'refusal' } : fate.get(id) === 'hang' ? { kind: 'hang' } : { kind: 'translated', target_text };
        } },
      }, async (rig) => {
        await startTranslating(rig, BOTH);
        aroundCommits(rig, async (_records, write) => {
          const trouble = next();
          if (trouble < 0.02) throw refusal('journal_timeout');
          const cursors = await write();
          await wait(next() * 40);
          if (trouble > 0.98) throw refusal('journal_timeout');
          return cursors;
        });
        for (let i = 0; i < 24; i++) {
          const lane: LaneName = next() < 0.4 ? 'speak' : 'listen', id = `phr${String.fromCharCode(97 + Math.floor(i / 26), 97 + i % 26)}x`, trouble = next();
          fate.set(id, trouble < 0.05 ? 'refuse' : trouble < 0.08 ? 'hang' : 'ok');
          const russian = (next() < 0.25) === (lane === 'listen');
          if (next() < 0.06) rig.dialogue.failNext({ code: 'internal_error', afterAudioMessages: next() < 0.5 ? 0 : 1 });
          order[lane].push(id);
          const said = await phrase(rig, lane, russian ? `${id} давайте начнём, и потом посмотрим на план вместе, и решим` : `${id} let us begin, and then look at the plan, and decide`,
            { ms: 1 + next() * 500, language: russian ? 'ru' : 'en', words: next() > 0.05 });
          lines.set(said.key, id);
          await wait(next() * 60);
        }
        const marked = () => new Set(toldUnsaid(rig).flatMap((u) => u.final_ids.map((key) => lines.get(key))));
        const sounded = (lane: LaneName) => heard(rig, lane).flatMap((text) => text.match(NAME) ?? []);
        const missing = () => (['speak', 'listen'] as const).flatMap((lane) => order[lane].filter((id) => !sounded(lane).includes(id) && !marked().has(id)));
        await waitFor(() => missing().length === 0, 8000, 'every phrase heard or marked').catch(() => undefined);
        assert.deepEqual(missing(), [], 'neither heard nor marked');
        await waitFor(() => dispositions(rig).length >= 24, 8000, 'every phrase settled');
        for (const lane of ['speak', 'listen'] as const) {
          const said = sounded(lane), at = said.map((id) => order[lane].indexOf(id));
          assert.equal(new Set(said).size, said.length, `${lane}: heard twice: ${said.join(' ')}`);
          assert.deepEqual(at, [...at].sort((x, y) => x - y), `${lane}: out of order`);
        }
      });
    });
  }
});
