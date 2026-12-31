// A phrase said clause by clause while the person goes on. Failures a person meets: the translation waits for the end of a long sentence;
// a word is lost or said twice where the clauses meet; a wrong number is heard; a clause overtakes what was said before it; the voice
// says half a thought that means something else until the next clause, or tells the sentence again from its start; it is silent for seconds
// with a translation that is ready, while the person goes on talking; it falls further behind with every clause, or breathes longer than it has time for; a clause that was not heard leaves no mark.
import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { SpendLedger } from '../../../engine/src/models/spend.ts';
import type { UsageRecord } from '../../../engine/src/voice/interfaces.ts';
import { asked, interpret, loud, raw } from './fixtures/interpreter.ts';
import { heard, HEARING, phrase, random, replay, run, saidCount, toldUnsaid, wait } from './fixtures/phrases.ts';
import type { CancelResultBody } from './fixtures/fake-capture.ts';
import { commitsKeyWithPrefix } from './fixtures/journal-faultable.ts';
import { dispositions, SAMPLE_RATE, startTranslating, type WorkerRig } from './fixtures/worker-rig.ts';
import { makeTempDir, removeDir, waitFor } from './fixtures/wait.ts';
import type { AnthropicCall, AnthropicReply } from './mock-vendors/anthropic.ts';

const TUNABLES = { 'voice.along_words': 5, 'voice.translate_ahead_ms': 5000 };
const CLAUSES = ['we met the whole team on Tuesday,', ' they want to start before the summer,', ' and nobody knows the price yet.'];
const WHOLE = CLAUSES.join('');
/** Phrases capture holds unplayed (voice.unplayed_parents_per_lane); the opening one was played. */
const FULL_AT = 14;
const told = new WeakMap<WorkerRig, { from: number; at: number }>();
/** One finished clause of the open phrase, as the source gives it to the worker. */
function clause(r: WorkerRig, text: string, o: { session?: string; from?: number; first?: number; language?: string } = {}): void {
  const t = told.get(r) ?? { from: 0, at: 20 * SAMPLE_RATE }, frames = text.trim().split(' ').length * SAMPLE_RATE / 4;
  const first = o.first ?? t.at, from = o.from ?? t.from;
  told.set(r, { from: from + text.length, at: t.at + frames });
  r.worker.clause?.('listen', { provider_session: o.session ?? 'session-listen', text, from, language: o.language ?? 'en', source_ref: r.refs.remote, range: { first, end_exclusive: first + frames } });
}
const final = async (r: WorkerRig, text: string): Promise<void> => { const t = told.get(r); if (t) told.set(r, { ...t, from: 0 }); await phrase(r, 'listen', text); };
const all = (r: WorkerRig): string => heard(r, 'listen').join(' ').replace(/\s+/g, ' ').trim().replace(/^HELLO\. ?/, '');
const said = (r: WorkerRig, words: string): Promise<void> => waitFor(() => all(r).includes(loud(words)), 3000, `"${words}" heard`);
const requests = (r: WorkerRig, kind: ReturnType<typeof asked>['kind']) => r.anthropic.calls.map(asked).filter((a) => a.kind === kind);
const except = (other: (a: ReturnType<typeof asked>) => AnthropicReply | null) => (call: AnthropicCall): AnthropicReply => (call.kind === 'translation' && other(asked(call))) || interpret(call);
const rig = (script: (call: AnthropicCall) => AnthropicReply | Promise<AnthropicReply>, body: (r: WorkerRig) => Promise<void>, more: Record<string, unknown> = {}) =>
  run({ anthropic: { script }, tunables: TUNABLES, ...more }, async (r) => {
    await startTranslating(r, HEARING);
    await phrase(r, 'listen', 'Hello.');
    await saidCount(r, 1);
    await body(r);
    assert.deepEqual(r.logLines.filter((e) => e.event === 'lane_task_failed'), []);
  });
/** What the interpreter answers for finished words. */
const answer = (o: { wait?: boolean; translation?: string; already_said_as?: string }): AnthropicReply => raw({ translation: '', wait: false, already_said_as: '', ...o });
/** The speed each phrase or clause was given to capture with, in order. */
function speeds(r: WorkerRig): number[] {
  const of = new Map<string, number>();
  for (const m of r.capture.of('pcm_block')) if (!of.has(String(m.block.parent_id))) of.set(String(m.block.parent_id), Number(m.speed ?? 1));
  return [...of.values()];
}

describe('a phrase said clause by clause', { concurrency: 6 }, () => {
  // catches: a clause waits for the final
  it('is heard before it ends, and every word once', rig(interpret, async (r) => {
    clause(r, CLAUSES[0]!);
    await said(r, CLAUSES[0]!);
    clause(r, CLAUSES[1]!);
    await said(r, CLAUSES[1]!.trim());
    clause(r, CLAUSES[2]!);
    await final(r, WHOLE);
    await waitFor(() => all(r) === loud(WHOLE), 3000, 'the whole phrase');
    await wait(150);
    assert.equal(all(r), loud(WHOLE));
    assert.equal(requests(r, 'whole').length, 1, 'the phrase was translated whole once more');
    assert.equal(requests(r, 'check').length, 0);
  }));

  // catches: each clause is translated as if nothing had been said before it
  it('goes on from what was said', rig(interpret, async (r) => {
    clause(r, CLAUSES[0]!); await said(r, CLAUSES[0]!);
    clause(r, CLAUSES[1]!); await said(r, CLAUSES[1]!.trim());
    assert.equal(requests(r, 'finished').at(-1)!.said, loud(CLAUSES[0]!));
  }));

  // catches: a clause of one word is translated alone ("still" became a sentence nobody had said)
  it('keeps a lone word for the words after it, and says a one-word sentence at once', rig(interpret, async (r) => {
    clause(r, 'still'); await wait(150);
    assert.equal(requests(r, 'finished').length, 0, 'the word was asked for alone');
    clause(r, ' we start on Monday.');
    await said(r, 'still we start on Monday.');
    assert.equal(requests(r, 'finished')[0]!.words, 'still we start on Monday.');
    clause(r, ' Yes.');
    await said(r, 'Yes.');
    await final(r, 'still we start on Monday. Yes.');
    await wait(150);
    assert.equal(all(r), loud('still we start on Monday. Yes.'));
  }));

  // catches: each "and" of a person who thinks aloud is said as a sentence of its own ("And. And. Sleeping.")
  const thinksAloud = except((a) => (a.kind === 'finished' && a.mayWait && /^(And\.\s*)+$/.test(a.words) ? answer({ translation: loud(a.words), wait: true }) : null));
  it('keeps a sentence of a word or two that cannot stand alone for the words after it', rig(thinksAloud, async (r) => {
    clause(r, 'And.');
    await waitFor(() => requests(r, 'finished').length === 1, 3000, 'the request');
    r.worker.partial('listen', { source_kind: 'remote', text: 'And. And then we went to sleep', language: 'en' }, true);
    clause(r, ' And.');
    await waitFor(() => requests(r, 'finished').length === 2, 3000, 'the second request');
    await wait(150);
    assert.equal(all(r), '', 'a lone "and" was said');
    clause(r, ' Sleeping well.');
    // the voice gets a comma in a row of one word
    await said(r, 'And, And. Sleeping well.');
    await final(r, 'And. And. Sleeping well.');
    await wait(150);
    assert.equal(all(r), loud('And, And. Sleeping well.'));
  }));
  // catches: what waited is not said when nothing follows
  it('says it when the phrase ends with it', rig(thinksAloud, async (r) => {
    clause(r, 'And.');
    await waitFor(() => requests(r, 'finished').length === 1, 3000, 'the request');
    await wait(100);
    await final(r, 'And.');
    await waitFor(() => all(r) === loud('And.'), 3000, 'the word');
    assert.equal(r.anthropic.calls.length, 2, 'it was translated once more');
  }));

  // catches: a word kept back with nothing written for it is never said
  it('says it also when the translator wrote nothing for it while it waited', rig(except((a) => (a.kind === 'finished' && a.mayWait ? answer({ translation: '', wait: true }) : null)), async (r) => {
    clause(r, 'And.');
    await waitFor(() => requests(r, 'finished').length === 1, 3000, 'the request');
    await final(r, 'And.');
    await waitFor(() => all(r) === loud('And.'), 3000, 'the word');
  }));

  // catches: the word that waited is lost when the phrase ends with it
  it('says a lone word that ends the phrase', rig(interpret, async (r) => {
    clause(r, CLAUSES[0]!); await said(r, CLAUSES[0]!);
    clause(r, ' still'); await wait(100);
    await final(r, `${CLAUSES[0]!} still`);
    await waitFor(() => all(r) === loud(`${CLAUSES[0]!} still`), 3000, 'the last word');
  }));

  // catches: the words after the last clause are taken as said
  it('says the words no clause held', rig(interpret, async (r) => {
    clause(r, CLAUSES[0]!); await said(r, CLAUSES[0]!);
    await final(r, WHOLE);
    await saidCount(r, 3);
    assert.equal(all(r), loud(WHOLE));
  }));

  // catches: a translation still on its way when the phrase ends is thrown away and paid for again, or said beside the rest
  it('loses nothing and repeats nothing when it ends while a clause is being translated', rig(async (call) => { if (asked(call).kind === 'finished') await wait(150); return interpret(call); }, async (r) => {
    clause(r, CLAUSES[0]!); await wait(30); clause(r, CLAUSES[1]!); clause(r, CLAUSES[2]!);
    await final(r, WHOLE);
    await final(r, 'Next one.');
    await said(r, 'Next one.');
    assert.equal(all(r), loud(`${WHOLE} Next one.`));
    assert.equal(requests(r, 'finished').filter((a) => a.words.includes(CLAUSES[0]!)).length, 1, 'the first clause was asked for again');
  }));

  // catches: a doubtful clause is said
  it('does not say a number that differs from the one it heard, and says its words with the next', rig(except((a) => (a.kind === 'finished' && a.words === 'we pay 15 euros,'
    ? answer({ translation: 'WE PAY 50 EUROS,' }) : null)), async (r) => {
    clause(r, 'we pay 15 euros,');
    await waitFor(() => requests(r, 'finished').length >= 1, 3000, 'the request');
    await wait(100);
    assert.equal(all(r), '');
    clause(r, ' as we always did,');
    await said(r, 'as we always did,');
    await final(r, 'we pay 15 euros, as we always did,');
    await wait(150);
    assert.equal(all(r), 'WE PAY 15 EUROS, AS WE ALWAYS DID,');
  }));

  // catches: a name written another way holds the clause and everything after it until the phrase ends
  it('is heard in time when the translation writes a name another way, and its line is marked', rig(except((a) => (a.kind === 'finished' && a.words.includes('Anna')
    ? answer({ translation: 'WE MET ANNE ON TUESDAY,' }) : null)), async (r) => {
    await r.worker.sourceContext({ glossary: [{ term: 'Anna' }], context: { participants: ['Anna'], meeting_terms: [] } });
    clause(r, 'we met Anna on Tuesday,');
    await waitFor(() => all(r).includes('WE MET ANNE'), 3000, 'the clause, with the phrase still going on');
    clause(r, CLAUSES[1]!);
    await said(r, CLAUSES[1]!.trim());
    const { key } = await phrase(r, 'listen', `we met Anna on Tuesday,${CLAUSES[1]}`);
    const doubts = () => r.voiceEvents.filter((e) => e.event.type === 'translation_done' && e.event.doubt === 'names');
    await waitFor(() => doubts().length === 1, 3000, 'the mark on the line');
    assert.deepEqual(doubts()[0]!.event.final_ids, [key]);
  }));

  // catches: a number the target language says in words ("half past 6" is "halb sieben") holds the clause until the phrase ends
  it('is heard in time when the translation writes a number in words, and its line has no mark', rig(except((a) => (a.kind === 'finished' && a.words.includes('half past 6')
    ? answer({ translation: 'WIR FANGEN UM HALB SIEBEN AN,' }) : null)), async (r) => {
    clause(r, 'we begin at half past 6,');
    await waitFor(() => all(r).includes('HALB SIEBEN'), 3000, 'the clause, with the phrase still going on');
    clause(r, CLAUSES[1]!);
    await said(r, CLAUSES[1]!.trim());
    await final(r, `we begin at half past 6,${CLAUSES[1]}`);
    await wait(150);
    assert.deepEqual(r.voiceEvents.filter((e) => e.event.doubt), []);
    assert.equal(requests(r, 'finished').filter((a) => a.words.includes('half past 6')).length, 1, 'the same words were translated twice');
  }));

  // catches: a word of the meeting's title, given for recognition, is treated as a name the translation must keep
  it('is heard in time when it holds a word of the meeting title', rig(interpret, async (r) => {
    await r.worker.sourceContext({ glossary: [], context: { participants: [], meeting_terms: ['Team', 'Tuesday'] } });
    clause(r, CLAUSES[0]!);
    await said(r, CLAUSES[0]!);
    assert.equal(requests(r, 'finished').filter((a) => a.words === CLAUSES[0]).length, 1, 'asked again for a word that is no name');
    assert.ok(!r.anthropic.calls.some((c) => JSON.stringify(c).includes('Glossary') || c.userText.includes('Team')), 'the title reached the translator');
  }));

  // catches: a clause nobody translated is taken as said
  it('keeps the words of a clause whose translation failed', (() => {
    let n = 0;
    return rig((call) => (asked(call).kind === 'finished' && n++ < 2 ? { kind: 'http', status: 400 } : interpret(call)), async (r) => {
      clause(r, CLAUSES[0]!); await wait(150);
      clause(r, CLAUSES[1]!); await wait(150);
      await final(r, CLAUSES[0]! + CLAUSES[1]!);
      await final(r, 'Next one.');
      await said(r, 'Next one.');
      assert.equal(all(r), loud(`${CLAUSES[0]}${CLAUSES[1]} Next one.`));
    });
  })());

  // catches: the final is compared by its length alone
  it('is said whole when its final is another phrase', rig(interpret, async (r) => {
    clause(r, CLAUSES[0]!); await said(r, CLAUSES[0]!);
    await final(r, 'Nobody knows where those tickets went yesterday.');
    await said(r, 'Nobody knows where those tickets went yesterday.');
  }));

  // catches: a new session's clauses are joined to the old one's
  it('is not said again when the recognizer was replaced in its middle', rig(interpret, async (r) => {
    clause(r, CLAUSES[0]!); await said(r, CLAUSES[0]!);
    clause(r, 'we met the whole team on Tuesday,', { session: 'session-new', from: 0 });
    clause(r, CLAUSES[1]!, { session: 'session-new' });
    await wait(100);
    await final(r, 'we met the whole team on Tuesday, they want to start before the summer,');
    await said(r, 'before the summer,');
    await wait(100);
    assert.equal(all(r), loud(CLAUSES[0]! + CLAUSES[1]!));
  }));

  // catches: two failed connections in a row, and everything said of the open phrase is said once more
  it('is not said again when the recognizer was away for a while in its middle', rig(interpret, async (r) => {
    clause(r, CLAUSES[0]!); await said(r, CLAUSES[0]!);
    for (const health of ['degraded', 'down', 'healthy'] as const) r.worker.status('listen', { provider: 'soniox', owner_id: 'o', capture_epoch: 1, health });
    await final(r, 'we met the whole team on Tuesday, they want to start before the summer,');
    await said(r, 'before the summer,');
    await wait(100);
    assert.equal(all(r), loud(CLAUSES[0]! + CLAUSES[1]!));
  }));

  // catches: the words heard anew are interpreted as a phrase of their own
  it('is not said again when another service, which tells no clauses, goes on with it', rig(interpret, async (r) => {
    clause(r, CLAUSES[0]!); await said(r, CLAUSES[0]!);
    const words = WHOLE.split(' ');
    for (let n = 3; n <= words.length; n++) { r.worker.partial('listen', { source_kind: 'remote', text: words.slice(0, n).join(' '), language: 'en' }); await wait(40); }
    await wait(300);
    await final(r, WHOLE);
    await said(r, 'the price yet.');
    await wait(150);
    assert.equal(all(r), loud(WHOLE));
  }));

  // catches: the language of the first clause decides for all of them
  it('is heard before it ends although it begins with a word in the language of the listener', rig(interpret, async (r) => {
    clause(r, 'Okay,', { language: 'ru' });
    await wait(100);
    clause(r, ` ${CLAUSES[0]!}`);
    await said(r, CLAUSES[0]!);
    assert.equal(all(r), loud(`Okay, ${CLAUSES[0]!}`));
  }));
});

describe('a clause the other language orders differently', { concurrency: 6 }, () => {
  // catches: every clause is said at once ("he warns against | anyone assuming that no one can guarantee")
  it('waits for the next one, and both are said as one', rig(except((a) => (a.kind === 'finished' && a.words === 'he warns of it,' && !a.ended ? answer({ wait: true }) : null)), async (r) => {
    clause(r, 'he warns of it,');
    await waitFor(() => requests(r, 'finished').length >= 1, 3000, 'the request');
    await wait(150);
    assert.equal(all(r), '');
    assert.equal(requests(r, 'finished').length, 1, 'asked again before there was more to say');
    clause(r, ' that nobody can promise anything');
    await said(r, 'he warns of it, that nobody can promise anything');
    clause(r, ' this year.');
    await final(r, 'he warns of it, that nobody can promise anything this year.');
    await said(r, 'this year.');
    await wait(100);
    assert.equal(all(r), loud('he warns of it, that nobody can promise anything this year.'));
  }));

  // catches: it waits as often as the model likes, and a long phrase is heard only when it is over, half a minute late
  it('waits once: with the next words it is said, also when the model would wait on', rig(except((a) => (a.kind === 'finished' && !a.ended ? answer({ wait: true, translation: loud(a.words) }) : null)), async (r) => {
    clause(r, CLAUSES[0]!); await waitFor(() => requests(r, 'finished').length >= 1, 3000, 'the first request'); await wait(150);
    assert.equal(all(r), '');
    clause(r, CLAUSES[1]!);
    await said(r, CLAUSES[1]!);
    assert.equal(all(r), loud(`${CLAUSES[0]}${CLAUSES[1]}`));
  }));

  // catches: a clause that waits is lost, or keeps the next phrase waiting, when nothing follows it
  it('is said when the phrase ends with it, also when the model would wait on', rig(except((a) => (a.kind === 'finished' && a.words.startsWith('and then') ? answer({ wait: true }) : null)), async (r) => {
    clause(r, CLAUSES[0]!); await said(r, CLAUSES[0]!);
    clause(r, ' and then he said'); await wait(150);
    await final(r, `${CLAUSES[0]} and then he said`);
    await final(r, 'Next one.');
    await said(r, 'Next one.');
    assert.equal(all(r), loud(`${CLAUSES[0]} and then he said Next one.`));
  }));
});

describe('a clause that waits while the person goes on talking', { concurrency: 6 }, () => {
  const FIRST = 'he warns of it,', NEXT = ' that nobody can promise anything';
  /** The open words, as they are written before their clause is finished: the last ones may still change. */
  const draft = (r: WorkerRig, text: string): void => r.worker.partial('listen', { source_kind: 'remote', text, language: 'en' }, true);
  /** The person says the next words one by one and finishes no clause. */
  const goesOn = async (r: WorkerRig, words = NEXT): Promise<void> => {
    const list = words.trim().split(' ');
    for (let n = 1; n <= list.length; n++) { draft(r, `${FIRST} ${list.slice(0, n).join(' ')}`); await wait(30); }
  };
  const knowing = (r: WorkerRig) => requests(r, 'finished').filter((a) => a.after);
  const held = (r: WorkerRig): Promise<void> => waitFor(() => requests(r, 'finished').length >= 1, 3000, 'the first request');
  /** Keeps the clause until it is shown enough of what follows. */
  const until = (enough: string) => except((a) => (a.kind === 'finished' && a.words === FIRST && !a.ended ? answer({ translation: loud(a.words), wait: !a.after.includes(enough) }) : null));

  /** The question with the coming words gets no answer until it is withdrawn. */
  const unanswered = (call: AnthropicCall): AnthropicReply => { const a = asked(call); return a.kind === 'finished' && a.after ? { kind: 'hang' } : until('never')(call); };
  const AT_ONCE_MS = 700;

  // catches: a ready translation is silent until the next clause is finished, seconds later
  it('is said as soon as the words after it settle its meaning, and none of those words are', rig(until('nobody can'), async (r) => {
    clause(r, FIRST); await held(r); await wait(100);
    assert.equal(all(r), '');
    await goesOn(r);
    await said(r, FIRST);
    await wait(150);
    assert.equal(all(r), loud(FIRST), 'words that may still change were said');
    clause(r, NEXT); await said(r, NEXT);
    await final(r, `${FIRST}${NEXT} this year.`);
    await said(r, 'this year.');
    await wait(100);
    assert.equal(all(r), loud(`${FIRST}${NEXT} this year.`));
  }));

  // catches: the wait ends by the clock, and half a thought with another meaning is said
  it('waits on while the words after it do not settle its meaning, and is asked about a few times only', rig(until('never'), async (r) => {
    clause(r, FIRST); await held(r); await wait(50);
    await goesOn(r, 'that nobody can promise anything to them or to us this year or in the one after it whatever they say');
    await wait(300);
    assert.equal(all(r), '');
    const asks = knowing(r).length;
    assert.ok(asks >= 1 && asks <= 3, `asked ${asks} times`);
    clause(r, NEXT);
    await said(r, `${FIRST}${NEXT}`);
    assert.equal(all(r), loud(`${FIRST}${NEXT}`));
  }));

  // catches: a word half said decides ("no" of "nobody")
  it('is not asked about for a word or two, nor with the last one, which may be half said', rig(until('that'), async (r) => {
    clause(r, FIRST); await held(r); await wait(50);
    draft(r, `${FIRST} that no`); await wait(150);
    assert.equal(knowing(r).length, 0);
    draft(r, `${FIRST} that nobody can pro`);
    await said(r, FIRST);
    assert.deepEqual(knowing(r).map((a) => a.after), ['that nobody can']);
  }));

  // catches: the question still open when the next clause is finished makes both later than they were
  it('goes with the next clause at once when that is finished before the answer has come', rig(unanswered, async (r) => {
    clause(r, FIRST); await held(r); await wait(50);
    await goesOn(r);
    await waitFor(() => knowing(r).length === 1, 3000, 'the question');
    const from = Date.now();
    clause(r, NEXT);
    await said(r, `${FIRST}${NEXT}`);
    assert.ok(Date.now() - from < AT_ONCE_MS, `${Date.now() - from} ms`);
    assert.equal(all(r), loud(`${FIRST}${NEXT}`));
  }));

  // catches: the end of the phrase waits for a question that no longer matters
  it('is said at once when the phrase ends before the answer has come', rig(unanswered, async (r) => {
    clause(r, FIRST); await held(r); await wait(50);
    await goesOn(r);
    await waitFor(() => knowing(r).length === 1, 3000, 'the question');
    const from = Date.now();
    await final(r, FIRST);
    await said(r, FIRST);
    assert.ok(Date.now() - from < AT_ONCE_MS, `${Date.now() - from} ms`);
    await wait(100);
    assert.equal(all(r), loud(FIRST));
  }));

  // catches: nothing more is asked once a question failed, or its words are lost
  it('is said with the next clause when the question fails', rig((call) => { const a = asked(call); return a.kind === 'finished' && a.after ? { kind: 'http', status: 400 } : until('never')(call); }, async (r) => {
    clause(r, FIRST); await held(r); await wait(50);
    await goesOn(r); await wait(200);
    clause(r, NEXT);
    await said(r, `${FIRST}${NEXT}`);
    assert.equal(all(r), loud(`${FIRST}${NEXT}`));
  }));
});

describe('the words that waited are the last ones', { concurrency: 6 }, () => {
  const waits = (words: string, translation: string) => rig(except((a) => (a.kind === 'finished' && a.words === words && !a.ended ? answer({ translation, wait: true }) : null)), async (r) => {
    clause(r, words);
    await waitFor(() => requests(r, 'finished').length >= 1, 3000, 'the request');
    await final(r, words);
    await said(r, words);
    await wait(100);
    assert.equal(all(r), loud(words));
  });
  const asks = (r: WorkerRig, words: string): number => r.anthropic.calls.filter((c) => c.kind === 'translation').map(asked).filter((a) => a.words === words || a.source === words).length;

  // catches: a translation already written is thrown away when the phrase ends, and its words are asked for once more
  it('are said as they were translated, with no second request', rig(except((a) => (a.kind === 'finished' && !a.ended ? answer({ translation: loud(a.words), wait: true }) : null)), async (r) => {
    clause(r, 'he warns of it');
    await waitFor(() => requests(r, 'finished').length >= 1, 3000, 'the request'); await wait(100);
    assert.equal(all(r), '');
    await final(r, 'he warns of it');
    await said(r, 'he warns of it');
    await wait(100);
    assert.equal(all(r), loud('he warns of it'));
    assert.equal(asks(r, 'he warns of it'), 1, 'the same words were translated twice');
  }));

  // catches: the same, when the phrase ends while the answer is still being written
  it('are said with no second request when the phrase ends before the answer has come', rig(async (call) => {
    const a = asked(call);
    if (a.kind !== 'finished' || a.ended) return interpret(call);
    await wait(200); return answer({ translation: loud(a.words), wait: true });
  }, async (r) => {
    clause(r, 'he warns of it'); await wait(30);
    await final(r, 'he warns of it');
    await said(r, 'he warns of it');
    await wait(100);
    assert.equal(all(r), loud('he warns of it'));
    assert.equal(asks(r, 'he warns of it'), 1, 'the same words were translated twice');
  }));

  // catches: a translation that waited is said although more words came after it, or although its number is wrong
  it('are translated anew when others follow them', rig(except((a) => (a.kind === 'finished' && a.words === 'he warns of it' ? answer({ translation: 'HE WARNS', wait: true }) : null)), async (r) => {
    clause(r, 'he warns of it');
    await waitFor(() => requests(r, 'finished').length >= 1, 3000, 'the request'); await wait(100);
    await final(r, 'he warns of it today.');
    await said(r, 'he warns of it today.');
    await wait(100);
    assert.equal(all(r), loud('he warns of it today.'));
  }));
  it('are translated anew when their number was written wrong', waits('we pay 15 euros', 'WE PAY 50 EUROS'));
});

describe('a finished sentence', { concurrency: 6 }, () => {
  const keepsBack = except((a) => (a.kind === 'finished' && a.mayWait ? answer({ translation: loud(a.words), wait: true }) : null));
  // catches: a whole sentence is asked for like half a one, takes longer to be answered and may be kept back
  it('is said at once: nothing that follows can change it', rig(keepsBack, async (r) => {
    clause(r, 'we met them all.');
    await said(r, 'we met them all.');
    clause(r, ' They were glad.');
    await said(r, 'They were glad.');
    assert.deepEqual(requests(r, 'finished').map((a) => a.mayWait), [null, null]);
  }));
  // catches: the short request is used for half a sentence too, and its verb is guessed
  it('is told from half a sentence, which may still wait', rig(keepsBack, async (r) => {
    clause(r, 'we met them all,');
    await waitFor(() => requests(r, 'finished').length >= 1, 3000, 'the request');
    await wait(150);
    assert.equal(all(r), '');
    assert.equal(requests(r, 'finished')[0]!.mayWait, true);
  }));
  // catches: the end of a sentence is asked for as a sentence of its own, and what the listener has heard is said again
  it('is told from the end of one the listener has heard the beginning of', rig(interpret, async (r) => {
    clause(r, 'we met them all,'); await said(r, 'we met them all,');
    clause(r, ' and we left.'); await said(r, 'and we left.');
    assert.notEqual(requests(r, 'finished').at(-1)!.mayWait, null);
  }));
});

describe('a clause whose answer is still being written', { concurrency: 6 }, () => {
  /** A reply comes a character at a time: what follows a decided translation takes this long to write. */
  const CHUNK_MS = 20, slowly = { chunkChars: 1, chunkMs: CHUNK_MS };
  const AFTER = ',"already_said_as":""}'.length * CHUNK_MS;
  const slow = (script: (call: AnthropicCall) => AnthropicReply, body: (r: WorkerRig) => Promise<void>) =>
    run({ anthropic: { script, ...slowly }, tunables: TUNABLES }, async (r) => {
      await startTranslating(r, HEARING);
      await phrase(r, 'listen', 'Hello.');
      await saidCount(r, 1);
      await body(r);
      assert.deepEqual(r.logLines.filter((e) => e.event === 'lane_task_failed'), []);
    });
  /** How long the first of these words took from the request to the voice. */
  const took = async (r: WorkerRig, words: string): Promise<number> => { const from = Date.now(); await said(r, words); return Date.now() - from; };
  const writing = (o: Record<string, unknown>): number => JSON.stringify(o).length * CHUNK_MS;

  // catches: the voice waits for the end of the answer, a third of which is not for it
  it('is said as soon as it is known that nothing waits', slow(interpret, async (r) => {
    clause(r, 'we met,');
    await waitFor(() => requests(r, 'finished').length >= 1, 3000, 'the request');
    const ms = await took(r, 'we met,'), whole = writing({ translation: 'WE MET,', wait: false, already_said_as: '' });
    assert.ok(ms < whole - AFTER / 2, `${ms} ms, and the whole answer takes ${whole} ms`);
  }));

  // catches: a translation is said before the answer tells that it has to wait
  it('is not said while the answer has not told whether it waits', slow(except((a) => (a.kind === 'finished' && a.words === 'he warns of it,' && !a.ended ? answer({ translation: 'HE WARNS OF IT,', wait: true }) : null)) as (call: AnthropicCall) => AnthropicReply, async (r) => {
    clause(r, 'he warns of it,');
    await waitFor(() => requests(r, 'finished').length >= 1, 3000, 'the request');
    await wait(writing({ translation: 'HE WARNS OF IT,', wait: true, already_said_as: '' }) + 200);
    assert.equal(all(r), '');
  }));
});

describe('the last words of a phrase', { concurrency: 6 }, () => {
  /** A phrase whose first clause was heard and whose last words get these answers, one a request, then the usual one. */
  const ends = (first: string, last: string, answers: AnthropicReply[], heardAs: string, asks: number) => rig(except((a) => (a.kind === 'finished' && a.words === last && answers.shift()) || null), async (r) => {
    clause(r, first); await said(r, first);
    await final(r, `${first} ${last}`);
    await final(r, 'Next one.');
    await said(r, 'Next one.');
    await wait(100);
    assert.equal(all(r), `${heardAs} NEXT ONE.`);
    assert.equal(requests(r, 'finished').filter((a) => a.words === last).length, asks);
    assert.equal(toldUnsaid(r).length, 0, 'the line is marked as not said');
  });
  const DOORBELL = 'after he could not hear his doorbell from the garage', TEAM = 'the country is known for its team and its players';

  // catches: a translation is demanded for words the listener has heard, and the sentence is told again to have one
  it('are not said again when the listener heard their meaning already', ends(DOORBELL, 'could.', [answer({ already_said_as: 'COULD NOT HEAR' })], loud(DOORBELL), 1));
  // catches: the answer's word is taken for it, and words nobody heard are lost
  // catches: a number missing from the quote is taken for one written in words, and nobody hears it
  it('are said when the words quoted for them lack their number', ends(DOORBELL, 'could 7.', [answer({ already_said_as: 'COULD NOT HEAR' })], loud(`${DOORBELL} could 7.`), 2));
  it('are said when the words quoted for them were never heard', ends(DOORBELL, 'today.', [answer({ already_said_as: 'THIS MORNING' })], loud(`${DOORBELL} today.`), 2));
  // catches: a repetition of the speaker is dropped as already said
  it('are said twice when the speaker says them twice', ends('we met them all,', 'we met them all', [answer({ already_said_as: 'WE MET THEM ALL,' })], loud('we met them all, we met them all'), 2));
  // catches: a sentence told again from its beginning is said ("Argentina is known for ... Argentina is known for ...")
  it('do not bring the whole sentence again', ends(TEAM, 'being among the best.', [answer({ translation: loud(`${TEAM} being among the best.`) })], loud(`${TEAM} being among the best.`), 2));
  // the same, twice: the words are translated by themselves rather than lost or told again
  it('are said by themselves when the sentence comes back again', ends(TEAM, 'being among the best.', Array.from({ length: 2 }, () => answer({ translation: loud(`${TEAM} being among the best.`) })),
    loud(`${TEAM} being among the best.`), 2));
});

describe('a clause and what is around it', { concurrency: 6 }, () => {
  // catches: a clause takes its place before an earlier final is admitted
  it('is heard after what was said before it, even when the disk holds that up', rig(interpret, async (r) => {
    const rule = r.journal.failWhen(commitsKeyWithPrefix('admission:'), 'journal_timeout');
    await final(r, 'First one.');
    clause(r, CLAUSES[0]!);
    await wait(200);
    assert.equal(all(r), '');
    r.journal.stopFailing(rule);
    await final(r, CLAUSES[0]!);
    await said(r, CLAUSES[0]!);
    assert.equal(all(r), loud(`First one. ${CLAUSES[0]}`));
  }));

  it('stays silent once the person turns the translation off', rig(interpret, async (r) => {
    clause(r, CLAUSES[0]!); await said(r, CLAUSES[0]!);
    await r.worker.laneStop({ type: 'lane_stop', request_id: 'x', control_id: 'off', lane: 'listen', mode: 'own' });
    const before = r.dialogue.textsSent().length;
    clause(r, CLAUSES[1]!);
    await final(r, CLAUSES[0]! + CLAUSES[1]!);
    await wait(200);
    assert.equal(r.dialogue.textsSent().length, before);
  }));

  // catches: words from before the switch are said
  it('is not said when it began before the translation was turned on', rig(interpret, async (r) => {
    await r.worker.laneStop({ type: 'lane_stop', request_id: 'x', control_id: 'off', lane: 'listen', mode: 'own' });
    await r.activate('listen', 'de', 2);
    const before = r.anthropic.calls.length;
    clause(r, CLAUSES[0]!, { first: -SAMPLE_RATE });
    await wait(150);
    assert.equal(r.anthropic.calls.length, before);
  }));

  // catches: the end of a clause that failed is told with no line to mark
  it('is marked on its line, once the line is there, when it was not heard', rig(interpret, async (r) => {
    r.capture.autoRender = false;
    clause(r, CLAUSES[0]!); await said(r, CLAUSES[0]!);
    r.capture.cancelPolicy = (): CancelResultBody => ({ fenced_at_frame: 100, irrevocable_frames: 100, effect_state_revoked: true, status: 'partial' });
    r.worker.captureFault({ type: 'fault', scope: 'listen', reason: 'pcm_file_unavailable', parent_key: r.journal.keysWithPrefix('lease:').at(-1)!.slice('lease:'.length) });
    await waitFor(() => dispositions(r).length >= 2, 3000, 'the end of the clause');
    assert.equal(toldUnsaid(r).length, 0, 'a mark without a line');
    r.capture.autoRender = true;
    await final(r, CLAUSES[0]!);
    await waitFor(() => toldUnsaid(r).length === 1, 3000, 'the mark');
    assert.equal(toldUnsaid(r)[0]!.final_ids.length, 1);
  }));

  // catches: the mark is written before the rest of the phrase has its place; a mark written late cannot be played
  it('loses neither the rest of the phrase nor its mark when the disk is slow at the end of it', rig(interpret, async (r) => {
    r.capture.autoRender = false;
    clause(r, CLAUSES[0]!); await said(r, CLAUSES[0]!);
    r.capture.cancelPolicy = (): CancelResultBody => ({ fenced_at_frame: 100, irrevocable_frames: 100, effect_state_revoked: true, status: 'partial' });
    r.worker.captureFault({ type: 'fault', scope: 'listen', reason: 'pcm_file_unavailable', parent_key: r.journal.keysWithPrefix('lease:').at(-1)!.slice('lease:'.length) });
    await waitFor(() => dispositions(r).length >= 2, 3000, 'the end of the clause');
    r.capture.autoRender = true;
    r.journal.failWhen((_lane, c) => c.op === 'commit' && c.records.some((x) => x.key.includes('@final')), 'journal_timeout', 2);
    await final(r, CLAUSES[0]! + CLAUSES[1]!);
    await said(r, CLAUSES[1]!.trim());
    await waitFor(() => toldUnsaid(r).length === 1, 3000, 'the mark');
    await wait(50);
    const before = r.dialogue.textsSent().length;
    await replay(r, 'listen', toldUnsaid(r)[0]!.admission_id);
    await waitFor(() => r.dialogue.textsSent().length > before, 3000, 'the clause played from its mark');
  }));

  // catches: a clause that finds no room at capture is left out
  it('is heard in its turn when more clauses wait for a slow listener than capture has room for', rig(interpret, async (r) => {
    r.capture.autoRender = false;
    const parts = Array.from({ length: 20 }, (_, i) => `${i ? ' ' : ''}then we went to town${i},`);
    for (const c of parts) { clause(r, c); await wait(10); }
    await final(r, parts.join(''));
    await final(r, 'Next one.');
    await waitFor(() => r.capture.parentIds().length > FULL_AT, 3000, 'capture is full');
    const played = new Set<string>();
    await waitFor(() => {
      for (const end of r.capture.parentEnds()) {
        if (played.has(end.parent_key)) continue;
        played.add(end.parent_key);
        void r.capture.deliverTerminal(end.parent_key, { rendered: Number(end.final_frame_count) });
      }
      return all(r).endsWith('NEXT ONE.');
    }, 10_000, 'the last phrase');
    assert.equal(all(r), loud(`${parts.join('')} Next one.`));
  }));

  // catches: a clause keeps the pace of the one before it however much is waiting
  it('is said faster while it has to wait, and at the pace of the speaker when it does not', rig(interpret, async (r) => {
    r.capture.autoRender = false;
    for (const c of CLAUSES) { clause(r, c); await said(r, c.trim()); }
    const [, first, second, third] = speeds(r);
    assert.ok(first! < 1.4, `the first clause waits for nothing and has speed ${first}`);
    assert.deepEqual([second, third], [1.4, 1.4]);
  }, { dialogue: { framesPerChar: 2400 }, tunables: { ...TUNABLES, 'voice.pace_max': 1.4 } }));

  // catches: the wait is counted only from the sound that has already come
  it('is said faster when the clause before it is still being voiced', rig(interpret, async (r) => {
    r.capture.autoRender = false;
    for (const c of CLAUSES.slice(0, 2)) { clause(r, c); await said(r, c.trim()); }
    const [, , second] = speeds(r);
    assert.equal(second, 1.4);
  }, { dialogue: { framesPerChar: 2400, fragmentSizes: [9600, 1_000_000], betweenPiecesMs: (text: string) => (text.includes(loud('the whole team')) ? 400 : 0) }, tunables: { ...TUNABLES, 'voice.pace_max': 1.4 } }));

  // catches: what has been heard is told by the clock, which goes on when the sound stops
  it('is said faster when the sound of the clause before it has stopped halfway', rig(interpret, async (r) => {
    r.capture.autoRender = false;
    clause(r, CLAUSES[0]!);
    await said(r, CLAUSES[0]!);
    await waitFor(() => r.capture.of('parent_end').length === 2, 3000, 'the whole sound of the first clause');
    await r.capture.deliverProgress(String(r.capture.of('parent_end')[1]!.parent_key), { rendered: 480 });
    await wait(600);
    clause(r, CLAUSES[1]!);
    await said(r, CLAUSES[1]!.trim());
    assert.equal(speeds(r)[2], 1.4);
  }, { dialogue: { framesPerChar: 960 }, tunables: { ...TUNABLES, 'voice.pace_max': 1.4 } }));

  // catches: a voice that has fallen behind races
  it('is never said more than 1.2 times faster, however much is waiting', rig(interpret, async (r) => {
    r.capture.autoRender = false;
    for (const c of CLAUSES) { clause(r, c); await said(r, c.trim()); }
    assert.equal(Math.max(...speeds(r)), 1.2);
  }, { dialogue: { framesPerChar: 2400 } }));

  it('keeps the speed the person chose', rig(interpret, async (r) => {
    r.capture.autoRender = false;
    for (const c of CLAUSES) { clause(r, c); await said(r, c.trim()); }
    assert.ok(r.capture.of('pcm_block').every((m) => m.speed === undefined), 'capture was told another speed');
  }, { config: { voice_out: { speed: 0.9 } } }));

  it('loses no word and repeats none however the clauses and the answers are timed', (() => {
    const rnd = random(Number(process.env.R9_SEED ?? 11));
    return rig(async (call) => {
      await wait(rnd() * 60);
      if (asked(call).kind === 'finished' && rnd() < 0.15) return { kind: 'http', status: 400 };
      if (asked(call).kind === 'finished' && rnd() < 0.1) return answer({});
      return interpret(call);
    }, async (r) => {
      const text: string[] = [];
      for (let i = 0; i < 25; i++) {
        const parts = Array.from({ length: 1 + Math.floor(rnd() * 5) }, (_, k) => `${k ? ' ' : ''}w${String.fromCharCode(97 + i)}${String.fromCharCode(97 + k)} and ${'x'.repeat(k + 1)}q${i}`);
        const ended = rnd() < 0.6 ? parts.length : parts.length - 1;
        for (const p of parts.slice(0, ended)) { clause(r, p); await wait(rnd() * 80); }
        text.push(parts.join(''));
        await final(r, parts.join(''));
        if (rnd() < 0.3) await wait(rnd() * 200);
      }
      await final(r, 'end.');
      await waitFor(() => all(r).endsWith('END.'), 20_000, 'the last phrase');
      assert.equal(all(r), loud([...text, 'end.'].join(' ')));
      assert.ok(requests(r, 'finished').length > 25, 'hardly any clause was said early');
      assert.equal(toldUnsaid(r).length, 0);
    });
  })());
});

/** Characters a person says in an hour of speech without a pause (two recorded talks, 894 and 949 a minute). */
const HOUR_OF_SPEECH = 920 * 60;
/** What the translator may cost for such an hour, in dollars at the price file's rates, on a stand-in that bills four
 *  characters a token: it holds what is paid twice, not the price on the real service. */
const TRANSLATOR_HOUR_USD = 2;
/** What the ledger of a call charges for these bills. */
function charged(bills: UsageRecord[]): number {
  const dir = makeTempDir('hour-of-talk'), ledger = new SpendLedger(path.join(dir, 'spend.sqlite'), path.resolve(import.meta.dirname, '../../../config/prices.json'));
  try {
    for (const bill of bills) assert.equal(ledger.recordUsage(bill.call_id, bill), 'recorded');
    assert.equal(ledger.breakdown(bills[0]!.call_id).unpriced, 0, 'a bill without a price');
    return ledger.monthToDate();
  } finally { ledger.close(); removeDir(dir); }
}

describe('what the other person said', () => {
  // catches: the translator knows only one of the two: "the lift" is somebody's car after the other one spoke of the elevator
  it('is told to the translator with the talk, and is never spoken as a translation', { timeout: 30_000 }, rig(interpret, async (r) => {
    await phrase(r, 'speak', 'they check the elevator until ten.');
    clause(r, 'so we need the lift for three hours,'); await wait(15);
    await final(r, 'so we need the lift for three hours,');
    await waitFor(() => /THREE HOURS/.test(all(r)), 8000, 'the phrase heard');
    const told = r.anthropic.calls.filter((c) => c.kind === 'translation').map((c) => JSON.parse(c.userText) as { new_words?: string; source?: string; recent_context: { other_person?: string }[] });
    const asked = told.filter((c) => /lift/.test(c.new_words ?? c.source ?? ''));
    assert.ok(asked.length > 0, 'the phrase was translated');
    for (const c of asked) assert.deepEqual(c.recent_context.filter((s) => s.other_person).map((s) => s.other_person), ['they check the elevator until ten.']);
    assert.ok(!/ELEVATOR/.test(all(r)), 'the words of the listener are not said to them');
  }));
});

describe('a long talk', () => {
  // catches: the talk before a phrase is paid in full with every clause; or it is cut short to save
  it('costs an hour what the price of repeated text allows, and the translator still knows what was said before', { timeout: 60_000 }, rig(interpret, async (r) => {
    const PHRASES = 45;
    const spoken = (n: number): string[] => [`in the week number ${'abcdefghij'[n % 10]} we met the whole team,`, ' they would like to start before the summer,', ' and nobody knows the final price of it yet.'];
    for (let n = 0; n < PHRASES; n++) {
      for (const text of spoken(n)) { clause(r, text); await wait(15); }
      await final(r, spoken(n).join(''));
      await waitFor(() => all(r).split('FINAL PRICE').length === n + 2, 8000, `phrase ${n + 1} heard`);
    }
    const bills = r.journal.eventsOfKind('usage').map((e) => e.payload as UsageRecord).filter((u) => u.kind === 'translation');
    // the last third of the talk, when its memory is long: what an hour of it comes to
    const late = bills.slice(Math.floor(bills.length * 2 / 3)), characters = spoken(0).join('').length * PHRASES / 3;
    const hour = charged(late) * HOUR_OF_SPEECH / characters;
    console.log(`# translator, an hour of speech without a pause: $${hour.toFixed(2)}`);
    assert.ok(hour <= TRANSLATOR_HOUR_USD, `an hour of speech costs $${hour.toFixed(2)}`);
    const told = r.anthropic.calls.filter((c) => c.kind === 'translation').slice(-6).map((c) => (JSON.parse(c.userText) as { recent_context: { source: string; translation: string }[] }).recent_context);
    for (const talk of told) assert.ok(talk.reduce((n, s) => n + s.source.length + s.translation.length, 0) >= 8000, 'the memory of the talk was cut');
  }));
});
