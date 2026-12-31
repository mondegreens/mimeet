// A phrase interpreted while it is still being said. Failures a person meets: the translation waits for the end of a long sentence; a word is
// lost or said twice where the pieces meet; words the recognizer took back are heard; a sentence comes out in the wrong order; the
// next phrase overtakes this one or waits for ever behind it; a failure in the middle leaves half a phrase and nobody is told.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { asked, interpret, loud, raw } from './fixtures/interpreter.ts';
import { heard, HEARING, phrase, random, replay, run, saidCount, toldUnsaid, wait } from './fixtures/phrases.ts';
import type { CancelResultBody } from './fixtures/fake-capture.ts';
import { commitsKeyWithPrefix } from './fixtures/journal-faultable.ts';
import { JournalError } from './fixtures/journal-memory.ts';
import { dispositions, laneDesired, startTranslating, type LaneName, type WorkerRig } from './fixtures/worker-rig.ts';
import { waitFor } from './fixtures/wait.ts';
import type { AnthropicCall, AnthropicReply } from './mock-vendors/anthropic.ts';

const SETTLED_MS = 40;
const ALONG = { 'voice.along_words': 5, 'voice.along_settled_ms': SETTLED_MS, 'voice.translate_ahead_ms': 5000, 'voice.along_correction_ms': 1000 };
const LONG = 'we met the whole team on Tuesday and they want to start before the summer';
const draft = (rig: WorkerRig, text: string, lane: LaneName = 'listen', language: string | null = null): void =>
  rig.worker.partial(lane, { source_kind: lane === 'speak' ? 'mic' : 'remote', text, language });
/** A phrase as its draft grows, `step` words at a time. */
async function grow(rig: WorkerRig, text: string, o: { step?: number; every?: number; lane?: LaneName; upTo?: number } = {}): Promise<void> {
  const words = text.split(' ');
  for (let n = o.step ?? 2; n <= (o.upTo ?? words.length); n += o.step ?? 2) { draft(rig, words.slice(0, n).join(' '), o.lane); await wait(o.every ?? 15); }
}
/** What was heard after the opening phrase. */
const all = (rig: WorkerRig, lane: LaneName = 'listen'): string => heard(rig, lane).join(' ').replace(/\s+/g, ' ').trim().replace(/^HELLO\. ?/, '');
const sent = (rig: WorkerRig): string => rig.dialogue.textsSent().join('').replace('HELLO.', '').trim();
const spoken = (rig: WorkerRig, words: string): Promise<void> => waitFor(() => rig.dialogue.textsSent().join('').includes(loud(words)), 3000, `"${words}" at the voice`);
const requests = (rig: WorkerRig, kind: ReturnType<typeof asked>['kind']) => rig.anthropic.calls.map(asked).filter((a) => a.kind === kind);
/** The model of `interpret`, except where `other` answers. */
const except = (other: (a: ReturnType<typeof asked>) => AnthropicReply | null) => (call: AnthropicCall): AnthropicReply => (call.kind === 'translation' && other(asked(call))) || interpret(call);
const rig = (script: (call: AnthropicCall) => AnthropicReply | Promise<AnthropicReply>, body: (r: WorkerRig) => Promise<void>, tunables: Record<string, unknown> = {}, more = {}) =>
  run({ anthropic: { script }, tunables: { ...ALONG, ...tunables }, ...more }, async (r) => {
    await startTranslating(r, HEARING);
    // a phrase that ended after the translation was turned on: every word of the next ones is for the listener
    await phrase(r, 'listen', 'Hello.');
    await saidCount(r, 1);
    await body(r);
  });

describe('a phrase still being said', { concurrency: 8 }, () => {
  // catches: along_words is read as 0
  it('is heard before it ends, and every word once, in one voice', rig(interpret, async (r) => {
    const before = r.capture.blocks().length;
    await grow(r, LONG);
    await waitFor(() => r.capture.blocks().length > before, 3000, 'sound before the phrase has ended');
    await phrase(r, 'listen', `${LONG}.`);
    await saidCount(r, 2);
    assert.equal(all(r), loud(`${LONG}.`));
    assert.equal(requests(r, 'whole').length, 1, 'the phrase was translated whole once more');
    assert.equal(dispositions(r).length, 2);
  }));

  // catches: a piece is asked for again each time the draft grows
  it('is asked for once a piece, however often its draft changes', rig(interpret, async (r) => {
    await grow(r, LONG, { step: 1, every: 10 });
    await phrase(r, 'listen', `${LONG}.`);
    await saidCount(r, 2);
    assert.equal(all(r), loud(`${LONG}.`));
    const pieces = requests(r, 'piece').length, most = Math.ceil(LONG.split(' ').length / 5) + 1;
    assert.ok(pieces <= most, `${pieces} requests for one phrase`);
    assert.equal(requests(r, 'check').length, 1);
  }));

  // catches: the rest is prepared only after the final
  it('has its last words ready when the final comes', () => {
    const SLOW = 300;
    return rig(async (call) => { if (asked(call).ended) await wait(SLOW); return interpret(call); }, async (r) => {
      await grow(r, LONG);
      await spoken(r, 'we met the whole team');
      r.worker.paused('listen', LONG, null);
      await wait(SLOW + 200);
      const at = Date.now();
      await phrase(r, 'listen', `${LONG}.`);
      await spoken(r, 'summer');
      assert.ok(Date.now() - at < SLOW / 2, `the last words came ${Date.now() - at} ms after the final`);
      await saidCount(r, 2);
      assert.equal(all(r), loud(LONG));
    })();
  });

  // catches: words are given to the voice as soon as they are translated
  it('is not said in words the recognizer then takes back', rig(interpret, async (r) => {
    draft(r, 'we can wreck a nice beach on that');
    await wait(100);
    draft(r, 'we can recognize speech on that machine and more');
    await wait(500);
    await phrase(r, 'listen', 'we can recognize speech on that machine and more.');
    await saidCount(r, 2);
    assert.equal(all(r), loud('we can recognize speech on that machine and more.'));
  }, { 'voice.along_settled_ms': 300 }));

  // catches: `order` is not read
  it('waits where the target language builds the sentence otherwise, and is then said as one', rig(except((a) => (a.kind === 'piece'
    ? raw({ order: 'differs', left: '', pairs: [{ source: a.words, translation: `guess ${a.words}` }] }) : null)), async (r) => {
    await grow(r, LONG);
    await wait(200);
    assert.equal(sent(r), '');
    await phrase(r, 'listen', `${LONG}.`);
    await saidCount(r, 2);
    assert.equal(all(r), loud(`${LONG}.`));
  }));

  // catches: an answer is not compared with the words sent
  it('loses no word when the model leaves one out', rig(except((a) => (a.kind === 'piece' && !a.ended
    ? raw({ order: 'same', left: '', pairs: [{ source: a.words.split(' ').slice(1).join(' '), translation: 'less' }] }) : null)), async (r) => {
    await grow(r, LONG);
    await wait(200);
    assert.ok(requests(r, 'piece').some((a) => a.refused), 'the answer was not asked for again');
    assert.equal(sent(r), '');
    await phrase(r, 'listen', `${LONG}.`);
    await saidCount(r, 2);
    assert.equal(all(r), loud(`${LONG}.`));
  }));

  // catches: the end of the phrase is dropped when no answer accounts for its last words
  it('keeps its last words when the model gives no translation for some of them', rig(except((a) => (a.ended ? raw({ order: 'same', left: '', pairs: [{ source: a.words, translation: '' }] })
    : a.kind === 'finished' ? raw({ translation: 'SO' }) : null)), async (r) => {
    await grow(r, LONG);
    await spoken(r, 'we met the whole team');
    await phrase(r, 'listen', `${LONG} and so on and so forth.`);
    await phrase(r, 'listen', 'Next one.');
    await waitFor(() => all(r).includes('NEXT ONE.'), 3000, 'the next phrase');
    assert.ok(all(r).includes('AND SO ON AND SO FORTH.'), all(r));
    assert.equal(toldUnsaid(r).length, 0);
  }));

  // catches: words the model left for later are taken as said
  it('says the words that waited with the next ones', rig(except((a) => {
    const words = a.words.split(' ');
    return a.kind === 'piece' && !a.ended ? raw({ order: 'same', left: words.slice(3).join(' '), pairs: [{ source: words.slice(0, 3).join(' '), translation: loud(words.slice(0, 3).join(' ')) }] }) : null;
  }), async (r) => {
    await grow(r, LONG);
    await spoken(r, 'we met the');
    await phrase(r, 'listen', `${LONG}.`);
    await saidCount(r, 2);
    assert.equal(all(r), loud(`${LONG}.`));
  }));

  // catches: the sentence before is offered as something to go on from; the start of the second
  // sentence is then swallowed by the end of the first
  for (const [name, before, next, joined] of [
    ['after a finished one', 'yes I did read all of it.', 'They sell only a few of the blue cups', false],
    ['after one broken off', 'we will wait but it is not in...', 'They sell only a few of the blue cups', false],
    ['but goes on after a hesitation', 'we will wait but it is not in...', 'the bag that we took on the second trip', true],
  ] as const) it(`begins a sentence of its own ${name}`, rig(except((a) => (a.kind === 'piece' && a.said ? raw({ order: 'same', left: '',
    pairs: [{ source: a.words, translation: `joined ${loud(a.words)}` }] }) : null)), async (r) => {
    draft(r, `${before} ${next.split(' ').slice(0, 2).join(' ')}`);
    await spoken(r, before);
    await grow(r, `${before} ${next}`);
    await phrase(r, 'listen', `${before} ${next}`);
    await saidCount(r, 2);
    assert.equal(all(r).replaceAll('joined ', ''), loud(`${before} ${next}`));
    assert.equal(all(r).includes(`joined ${loud(next.split(' ')[0]!)} `), joined, all(r));
  }));

  // catches: a number is not compared before it is said
  it('does not say a number that differs from the one it heard', rig(except((a) => (a.kind === 'piece' && !a.ended
    ? raw({ order: 'same', left: '', pairs: [{ source: a.words, translation: loud(a.words).replace('15', '50') }] }) : null)), async (r) => {
    await grow(r, 'we will pay you 15 euros for every hour of this work', { upTo: 10 });
    await wait(200);
    assert.equal(sent(r), '');
    await phrase(r, 'listen', 'we will pay you 15 euros for every hour of this work');
    await saidCount(r, 2);
    assert.equal(all(r), loud('we will pay you 15 euros for every hour of this work'));
  }));

  it('in a script without spaces is said in pieces too', rig(interpret, async (r) => {
    const text = '私たちは火曜日にチーム全員と会って夏の前に始めたいと聞きました';
    const before = r.capture.blocks().length;
    for (let n = 4; n <= text.length; n += 4) { draft(r, text.slice(0, n)); await wait(15); }
    await waitFor(() => r.capture.blocks().length > before, 3000, 'sound before the phrase has ended');
    await phrase(r, 'listen', `${text}。`);
    await saidCount(r, 2);
    assert.equal(all(r).replaceAll(' ', ''), `${text}。`);
  }));

  it('waits for its end when the setting says so', rig(interpret, async (r) => {
    await grow(r, LONG);
    await wait(200);
    assert.equal(r.anthropic.calls.length, 1);
    await phrase(r, 'listen', LONG);
    await saidCount(r, 2);
    assert.equal(all(r), loud(LONG));
  }, { 'voice.along_words': 0 }));
});

describe('what was said early and turns out wrong', { concurrency: 8 }, () => {
  // catches: the words said are not compared with the final
  it('is put right aloud, before the next phrase', rig(except((a) => (a.kind === 'check' && a.source.includes('did not') ? raw({ wrong: [{ source_words: 'did not agree', said_words: 'AGREED', instead: 'did not' }], correction: 'or rather, did not' }) : null)), async (r) => {
    await grow(r, 'he agreed to come with us in the spring maybe');
    await spoken(r, 'he agreed to come with');
    await phrase(r, 'listen', 'he did not agree to come with us in the spring maybe.');
    await phrase(r, 'listen', 'Next one.');
    await saidCount(r, 3);
    assert.equal(all(r), 'HE AGREED TO COME WITH US IN THE SPRING MAYBE. or rather, did not NEXT ONE.');
  }));

  // Failure a person hears: a phrase that was right is told a second time, and the talk waits.
  // catches: a correction is said without a look at what it corrects
  const again = 'or rather, the spring is when he agreed to come with us, I mean he agreed to come in the spring';
  for (const [what, answer] of [
    ['names no wrong words', { wrong: [], correction: again }],
    ['tells the whole phrase again', { wrong: [{ source_words: 'in the spring', said_words: 'IN THE SPRING', instead: 'the spring' }], correction: again }],
    ['names words that were not said', { wrong: [{ source_words: 'in the spring', said_words: 'IN THE AUTUMN', instead: 'in the spring' }], correction: 'or rather, in the spring' }],
    ['puts the same words in place', { wrong: [{ source_words: 'in the spring', said_words: 'IN THE SPRING', instead: 'in the spring' }], correction: 'or rather, in the spring' }],
  ] as const) it(`is not told again by a correction that ${what}`, rig(except((a) => (a.kind === 'check' ? raw(answer) : null)), async (r) => {
    await grow(r, 'he agreed to come with us in the spring maybe');
    await spoken(r, 'he agreed to come with');
    await phrase(r, 'listen', 'he agreed to come with us in the spring maybe.');
    await phrase(r, 'listen', 'Next one.');
    await saidCount(r, 3);
    assert.equal(all(r), loud('he agreed to come with us in the spring maybe. Next one.'));
  }));

  // catches: the lane waits for the check without a bound
  it('does not hold up the next phrase when the check never answers', rig(except((a) => (a.kind === 'check' ? { kind: 'hang' } : null)), async (r) => {
    await grow(r, LONG);
    await spoken(r, 'we met the whole team');
    await phrase(r, 'listen', LONG);
    const at = Date.now();
    await phrase(r, 'listen', 'Next one.');
    await saidCount(r, 3);
    assert.ok(Date.now() - at < 1500, `the next phrase came after ${Date.now() - at} ms`);
    assert.equal(all(r), loud(`${LONG} Next one.`));
  }, { 'voice.along_correction_ms': 300 }));

  // catches: any final is taken for the end of the open phrase
  it('is left alone when the final is another phrase, and that one is said whole', rig(interpret, async (r) => {
    await grow(r, LONG);
    await spoken(r, 'we met the whole team');
    await phrase(r, 'listen', 'Nobody knows where those tickets went yesterday.');
    await saidCount(r, 3);
    assert.ok(all(r).endsWith(loud('Nobody knows where those tickets went yesterday.')), all(r));
    assert.equal(toldUnsaid(r).length, 0);
  }));
});

describe('a phrase said early and the ones around it', { concurrency: 8 }, () => {
  // catches: an open phrase takes its place before an earlier final is admitted
  it('are heard in the order they were said', rig(interpret, async (r) => {
    await phrase(r, 'listen', 'First one.');
    await grow(r, LONG);
    await spoken(r, 'we met the whole team');
    await phrase(r, 'listen', `${LONG}.`);
    await phrase(r, 'listen', 'Last one.');
    await saidCount(r, 4);
    assert.equal(all(r), loud(`First one. ${LONG}. Last one.`));
  }));

  // catches: an open phrase is given a voice while an earlier one waits for the disk
  it('are heard in the order they were said when the disk holds up the first of them', rig(interpret, async (r) => {
    const rule = r.journal.failWhen(commitsKeyWithPrefix('admission:'), 'journal_timeout');
    await phrase(r, 'listen', 'First one.');
    await grow(r, LONG);
    await wait(200);
    r.journal.stopFailing(rule);
    await phrase(r, 'listen', `${LONG}.`);
    await saidCount(r, 3);
    assert.equal(all(r), loud(`First one. ${LONG}.`));
  }));

  // catches: closed_empty is not told to the worker
  it('go on when the open text held no words after all', rig(interpret, async (r) => {
    await grow(r, LONG);
    await spoken(r, 'we met the whole team');
    r.worker.phraseEmpty('listen');
    const next = 'nobody told me that the train would leave an hour before the plan';
    await grow(r, next);
    await spoken(r, 'nobody told me that');
    await phrase(r, 'listen', next);
    await waitFor(() => all(r).endsWith(loud(next)), 3000, 'the next phrase');
    assert.equal(toldUnsaid(r).length, 0);
  }));

  it('stay silent once the person turns the translation off', rig(interpret, async (r) => {
    await grow(r, LONG);
    await spoken(r, 'we met the whole team');
    await r.worker.laneStop({ type: 'lane_stop', request_id: 'x', control_id: 'off', lane: 'listen', mode: 'own' });
    const before = r.dialogue.textsSent().length;
    await phrase(r, 'listen', LONG);
    await wait(200);
    assert.equal(r.dialogue.textsSent().length, before);
  }));

  // catches: an open phrase is said although it may have begun before the translation was turned on
  it('are not said for words spoken before the translation was turned on', rig(interpret, async (r) => {
    await grow(r, LONG, { upTo: 6 });
    await r.worker.laneStop({ type: 'lane_stop', request_id: 'x', control_id: 'off', lane: 'listen', mode: 'own' });
    await r.activate('listen', 'de', 2);
    const before = r.anthropic.calls.length;
    await grow(r, LONG);
    await wait(200);
    assert.equal(requests(r, 'piece').length, r.anthropic.calls.slice(0, before).map(asked).filter((a) => a.kind === 'piece').length);
  }));

  // catches: the open phrase keeps the old language's voice for the final
  it('lose nothing when the language is changed in the middle', rig(interpret, async (r) => {
    await grow(r, LONG);
    await spoken(r, 'we met the whole team');
    await r.activate('listen', 'de', 2);
    await phrase(r, 'listen', `${LONG}.`);
    await waitFor(() => all(r).endsWith(loud('before the summer.')), 3000, 'the end of the phrase');
    assert.equal(toldUnsaid(r).length, 0);
  }));

  it('lose no word and repeat none however the drafts and the answers are timed', () => {
    const rnd = random(Number(process.env.R9_SEED ?? 7));
    return rig(async (call) => {
      await wait(rnd() * 60);
      const a = asked(call), words = a.words.split(' ');
      if (a.kind !== 'piece' || a.ended) return interpret(call);
      const cut = Math.floor(rnd() * (words.length + 1)), order = rnd() < 0.15 ? 'differs' : 'same';
      if (rnd() < 0.1) return { kind: 'http', status: 500 };
      return raw({ order, left: words.slice(cut).join(' '), pairs: cut ? [{ source: words.slice(0, cut).join(' '), translation: loud(words.slice(0, cut).join(' ')) }] : [] });
    }, async (r) => {
      const said: string[] = [];
      for (let i = 0; i < 25; i++) {
        const text = Array.from({ length: 1 + Math.floor(rnd() * 30) }, (_, k) => `w${String.fromCharCode(97 + i)}${String.fromCharCode(97 + k % 26)}${k > 25 ? 'x' : ''}`).join(' ');
        said.push(text);
        await grow(r, text, { step: 1 + Math.floor(rnd() * 3), every: 4 + rnd() * 12 });
        if (rnd() < 0.5) r.worker.paused('listen', text, null);
        if (rnd() < 0.5) await wait(rnd() * 100);
        await phrase(r, 'listen', `${text}.`, rnd() < 0.3 ? { ms: 60 } : rnd() < 0.3 ? { cause: 'safeguard' } : {});
      }
      await phrase(r, 'listen', 'end.');
      await saidCount(r, 27, 20_000);
      // the last words may be prepared before the recognizer writes the mark after them
      assert.equal(all(r).replaceAll('.', ''), loud([...said, 'end'].join(' ')));
      assert.ok(requests(r, 'check').length > 5, 'hardly any phrase was said early');
    }, { 'voice.along_settled_ms': 15, 'voice.translate_ahead_ms': 30 })();
  });
});

/** The voice of the open phrase fails after some of it was heard, so it cannot be tried again. */
function failVoice(r: WorkerRig): void {
  r.capture.cancelPolicy = (): CancelResultBody => ({ fenced_at_frame: 100, irrevocable_frames: 100, effect_state_revoked: true, status: 'partial' });
  r.worker.captureFault({ type: 'fault', scope: 'listen', reason: 'pcm_file_unavailable', parent_key: r.journal.keysWithPrefix('lease:').at(-1)!.slice('lease:'.length) });
}

describe('a failure in the middle of a phrase said early', { concurrency: 8 }, () => {
  // catches: a rest nobody translated is taken as said
  it('of the last words marks the line, and playing it again says all of it', () => {
    let down = false;
    return rig((call) => (down ? { kind: 'http', status: 500 } : interpret(call)), async (r) => {
      await grow(r, LONG);
      await spoken(r, 'we met the whole team');
      down = true;
      const said = await phrase(r, 'listen', `${LONG}.`);
      await waitFor(() => toldUnsaid(r).length === 1, 5000, 'the mark');
      assert.deepEqual(toldUnsaid(r)[0]!.final_ids, [said.key]);
      down = false;
      await replay(r, 'listen', toldUnsaid(r)[0]!.admission_id);
      await saidCount(r, 2);
      assert.ok(all(r).endsWith(loud(`${LONG}.`)), all(r));
    })();
  });

  // catches: the final goes on from a beginning whose voice failed
  it('of its voice leaves the whole phrase to its final', rig(interpret, async (r) => {
    await grow(r, LONG);
    await spoken(r, 'we met the whole team');
    await waitFor(() => r.capture.blocks().length > 0, 3000, 'sound');
    failVoice(r);
    await wait(100);
    await phrase(r, 'listen', `${LONG}.`);
    await saidCount(r, 2);
    assert.ok(all(r).endsWith(loud('before the summer.')), all(r));
    assert.equal(toldUnsaid(r).length, 0);
  }));

  // catches: a restarted worker asks for the translation of the phrase it never saw the end of
  it('of the worker says the phrase whole once it is final, and marks no line for the beginning', rig(interpret, async (r) => {
    await grow(r, LONG);
    await spoken(r, 'we met the whole team');
    const lane = { mode: 'translate', target: 'ru', target_generation: 1, cut: null, voice_plan_id: 'plan-listen-1' };
    await r.restart({ lanes: { speak: { mode: 'own', target: null, target_generation: 0, cut: null, voice_plan_id: null }, listen: lane } });
    await r.routeReady('listen');
    await phrase(r, 'listen', `${LONG}.`);
    await saidCount(r, 2);
    assert.ok(all(r).endsWith(loud(`${LONG}.`)), all(r));
    assert.equal(toldUnsaid(r).length, 0);
  }));

  // catches: the beginning is synthesized again although nobody knows how the phrase ends
  it('of the worker before any sound does not say the beginning by itself again', rig(interpret, async (r) => {
    r.capture.autoRender = false;
    await grow(r, LONG);
    await spoken(r, 'we met the whole team');
    const key = r.journal.keysWithPrefix('lease:').at(-1)!.slice('lease:'.length);
    await r.restart({ inventory: [{ parent_key: key, counters: { written_through: 0, durable_through: 0, queued_through: 0, device_accepted_through: 0, rendered_through: 0 }, pages: [], state: 'queued' }],
      dropSnapshots: [`parent:${key}`], lanes: { speak: laneDesired(), listen: laneDesired('translate', 'ru', 1, 'plan-listen-1') } });
    await r.routeReady('listen');
    await phrase(r, 'listen', `${LONG}.`);
    await waitFor(() => all(r).endsWith(loud(`${LONG}.`)), 5000, 'the whole phrase');
    await wait(200);
    assert.equal(r.dialogue.textsSent().join('').split('WE MET THE WHOLE').length - 1, 2, 'the beginning before the restart, and once in the whole phrase');
    assert.deepEqual(r.anthropic.calls.filter((c) => c.source === ''), []);
    assert.equal(toldUnsaid(r).length, 0);
  }));

  // catches: a full journal gives the final another unit than the one it was first tried with
  it('of the disk while its final is admitted loses and repeats nothing', rig(interpret, async (r) => {
    await grow(r, LONG);
    await spoken(r, 'we met the whole team');
    const rule = r.journal.failWhen((_lane, command: any) => JSON.stringify(command).includes('"admission:'), 'journal_timeout', 1);
    await phrase(r, 'listen', `${LONG}.`).catch(() => undefined);
    r.journal.stopFailing(rule);
    await saidCount(r, 2);
    assert.equal(all(r), loud(`${LONG}.`));
  }));

  // catches: the admission is tried again with another unit once the voice of the beginning has failed
  it('of the voice while the disk has written the admission but not answered says the phrase whole', rig(interpret, async (r) => {
    await grow(r, LONG);
    await spoken(r, 'we met the whole team');
    const isAdmission = commitsKeyWithPrefix('admission:'), request = r.journal.request.bind(r.journal);
    let lost = 0;
    r.journal.request = async (lane, command) => {
      const reply = await request(lane, command);
      if (lost || !isAdmission(lane, command)) return reply;
      lost++;
      failVoice(r);
      throw new JournalError('journal_timeout');
    };
    // with the times of its words the second try would be another record anyway
    await phrase(r, 'listen', `${LONG}.`, { words: false }).catch(() => undefined);
    await waitFor(() => all(r).endsWith(loud(`${LONG}.`)), 5000, 'the whole phrase');
    assert.equal(lost, 1);
    assert.equal(toldUnsaid(r).length, 0);
  }));
});
