// What the other side hears first when Speak as is turned on: that the call is recorded and translated by an AI voice (mock vendors,
// fake capture). Failures a person would hear or answer for: the phrase never said, said after their own words, said again for every
// phrase or after a restart, said in a language the listener was not chosen for, or shown as said when nobody heard it.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { interpret } from './fixtures/interpreter.ts';
import { SAMPLE_RATE, dispositions, laneDesired, startTranslating, withWorker, type WorkerRig, type WorkerRigOptions } from './fixtures/worker-rig.ts';
import { commitsKeyWithPrefix } from './fixtures/journal-faultable.ts';
import type { AnthropicCall } from './mock-vendors/anthropic.ts';
import { waitFor } from './fixtures/wait.ts';

const ENGLISH = 'This call is recorded and translated by an AI voice. Is that okay?';
const OWN_VOICE = 'This call is recorded and translated by an AI copy of my voice. Is that okay?';
const SPANISH = 'Esta llamada se graba y la traduce una voz de IA. ¿Le parece bien?';
const FRENCH = 'Cet appel est enregistré et traduit par une voix IA. Cela vous convient ?';
const translations = { [ENGLISH]: SPANISH, 'good morning': 'buenos días', 'see you': 'hasta luego' };

const on: WorkerRigOptions = { config: { voice_out: { notice: true } }, translations };
const spoken = (rig: WorkerRig): string => rig.dialogue.textsSent().join('');
const times = (rig: WorkerRig, text: string): number => spoken(rig).split(text).length - 1;
const notices = (rig: WorkerRig): any[] => rig.voiceEvents.filter((e) => e.event.type === 'notice').map((e) => e.event);
const said = (rig: WorkerRig): number => dispositions(rig, 'said').filter((d) => String(d.unit_id).startsWith('notice:')).length;
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const start = (rig: WorkerRig): Promise<void> => startTranslating(rig, { speak: 'es', listen: null });

describe('the other side is told before anything else', () => {
  it('says it in their language before the first words of the person, and shows it', () => withWorker(on, async (rig) => {
    await start(rig);
    await rig.say('speak', 'good morning', { language: 'en' });
    await rig.waitForText('buenos días');
    assert.ok(spoken(rig).indexOf(SPANISH) === 0, `heard first: ${spoken(rig).slice(0, 80)}`);
    assert.deepEqual(notices(rig).map((n) => [n.target, n.text]), [['es', ENGLISH]]);
    await waitFor(() => said(rig) === 1, 5000, 'the notice played to its end');
  }));

  it('is said when the person stays silent', () => withWorker(on, async (rig) => {
    await start(rig);
    await rig.waitForText(SPANISH);
  }));

  it('says it in English without asking the translator', () => withWorker(on, async (rig) => {
    await startTranslating(rig);
    await rig.waitForText(ENGLISH);
    assert.equal(rig.anthropic.translationCalls().length, 0);
  }));

  it('names the copy when the person speaks in a copy of their own voice', () => withWorker({ ...on, translations: {},
    planChanges: () => ({ synthesis: { endpoint: 'dialogue_ws', model: 'eleven_v4_turbo', voice_id: 'own', preset: 'own_clone', output_format: 'pcm_48000' } }) }, async (rig) => {
    await startTranslating(rig);
    await rig.waitForText(OWN_VOICE);
  }));

  it('is no context for the translation of what the person says', () => withWorker(on, async (rig) => {
    await start(rig);
    await rig.waitForText(SPANISH);
    await rig.say('speak', 'good morning', { language: 'en' });
    await rig.waitForText('buenos días');
    const request = JSON.stringify(rig.anthropic.translationCalls().at(-1)!.request.messages);
    assert.ok(!request.includes('recorded'), request);
  }));
});

describe('it is said once in a language', () => {
  it('is not said again when Speak is turned off and on', () => withWorker(on, async (rig) => {
    await start(rig);
    await waitFor(() => said(rig) === 1, 5000, 'the notice played');
    await rig.worker.laneStop({ control_id: 'off', lane: 'speak', mode: 'own' });
    await rig.activate('speak', 'es', 2);
    await rig.say('speak', 'good morning', { language: 'en' });
    await rig.waitForText('buenos días');
    assert.equal(times(rig, SPANISH), 1);
  }));

  it('is said in the new language when the person changes it', () => withWorker({ ...on, anthropic: { script: (call: AnthropicCall) => ({ kind: 'translated',
    target_text: JSON.stringify(call.request.system).includes('Target language: fr') ? FRENCH : SPANISH }) }, translations: undefined }, async (rig) => {
    await start(rig);
    await waitFor(() => said(rig) === 1, 5000, 'the Spanish notice');
    await rig.activate('speak', 'fr', 2);
    await rig.waitForText(FRENCH);
    assert.equal(times(rig, SPANISH), 1);
  }));

  it('is not said again after the worker restarts', () => withWorker(on, async (rig) => {
    await start(rig);
    await waitFor(() => said(rig) === 1, 5000, 'the notice played');
    await rig.restart({ lanes: { speak: laneDesired('translate', 'es', 1, 'plan-speak-1'), listen: laneDesired() } });
    await rig.activate('speak', 'es', 2);
    await rig.say('speak', 'see you', { language: 'en' });
    await rig.waitForText('hasta luego');
    assert.equal(times(rig, SPANISH), 1);
  }));
});

describe('a notice nobody heard is not taken for one that was', () => {
  it('marks it when its translation fails, goes on with the call, and says it on Play Again', () => {
    let fail = true;
    return withWorker({ ...on, translations: undefined, anthropic: { script: (call: AnthropicCall) => (call.source !== ENGLISH ? { kind: 'translated', target_text: 'buenos días' }
      : fail ? { kind: 'refusal' } : { kind: 'translated', target_text: SPANISH }) } }, async (rig) => {
      await start(rig);
      await waitFor(() => notices(rig).some((n) => n.state === 'faulted'), 8000, 'the mark on the notice');
      await rig.say('speak', 'good morning', { language: 'en' });
      await rig.waitForText('buenos días');
      fail = false;
      const [first] = notices(rig);
      await Promise.all([1, 2].map(() => rig.worker.replayRequest({ type: 'replay_request', lane: 'speak', interval_id: first.admission_id, command_generation: 1 })));
      await rig.waitForText(SPANISH);
      await waitFor(() => said(rig) === 1, 5000, 'the notice played');
      assert.equal(times(rig, SPANISH), 1, 'two presses say it once');
    });
  });

  it('is said when Speak is turned on again after it was stopped before a sound', () => withWorker({ ...on, translations: undefined,
    anthropic: { script: async (call: AnthropicCall) => { await pause(300); return { kind: 'translated', target_text: call.source === ENGLISH ? SPANISH : call.source }; } } as never }, async (rig) => {
    await start(rig);
    await waitFor(() => notices(rig).length === 1, 5000, 'the notice on its way');
    await rig.worker.laneStop({ control_id: 'off', lane: 'speak', mode: 'own' });
    assert.ok(notices(rig).some((n) => n.state === 'cancelled_by_person'));
    await rig.activate('speak', 'es', 2);
    await rig.waitForText(SPANISH);
  }));

  it('goes before a clause translated while the person still speaks, when the journal is slow to take it', () => withWorker({ ...on, translations: undefined,
    anthropic: { script: (call: AnthropicCall) => (call.source === ENGLISH ? { kind: 'translated', target_text: SPANISH } : interpret(call)) } }, async (rig) => {
    rig.journal.failWhen(commitsKeyWithPrefix('admission:speak:notice:'), 'journal_timeout', 1);
    await start(rig);
    rig.worker.clause?.('speak', { provider_session: 'session-speak', text: 'we met the whole team on Tuesday,', from: 0, language: 'en', source_ref: rig.refs.mic,
      range: { first: 20 * SAMPLE_RATE, end_exclusive: 22 * SAMPLE_RATE } });
    await rig.waitForText(SPANISH);
    await rig.say('speak', 'we met the whole team on Tuesday, and', { language: 'en' });
    await waitFor(() => /TEAM/.test(spoken(rig)), 5000, 'the words of the person');
    assert.equal(spoken(rig).indexOf(SPANISH), 0, `heard first: ${spoken(rig).slice(0, 80)}`);
  }));

  it('waits for a slow journal instead of being skipped, and stays first', () => withWorker(on, async (rig) => {
    rig.journal.failWhen(commitsKeyWithPrefix('admission:speak:notice:'), 'journal_timeout', 1);
    await start(rig);
    await rig.say('speak', 'good morning', { language: 'en' });
    await rig.waitForText('buenos días');
    assert.equal(spoken(rig).indexOf(SPANISH), 0);
    assert.equal(notices(rig).filter((n) => n.state === undefined).length, 1);
  }));
});

describe('it stays out of where it does not belong', () => {
  it('is not said when the person turned it off in Settings', () => withWorker({ ...on, config: { voice_out: { notice: false } } }, async (rig) => {
    await start(rig);
    await rig.say('speak', 'good morning', { language: 'en' });
    await rig.waitForText('buenos días');
    assert.equal(times(rig, SPANISH), 0);
    assert.equal(notices(rig).length, 0);
  }));

  it('is not said to the person themselves by Listen as', () => withWorker(on, async (rig) => {
    await startTranslating(rig, { speak: null, listen: 'es' });
    await rig.say('listen', 'good morning', { language: 'en' });
    await rig.waitForText('buenos días');
    assert.equal(times(rig, SPANISH), 0);
  }));
});
