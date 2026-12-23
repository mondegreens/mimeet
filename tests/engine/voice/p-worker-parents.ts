// How the worker opens a synthesis parent while other events arrive, on mock vendors. Failures a person would meet: a phrase
// spoken twice after a retry, a phrase that silently never plays, a lane that stops speaking for the rest of the call after one
// parent could not start, and translated speech that still goes out after the person turned the lane off.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { commitsKeyWithPrefix } from './fixtures/journal-faultable.ts';
import { dispositions, keysOf, startTranslating, withWorker } from './fixtures/worker-rig.ts';
import { waitFor } from './fixtures/wait.ts';

const DICTIONARY = [{ pronunciation_dictionary_id: 'dictionary-1', version_id: 'version-1' }];

describe('a retried parent is the only parent for its phrases', () => {
  // catches: while the retry's lease is being journaled, another event opens a second parent for the same phrase
  it('opens no other parent while a retry is opening, and speaks each phrase once', () => withWorker({ translations: { да: 'yes', нет: 'no' } }, async (rig) => {
    await startTranslating(rig);
    rig.dialogue.failNext({ code: 'service_error', afterAudioMessages: 0 });
    const release = rig.journal.holdWhen(commitsKeyWithPrefix('lease:'), 1);
    await rig.say('speak', 'да');
    await waitFor(() => rig.logLines.some((line) => line.event === 'synthesis_socket_fault'), 8000, 'the failure of the first attempt');
    await rig.say('speak', 'нет');
    await waitFor(() => rig.anthropic.translationCalls().some((call) => call.source === 'нет'), 8000, 'the second phrase translated');
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(keysOf(rig, 'lease:').length, 1, 'a parent opened while the retry was opening');
    release();
    await waitFor(() => dispositions(rig, 'said').length === 2, 8000, 'both phrases said');
    assert.equal(rig.dialogue.contextsWithText('yes').length, 2, 'the failed attempt and its one retry, nothing more');
    assert.equal(rig.dialogue.contextsWithText('no').length, 1);
  }));
});

describe('a parent that cannot start ends as a failure', () => {
  // catches: an error while the parent's transport is created leaves the parent generating, so the lane never speaks again
  it('settles the phrase and keeps the lane speaking when the synthesis route refuses its configuration', () => withWorker({
    translations: { да: 'yes', нет: 'no' }, dictionaries: DICTIONARY, planChanges: (input) => ({ synthesis: { endpoint: 'dialogue_ws', model: 'eleven_v4_flash', voice_id: `stock-voice-${String(input.lane)}`, preset: 'auto', output_format: 'pcm_48000' } }),
  }, async (rig) => {
    await startTranslating(rig);
    await rig.say('speak', 'да');
    await waitFor(() => dispositions(rig, 'faulted').length === 1, 8000, 'the faulted phrase');
    await rig.say('speak', 'нет');
    await waitFor(() => dispositions(rig, 'faulted').length === 2, 8000, 'the next phrase handled too');
    assert.ok(rig.capture.parentEnds().every((end) => end.generation === 'failed'));
    assert.ok(rig.capture.laneFaults('speak').some((f) => f.reason === 'route_unavailable'));
  }));
});

describe('turning a lane off while its parent opens', () => {
  // catches: the parent resumes after the stop and sends its text, billed and audible
  it('sends no text and keeps no socket when the lane stops while the parent\'s usage is being journaled', () => withWorker({ translations: { да: 'yes' } }, async (rig) => {
    await startTranslating(rig);
    const release = rig.journal.holdWhen(commitsKeyWithPrefix('usage:['));
    await rig.say('speak', 'да');
    await waitFor(() => keysOf(rig, 'lease:').length === 1, 8000, 'the parent\'s lease');
    await rig.worker.laneStop({ control_id: 'stop-1', lane: 'speak', mode: 'own' });
    release();
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(rig.dialogue.textsSent().join('').includes('yes'), false, 'text went to the service after the lane stopped');
    assert.equal(rig.dialogue.openContexts().length, 0);
    assert.equal(dispositions(rig, 'cancelled_by_person').length, 1);
  }));
});
