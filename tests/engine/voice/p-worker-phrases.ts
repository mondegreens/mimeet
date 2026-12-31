// Every phrase said while translation is on, followed to the ear: finals shaped as the recognizer really sends them (no time and no
// language at first, both in a later message), and results read from the sound given to capture, never from the text sent to the
// voice. Failures a person meets: two phrases heard in the wrong order, a phrase silently missing, a phrase heard twice, silence
// instead of the original after a failure, a phrase nobody can ask for again, their own language spoken back in a translation.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { dispositions, laneDesired, SAMPLE_RATE, startTranslating, withWorker, type LaneName, type WorkerRig, type WorkerRigOptions } from './fixtures/worker-rig.ts';
import type { AnthropicCall, AnthropicReply } from './mock-vendors/anthropic.ts';
import { BOTH, echo, heard, HEARING, phrase, random, replay, run, saidCount, sampleNow, toldUnsaid, wait, type Said } from './fixtures/phrases.ts';
import { waitFor, waitForValue } from './fixtures/wait.ts';
import { VoiceMarks } from '../../../engine/src/voice/marks.ts';

describe('phrases are heard in the order they were said', { concurrency: 8 }, () => {
  // catches: every final is translated, so a drawn out "m-m-m" is read out loud
  it('and a sound drawn out between them is not spoken', run({ anthropic: { script: echo } }, async (rig) => {
    await startTranslating(rig, HEARING);
    await phrase(rig, 'listen', 'We can start.');
    await phrase(rig, 'listen', 'M-m-m...');
    await phrase(rig, 'listen', 'On Monday.');
    await saidCount(rig, 2);
    assert.deepEqual(heard(rig, 'listen'), ['to We can start.', 'to On Monday.']);
    assert.deepEqual(rig.anthropic.calls.map((call) => call.source), ['We can start.', 'On Monday.']);
  }));

  for (const lane of ['speak', 'listen'] as const) {
    it(`when the first one's words come later than the next one's (${lane})`, run({ anthropic: { script: echo } }, async (rig) => {
      await startTranslating(rig, BOTH);
      await phrase(rig, lane, 'one one', { ms: 300 });
      await phrase(rig, lane, 'two two');
      await saidCount(rig, 2);
      assert.deepEqual(heard(rig, lane), ['to one one', 'to two two']);
    }));

    it(`when the voice is slow on the first one and quick on the next (${lane})`, run({ anthropic: { script: echo }, tunables: { 'voice.output_deadline_ms': 3000 }, dialogue: { delayMs: (text) => (text.includes('one') ? 200 : 0) } }, async (rig) => {
      await startTranslating(rig, BOTH);
      await phrase(rig, lane, 'one one');
      await phrase(rig, lane, 'two two');
      await saidCount(rig, 2);
      assert.deepEqual(heard(rig, lane), ['to one one', 'to two two']);
    }));
  }

  it('when the words of one phrase never come', run({ anthropic: { script: echo } }, async (rig) => {
    await startTranslating(rig, HEARING);
    await phrase(rig, 'listen', 'one one', { words: false });
    await phrase(rig, 'listen', 'two two');
    await saidCount(rig, 2);
    assert.deepEqual(heard(rig, 'listen'), ['to one one', 'to two two']);
  }));

  it('when the disk cannot take one of them for a while', run({ anthropic: { script: echo } }, async (rig) => {
    await startTranslating(rig, HEARING);
    await phrase(rig, 'listen', 'zero zero');
    const rule = rig.journal.failWhen((_lane, command: any) => JSON.stringify(command).includes('"admission:'), 'journal_timeout', 1);
    await phrase(rig, 'listen', 'one one').catch(() => undefined);
    rig.journal.stopFailing(rule);
    await phrase(rig, 'listen', 'two two');
    await saidCount(rig, 3);
    assert.deepEqual(heard(rig, 'listen'), ['to zero zero', 'to one one', 'to two two']);
  }));

  for (const seed of [1, 2, 3, 4, 5, 6]) {
    it(`in a lively two-sided talk where every service answers at its own pace, mix ${seed}`, run({
      anthropic: { script: async (call) => { await wait((call.source ?? '').length % 7 * 6); return echo(call); } },
      dialogue: { framesPerChar: 200, delayMs: (text) => text.length * 13 % 60 },
    }, async (rig) => {
      await startTranslating(rig, BOTH);
      const next = random(seed), said: Record<LaneName, string[]> = { speak: [], listen: [] };
      for (let i = 0; i < 40; i++) {
        const lane: LaneName = next() < 0.5 ? 'speak' : 'listen';
        const text = `${lane}${i} ${'word '.repeat(1 + Math.floor(next() * 8))}`.trim();
        said[lane].push(text);
        await phrase(rig, lane, text, { ms: Math.floor(next() * 120), words: next() > 0.1 });
        await wait(next() < 0.3 ? 40 : 0);
      }
      await saidCount(rig, 40, 15000);
      for (const lane of ['speak', 'listen'] as const) assert.deepEqual(heard(rig, lane), said[lane].map((text) => `to ${text}`), lane);
    }));
  }

  it('when many wait for a slow listener: none is refused for lack of room, none is lost', run({ anthropic: { script: echo }, autoRender: false, dialogue: { framesPerChar: 40 } }, async (rig) => {
    await startTranslating(rig, HEARING);
    const texts = Array.from({ length: 40 }, (_, i) => `phrase${i} here`);
    for (const text of texts) await phrase(rig, 'listen', text);
    await waitFor(() => rig.capture.parentEnds().length >= 14, 8000, 'the queue at capture filled');
    await wait(200);
    const played = new Set<string>();
    await waitFor(() => {
      for (const end of rig.capture.parentEnds()) {
        if (played.has(end.parent_key)) continue;
        played.add(end.parent_key);
        void rig.capture.deliverTerminal(end.parent_key, { rendered: Number(end.final_frame_count) });
      }
      return dispositions(rig, 'said').length >= 40;
    }, 15000, 'all forty phrases said');
    assert.deepEqual(heard(rig, 'listen'), texts.map((text) => `to ${text}`));
  }));
});

describe('a phrase that cannot be translated or spoken', { concurrency: 8 }, () => {
  for (const [label, bad, reason] of [
    ['is refused by the translator', { kind: 'refusal' }, 'translation_refused'],
    ['hangs in the translator', { kind: 'hang' }, 'translation_timeout'],
  ] as [string, AnthropicReply, string][]) {
    it(`${label}: the original returns, the window is told, the next phrase is heard, a replay says it`, run({
      anthropic: { script: (call) => (call.source === 'two two' && !healed.has(reason) ? bad : echo(call)) }, tunables: { 'voice.translator_timeout_ms': 200 },
    }, async (rig) => {
      await startTranslating(rig, HEARING);
      for (const text of ['one one', 'two two', 'three three']) await phrase(rig, 'listen', text);
      await saidCount(rig, 2);
      assert.deepEqual(heard(rig, 'listen'), ['to one one', 'to three three']);
      const order = rig.capture.sent.filter((m) => m.type === 'cancel_lane' || (m.type === 'pcm_block' && m.block.first_frame === 0)).map((m) => m.type);
      assert.deepEqual(order, ['pcm_block', 'cancel_lane', 'pcm_block'], 'the original must return after the first phrase and before the third');
      const back = rig.capture.of('cancel_lane')[0]!;
      assert.equal(back.lane, 'listen');
      assert.deepEqual(back.cancelled_parents, [], 'the return of the original must not cut what is still playing');
      const [unsaid] = toldUnsaid(rig);
      assert.equal(unsaid?.reason, reason);
      healed.add(reason);
      await replay(rig, 'listen', unsaid!.admission_id);
      await saidCount(rig, 3);
      assert.deepEqual(heard(rig, 'listen'), ['to one one', 'to three three', 'to two two']);
    }));
  }
  const healed = new Set<string>();

  it('is shown as not said on Speak too, and never switches the other direction', run({ anthropic: { script: (call) => (call.source === 'two two' ? { kind: 'refusal' } : echo(call)) } }, async (rig) => {
    await startTranslating(rig, BOTH);
    await phrase(rig, 'speak', 'two two');
    await waitFor(() => toldUnsaid(rig).length === 1, 8000, 'the window told');
    assert.equal(rig.capture.of('cancel_lane').length, 0);
  }));

  it('is marked on its own transcript line, and Play Again, pressed twice, takes the mark away and says it once', run({ anthropic: { script: (call) => (call.source === 'two two' && !healed.has('mark') ? { kind: 'refusal' } : echo(call)) } }, async (rig) => {
    await startTranslating(rig, HEARING);
    await phrase(rig, 'listen', 'one one');
    const failed = await phrase(rig, 'listen', 'two two');
    await waitFor(() => toldUnsaid(rig).length === 1, 8000, 'the phrase told as not heard');
    const marks = new VoiceMarks();
    assert.deepEqual(marks.unsaid(toldUnsaid(rig)[0] as never).seg_ids, [failed.final.source_event_id]);
    healed.add('mark');
    const id = toldUnsaid(rig)[0]!.admission_id;
    await Promise.all([replay(rig, 'listen', id), replay(rig, 'listen', id)]);
    const again = await waitForValue(() => rig.voiceEvents.find((e) => e.event.type === 'replayed'), 8000, 'word that it is played again');
    assert.equal(marks.replayed({ lane: 'listen', admission_id: String(again.event.admission_id) })[0]?.mark, null);
    assert.deepEqual(marks.all(), []);
    await saidCount(rig, 2);
    await wait(100);
    assert.deepEqual(heard(rig, 'listen'), ['to one one', 'to two two']);
  }));

  it('is accounted for when capture refuses its sound, and the next one is heard', run({ anthropic: { script: echo }, autoRender: false }, async (rig) => {
    await startTranslating(rig, HEARING);
    await phrase(rig, 'listen', 'one one');
    await rig.waitForParents(1);
    for (const attempt of [0, 1]) {
      await waitFor(() => rig.capture.playOrder('listen').length > attempt, 8000, `attempt ${attempt} at capture`);
      rig.worker.captureFault({ type: 'capture_fault', scope: 'listen', reason: 'pcm_file_unavailable', parent_key: rig.capture.playOrder('listen')[attempt], accepted_frames: 0 });
    }
    await waitFor(() => toldUnsaid(rig).length === 1, 8000, 'the window told');
    await phrase(rig, 'listen', 'two two');
    await waitFor(() => heard(rig, 'listen').includes('to two two'), 8000, 'the next phrase at capture');
  }));

  it('lets the original be heard while nothing can recognize the other side', run({ anthropic: { script: echo } }, async (rig) => {
    await startTranslating(rig, HEARING);
    await phrase(rig, 'listen', 'one one');
    await saidCount(rig, 1);
    rig.worker.status('listen', { provider: 'none', owner_id: '', capture_epoch: 1, health: 'down' });
    assert.equal(rig.capture.of('cancel_lane').length, 1);
    rig.worker.status('listen', { provider: 'none', owner_id: '', capture_epoch: 1, health: 'down' });
    assert.equal(rig.capture.of('cancel_lane').length, 1, 'said once');
  }));
});

describe('phrases recognized just before the worker died', { concurrency: 8 }, () => {
  /** The source path journals a final before it hands it over; the rig hands finals over itself, so it writes the same record here. */
  const journaled = async (rig: WorkerRig, said: Said): Promise<void> => {
    await rig.journal.commit('listen', [{ key: `final:${said.key}`, lane: 'listen', kind: 'source_final', payload: said.final } as never]);
  };
  const again = { lanes: { speak: laneDesired(), listen: laneDesired('translate', 'ru', 1, 'plan-listen-1') } };

  it('are said after its restart, in order, each once', run({ anthropic: { script: echo } }, async (rig) => {
    await startTranslating(rig, HEARING);
    await journaled(rig, await phrase(rig, 'listen', 'one one'));
    await saidCount(rig, 1);
    const full = rig.journal.failWhen((_lane, command: any) => JSON.stringify(command).includes('"admission:'), 'journal_timeout');
    for (const text of ['two two', 'three three']) await journaled(rig, await phrase(rig, 'listen', text, { words: false }));
    rig.journal.stopFailing(full);
    await rig.restart(again);
    await rig.routeReady('listen');
    await saidCount(rig, 3);
    await wait(100);
    assert.deepEqual(heard(rig, 'listen'), ['to one one', 'to two two', 'to three three']);
    assert.equal(dispositions(rig).length, 3);
  }));

  it('are not said twice when they are a second transcript of what was already said, nor when they came before translation was turned on', run({ anthropic: { script: echo } }, async (rig) => {
    await rig.hello();
    const early = await rig.say('listen', 'before before');
    await journaled(rig, early);
    await rig.activate('listen', 'ru');
    const copy = { ...early.final, id: { ...early.final.id, provider_segment_index: 90 }, immutable_text: 'copy copy' };
    const key = JSON.stringify([copy.id.call_id, copy.id.source_kind, copy.id.source_generation, copy.id.provider_session, 'segment', 90]);
    await rig.journal.commit('listen', [
      { key: `correction:remote:1:0:900000:${key}`, lane: 'listen', kind: 'gap', payload: { source_kind: 'remote', interval: { first: 0, end_exclusive: 900000 }, reason: 'handoff_overlap', final_ids: [key] } },
      { key: `final:${key}`, lane: 'listen', kind: 'source_final', payload: copy }] as never);
    await rig.restart(again);
    await rig.routeReady('listen');
    await wait(300);
    assert.deepEqual(heard(rig, 'listen'), []);
  }));
});

describe('speech already in the listener\'s language', { concurrency: 8 }, () => {
  // catches: the voice says again what the listener has just heard from the other side
  it('is not said again when nothing sounded over it, although its language is known only later', run({ anthropic: { script: async (call) => { await wait(150); return echo(call); } } }, async (rig) => {
    await startTranslating(rig, HEARING);
    await phrase(rig, 'listen', 'давайте начнём', { language: 'ru', ms: 40 });
    await saidCount(rig, 1);
    await wait(200);
    assert.deepEqual(heard(rig, 'listen'), []);
    assert.deepEqual(toldUnsaid(rig), []);
  }));
  // catches: a phrase the translation sounded over is taken for heard, and is lost
  it('is said by the voice, once and as it was said, when a translation sounded over it', run({ anthropic: { script: async (call) => { await wait(150); return echo(call); } } }, async (rig) => {
    await startTranslating(rig, HEARING);
    const from = sampleNow();
    await phrase(rig, 'listen', 'let us start');
    await saidCount(rig, 1);
    await phrase(rig, 'listen', 'давайте начнём', { language: 'ru', ms: 40, from });
    await saidCount(rig, 2);
    await wait(200);
    assert.deepEqual(heard(rig, 'listen'), ['to let us start', 'давайте начнём']);
  }));

  it('is still translated when the recognizer names the wrong language for another script', run({ anthropic: { script: echo } }, async (rig) => {
    await startTranslating(rig, HEARING);
    await phrase(rig, 'listen', 'let us start', { language: 'ru' });
    await saidCount(rig, 1);
    assert.deepEqual(heard(rig, 'listen'), ['to let us start']);
  }));
});

describe('a long phrase is heard while its translation is still being written', { concurrency: 8 }, () => {
  const SOURCE = 'we looked at the plan, and we think it is good, so let us begin with the first part of it';
  const TARGET = 'мы посмотрели на этот план вместе, и нам кажется, что он хороший, поэтому давайте начнём с первой его части';
  const slow = (script: (call: AnthropicCall) => AnthropicReply): WorkerRigOptions => ({ anthropic: { script, chunkMs: 25, chunkChars: 6 }, dialogue: { framesPerChar: 200 } });
  const translated = (): AnthropicReply => ({ kind: 'translated', target_text: TARGET });
  const doneAt = (rig: WorkerRig): number => rig.voiceEvents.findIndex((e) => e.event.type === 'translation_done');

  it('its first words reach capture before the translation ends, and the whole of it is said once', run(slow(translated), async (rig) => {
    await startTranslating(rig, HEARING);
    await phrase(rig, 'listen', SOURCE);
    await waitFor(() => rig.capture.of('pcm_block').length > 0, 8000, 'the first sound');
    assert.equal(doneAt(rig), -1, 'the first sound waited for the finished translation');
    await saidCount(rig, 1);
    assert.deepEqual(heard(rig, 'listen'), [TARGET]);
    assert.equal(dispositions(rig).length, 1);
  }));

  for (const [label, source, target] of [
    ['another number than the source', 'we need 20 people for the plan, and we need them all by the end of the week', 'нам нужно 30 человек для этого плана, и все они нужны до конца недели'],
    ['a sentence the source does not have', 'we looked at the plan and it is good', 'Да, конечно, очень рад это слышать. Мы посмотрели план, и он хороший'],
  ] as const) {
    it(`with ${label}, nothing is said before the finished translation was checked`, run(slow(() => ({ kind: 'translated', target_text: target })), async (rig) => {
      await startTranslating(rig, HEARING);
      await phrase(rig, 'listen', source);
      await waitFor(() => rig.dialogue.textsSent().length > 0, 8000, 'text at the voice');
      assert.equal(rig.anthropic.translationCalls().length, 2, 'it was not asked again before it was said');
      await saidCount(rig, 1);
      assert.deepEqual(heard(rig, 'listen'), [target]);
    }));
  }

  // catches: a number said in words is asked for again, or a phrase with a number is said before its whole translation is there to check
  it('with a number written in words, it is asked for once and said when its translation is finished', run(slow(() => ({ kind: 'translated', target_text: 'нам нужно двадцать человек для этого плана, и все они нужны до конца недели' })), async (rig) => {
    await startTranslating(rig, HEARING);
    await phrase(rig, 'listen', 'we need 20 people for the plan, and we need them all by the end of the week');
    await waitFor(() => rig.dialogue.textsSent().length > 0, 8000, 'text at the voice');
    assert.notEqual(doneAt(rig), -1, 'it was said before the finished translation was checked');
    await saidCount(rig, 1);
    assert.equal(rig.anthropic.translationCalls().length, 1, 'the same words were translated twice');
    assert.deepEqual(heard(rig, 'listen'), ['нам нужно двадцать человек для этого плана, и все они нужны до конца недели']);
  }));

  it('when the translation breaks off, the window is told and a replay says the whole phrase', async () => {
    let calls = 0;
    const cut = JSON.stringify({ status: 'translated', target_text: TARGET }).slice(0, 100);
    await withWorker(slow(() => (calls++ ? translated() : { kind: 'cut', text: cut })), async (rig) => {
      await startTranslating(rig, HEARING);
      await phrase(rig, 'listen', SOURCE);
      await waitFor(() => toldUnsaid(rig).length === 1, 8000, 'the window told');
      assert.equal(dispositions(rig, 'said').length, 0, 'half a phrase counted as said');
      assert.ok(TARGET.startsWith(heard(rig, 'listen')[0]!), 'what was heard is the beginning of the translation');
      await replay(rig, 'listen', toldUnsaid(rig)[0]!.admission_id);
      await saidCount(rig, 1);
      assert.equal(heard(rig, 'listen').at(-1), TARGET);
    });
  });

  it('the next phrase waits for the end of this one', run(slow((call) => (call.source === SOURCE ? translated() : echo(call))), async (rig) => {
    await startTranslating(rig, HEARING);
    await phrase(rig, 'listen', SOURCE);
    await phrase(rig, 'listen', 'two two');
    await saidCount(rig, 2);
    assert.deepEqual(heard(rig, 'listen'), [TARGET, 'to two two']);
  }));

  it('turning translation off in the middle sends nothing more to the voice or to capture', run(slow(translated), async (rig) => {
    await startTranslating(rig, HEARING);
    await phrase(rig, 'listen', SOURCE);
    await waitFor(() => rig.capture.of('pcm_block').length > 0, 8000, 'the first sound');
    await rig.worker.laneStop({ type: 'lane_stop', request_id: 's', control_id: 's', lane: 'listen', mode: 'off', at_block: 0 });
    const blocks = rig.capture.of('pcm_block').length, texts = rig.dialogue.textsSent().length;
    await wait(700);
    assert.equal(rig.capture.of('pcm_block').length, blocks);
    assert.equal(rig.dialogue.textsSent().length, texts);
  }));

  it('a worker that dies in the middle says the phrase whole after its restart, when none of it was heard', run({ ...slow(translated), autoRender: false }, async (rig) => {
    await startTranslating(rig, HEARING);
    await phrase(rig, 'listen', SOURCE);
    await waitFor(() => rig.capture.of('pcm_block').length > 0, 8000, 'the first sound');
    const [key] = rig.capture.playOrder('listen');
    rig.capture.autoRender = true;
    await rig.restart({ inventory: [{ parent_key: key, counters: { written_through: 10, durable_through: 0, queued_through: 10, device_accepted_through: 0, rendered_through: 0 }, pages: [], state: 'queued' }],
      dropSnapshots: [`parent:${key}`], lanes: { speak: laneDesired(), listen: laneDesired('translate', 'ru', 1, 'plan-listen-1') } });
    await rig.routeReady('listen');
    await saidCount(rig, 1);
    assert.equal(heard(rig, 'listen').at(-1), TARGET);
    assert.equal(dispositions(rig).length, 1);
  }));
});

describe('a number the translation wrote another way', { concurrency: 8 }, () => {
  it('is spoken at once and not marked', run({ translations: { 'it costs 1,000 now': 'сейчас это стоит 1 000' } }, async (rig) => {
    await startTranslating(rig, HEARING);
    await phrase(rig, 'listen', 'it costs 1,000 now');
    await saidCount(rig, 1);
    assert.equal(rig.anthropic.translationCalls().length, 1);
    assert.equal(rig.voiceEvents.find((e) => e.event.type === 'translation_done')!.event.doubt, undefined);
  }));

  it('is spoken and marked for the window when it is still another number after the second try', run({ translations: { 'it costs 1,000 now': 'сейчас это стоит 10 000' } }, async (rig) => {
    await startTranslating(rig, HEARING);
    const { key } = await phrase(rig, 'listen', 'it costs 1,000 now');
    await saidCount(rig, 1);
    const done = rig.voiceEvents.find((e) => e.event.type === 'translation_done')!.event;
    assert.equal(done.doubt, 'numbers');
    assert.deepEqual(done.final_ids, [key]);
  }));
});
