// The worker's output path on mock vendors, for the parts a person hears or reads beside the words: which stock voice speaks, what
// happens when synthesis fails mid-call, whether audible speech is ever revised, the backlog and timing the window shows, and the
// glossary bound, and the output reserved before more text is admitted. Failures: a wrong or changing voice, a failed phrase
// repeated after part of it played, a backlog that hides unplayed audio, a glossary that overruns the recognizer's limit, a phrase
// opened without room for its audio or left waiting after the room came back.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { ROUTE_MANIFEST } from '../../../engine/src/voice/route-resolver.ts';
import { dispositions, keysOf, parentKeysOf, startTranslating, withWorker, type WorkerRig } from './fixtures/worker-rig.ts';
import { UNKNOWN_STATUS, ZERO_OUTPUT } from './fixtures/fake-capture.ts';
import { waitFor } from './fixtures/wait.ts';

function tone(hz: number, seconds: number, rate = 48000): Int16Array {
  const out = new Int16Array(Math.round(seconds * rate));
  for (let i = 0; i < out.length; i++) out[i] = Math.round(8000 * (0.7 * Math.sin(2 * Math.PI * hz * i / rate) + 0.3 * Math.sin(4 * Math.PI * hz * i / rate)));
  return out;
}
const spokenText = (rig: WorkerRig): string => rig.dialogue.textsSent().join('');
function hearSpeak(rig: WorkerRig, pcm: Int16Array): void {
  for (let at = 0; at < pcm.length; at += 4800) rig.worker.audio('speak', pcm.subarray(at, at + 4800), 48000);
}

describe('the Automatic voice follows the lane\'s own source', () => {
  // catches: the plan's default voice is used although the evidence names the other preset
  it('speaks with the higher stock voice after the lane heard a higher voice', () => withWorker({ translations: { да: 'yes' } }, async (rig) => {
    await startTranslating(rig);
    hearSpeak(rig, tone(220, 2));
    await rig.say('speak', 'да');
    await rig.waitForText('yes');
    const [context] = rig.dialogue.contextsWithText('yes');
    assert.deepEqual(context!.voices, [ROUTE_MANIFEST.stock_voices.higher]);
  }));

  // catches: opening the socket for the new voice closes the one the previous parent still streams on, cutting its audio
  it('finishes the previous phrase in its voice when the next phrase starts in another', () => withWorker({ translations: { да: 'yes', нет: 'no' } }, async (rig) => {
    await startTranslating(rig);
    const release = rig.dialogue.holdAudio();
    await rig.say('speak', 'да');
    await rig.waitForText('yes');
    hearSpeak(rig, tone(220, 2));
    await rig.say('speak', 'нет');
    await rig.waitForText('no');
    const [first] = rig.dialogue.contextsWithText('yes'), [second] = rig.dialogue.contextsWithText('no');
    assert.notDeepEqual(first!.voices, second!.voices, 'the voice did not change, so the test proves nothing');
    release();
    await waitFor(() => dispositions(rig, 'said').length === 2, 8000, 'both phrases said');
    assert.ok(rig.capture.parentEnds().every((end) => end.generation === 'complete'));
  }));
});

describe('a synthesis failure during the call', () => {
  // catches: capture is asked about a phrase it was never given; it cannot know it, and the retry is lost to its "unknown"
  it('says a phrase again once, with no question to capture, when synthesis failed before any sound', () => withWorker({ translations: { да: 'yes' }, dialogue: { acceptModels: [] } }, async (rig) => {
    await startTranslating(rig);
    await rig.say('speak', 'да');
    await waitFor(() => dispositions(rig).some((d) => d.state === 'faulted'), 8000, 'the faulted disposition');
    assert.equal(rig.capture.of('cancel_status').length, 0);
    assert.equal(keysOf(rig, 'lease:').length, 2, 'one retry, no more');
  }));

  /** One turn of two phrases in one parent; the voice breaks off once the first phrase's sound has reached capture. */
  const breakMidSound = async (rig: WorkerRig): Promise<void> => {
    await startTranslating(rig);
    await rig.say('speak', 'да', { cause: 'safeguard' });
    await waitFor(() => rig.capture.of('pcm_block').length > 0, 8000, 'the first sound at capture');
    rig.dialogue.failNext({ code: 'internal_error', afterAudioMessages: 0 });
    await rig.say('speak', 'нет');
  };

  const answer = (rig: WorkerRig): void => {
    const asked = rig.capture.of('cancel_status')[0]!;
    void rig.worker.cancelStatusReply({ type: 'cancel_status_reply', request_id: asked.request_id, parent_key: asked.parent_key, result: { parent_key: asked.parent_key, ...ZERO_OUTPUT } } as never);
  };

  // failure: a phrase waits to be said again and the next one is heard before it
  it('gives capture nothing said later while a phrase may still be said again', () => withWorker({ translations: { да: 'yes', нет: 'no', три: 'three' }, cancelPolicy: () => null }, async (rig) => {
    await breakMidSound(rig);
    await waitFor(() => rig.capture.of('cancel_status').length === 1, 8000, 'capture asked about the broken phrase');
    const broken = rig.capture.blocks()[0]!.parent_id;
    await rig.say('speak', 'три');
    await waitFor(() => rig.dialogue.contextsWithText('three')[0]?.finalSent === true, 8000, 'the next phrase voiced');
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(rig.capture.blocks().every((block) => block.parent_id === broken), 'the later phrase was given to capture first');
    answer(rig);
    await waitFor(() => dispositions(rig, 'said').length === 3, 8000, 'every phrase said');
  }));

  // failure: the rest of a translation arrives while its broken voice is being decided, and the phrase is heard twice
  it('says a phrase whose voice broke before its translation ended once', () => withWorker({ cancelPolicy: () => null,
    translations: { да: 'we looked at the plan together, and it seems good to us, so let us begin with its first part' }, anthropic: { chunkMs: 15, chunkChars: 6 } }, async (rig) => {
    await startTranslating(rig);
    await rig.say('speak', 'да');
    await waitFor(() => rig.capture.of('pcm_block').length > 0, 8000, 'the first sound at capture');
    rig.dialogue.failNext({ code: 'internal_error', afterAudioMessages: 0 });
    await waitFor(() => rig.capture.of('cancel_status').length === 1, 8000, 'capture asked about the broken phrase');
    const parts = keysOf(rig, 'range:').length;
    await waitFor(() => keysOf(rig, 'range:').length > parts, 8000, 'more of the translation saved while the voice is being decided');
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(keysOf(rig, 'lease:').length, 1, 'the phrase was given a second voice of its own');
    answer(rig);
    await waitFor(() => dispositions(rig, 'said').length === 1, 8000, 'the phrase said');
    assert.equal(keysOf(rig, 'lease:').length, 2);
  }));

  // catches: a phrase part of which was given to capture is retried without capture's proof that none of it was heard
  it('retries a phrase cut off mid-sound only on proof that none of it was heard', () => withWorker({ translations: { да: 'yes', нет: 'no' } }, async (rig) => {
    await breakMidSound(rig);
    await waitFor(() => dispositions(rig, 'said').length === 2, 8000, 'both phrases said by the retry');
    assert.equal(rig.capture.of('cancel_status').length, 1);
    assert.equal(keysOf(rig, 'lease:').length, 2);
  }));

  it('exposes the phrase as uncertain when capture cannot prove that none of it was heard', () => withWorker({ translations: { да: 'yes', нет: 'no' }, cancelPolicy: () => UNKNOWN_STATUS }, async (rig) => {
    await breakMidSound(rig);
    await waitFor(() => dispositions(rig, 'uncertain').length === 2, 8000, 'the uncertain dispositions');
    assert.equal(keysOf(rig, 'lease:').length, 1, 'retried without proof');
  }));
});

describe('audible speech is never revised silently', () => {
  // catches: a final counts as audible before any of its translation rendered, or never
  it('marks a final audible only once capture reports rendered frames of it', () => withWorker({ translations: { да: 'yes' }, autoRender: false }, async (rig) => {
    await startTranslating(rig);
    const { key } = await rig.say('speak', 'да');
    await rig.waitForParents(1);
    assert.equal(rig.worker.isAudible(key), false);
    await rig.capture.deliverProgress(parentKeysOf(rig)[0]!, { rendered: 480 });
    assert.equal(rig.worker.isAudible(key), true);
  }));

  // catches: playback waits for alignment, or a disagreeing alignment fails the parent
  it('plays and settles a parent whose alignment disagrees with its text', () => withWorker({ translations: { да: 'yes' }, dialogue: { alignment: 'disagree' } }, async (rig) => {
    await startTranslating(rig);
    await rig.say('speak', 'да');
    await waitFor(() => dispositions(rig, 'said').length === 1, 8000, 'the said disposition');
  }));
});

describe('the outstanding generation keeps its output reserved before more text is admitted', () => {
  const slowed = (rig: WorkerRig): boolean => rig.capture.statuses('speak').some((s) => s.backlog?.delayed === true);

  // catches: a new parent opens while every synthesis slot of the lane is still generating
  it('holds the next phrase while the only slot generates, then speaks it after the first', () => withWorker({ translations: { да: 'yes', нет: 'no' }, tunables: { 'voice.contexts_per_lane': 1 } }, async (rig) => {
    await startTranslating(rig);
    const release = rig.dialogue.holdAudio();
    await rig.say('speak', 'да');
    await rig.waitForText('yes');
    await rig.say('speak', 'нет');
    await waitFor(() => slowed(rig), 3000, 'the lane reporting delayed output');
    assert.equal(keysOf(rig, 'lease:').length, 1, 'a second parent opened while the only slot was generating');
    assert.equal(spokenText(rig).includes('no'), false);
    release();
    await waitFor(() => dispositions(rig, 'said').length === 2, 8000, 'both phrases said');
    assert.ok(spokenText(rig).indexOf('yes') < spokenText(rig).indexOf('no'), 'the phrases left out of order');
  }));

  // catches: the spool's room for the device queue is not checked, or its return never wakes the lane
  it('waits for spool room held by unplayed audio and opens the next phrase once capture releases it', () => withWorker({ translations: { да: 'yes', нет: 'no' }, autoRender: false, tunables: { 'spool.disk_bytes_per_lane': 600000 } }, async (rig) => {
    await startTranslating(rig);
    await rig.say('speak', 'да');
    await rig.waitForParents(1);
    await rig.say('speak', 'нет');
    await waitFor(() => slowed(rig), 3000, 'the lane reporting delayed output');
    assert.equal(keysOf(rig, 'lease:').length, 1, 'a parent opened without room for its device queue');
    const frames = Number(rig.capture.parentEnds()[0]!.final_frame_count);
    await rig.capture.deliverTerminal(parentKeysOf(rig)[0]!, { rendered: frames });
    await rig.waitForText('no', 3000);
    assert.deepEqual(rig.capture.laneFaults('speak').map((f) => f.reason).filter((r) => r === 'spool_full' || r === 'generation_exceeds_reservation'), []);
  }));
});

describe('what the window reads about a lane', () => {
  // catches: unrendered audio is not counted, so the backlog looks empty while speech waits to play
  it('counts unrendered audio in the backlog until capture renders it', () => withWorker({ translations: { да: 'yes' }, autoRender: false }, async (rig) => {
    await startTranslating(rig);
    await rig.say('speak', 'да');
    await rig.waitForParents(1);
    await waitFor(() => rig.capture.statuses('speak').some((s) => Number(s.backlog?.unrendered_ms) > 0), 3000, 'a backlog with unrendered audio');
    const frames = Number(rig.capture.parentEnds()[0]!.final_frame_count);
    await rig.capture.deliverTerminal(parentKeysOf(rig)[0]!, { rendered: frames });
    await waitFor(() => Number(rig.capture.statuses('speak').at(-1)?.backlog?.unrendered_ms) === 0, 3000, 'the backlog emptied');
  }));

  // catches: text still waiting for synthesis is not counted, so the backlog looks empty while a translated line waits to be said
  it('counts the characters still waiting for synthesis in the backlog', () => withWorker({ translations: { да: 'yes' } }, async (rig) => {
    await startTranslating(rig);
    const release = rig.anthropic.hold();
    await rig.say('speak', 'да');
    await waitFor(() => rig.capture.statuses('speak').some((s) => Number(s.backlog?.unsynthesized_chars) === 2), 3000, 'two characters waiting in the backlog');
    release();
    await rig.waitForParents(1);
  }));

  // catches: a timing step is skipped or recorded out of order
  it('reports the timing chain of a said unit in order', () => withWorker({ translations: { да: 'yes' } }, async (rig) => {
    await startTranslating(rig);
    await rig.say('speak', 'да');
    await waitFor(() => rig.voiceEvents.some((e) => e.event.type === 'unit_timing'), 8000, 'the unit timing');
    const timing = rig.voiceEvents.find((e) => e.event.type === 'unit_timing')!.event;
    const order = ['admitted_ns', 'translated_ns', 'first_pcm_ns', 'first_render_ns', 'last_render_ns'];
    for (const step of order) assert.equal(typeof timing[step], 'string', `${step} missing`);
    for (let i = 1; i < order.length; i++) assert.ok(BigInt(timing[order[i - 1]!]) <= BigInt(timing[order[i]!]), `${order[i - 1]} after ${order[i]}`);
  }));

  // catches: the glossary is passed on unbounded and the recognizer refuses the session
  it('keeps the glossary inside the recognizer limits of 100 terms and 1000 characters', () => withWorker({}, async (rig) => {
    await startTranslating(rig);
    const glossary = Array.from({ length: 150 }, (_, i) => ({ term: `term-${String(i).padStart(3, '0')}` }));
    await rig.worker.sourceContext({ glossary, context: { participants: [], meeting_terms: [] } });
    const terms = rig.worker.keyterms() as string[];
    assert.ok(terms.length <= 100, `${terms.length} terms`);
    assert.ok(terms.join('').length <= 1000, `${terms.join('').length} characters`);
    assert.deepEqual(terms.slice(0, 3), ['term-000', 'term-001', 'term-002']);
    assert.equal(keysOf(rig, 'context:').length, 1);
  }));

  // catches: the title's words reach no recognizer, or push the names out of its limits
  it('gives the recognizers the names first and then the words of the title, inside the same limits', () => withWorker({}, async (rig) => {
    await startTranslating(rig);
    const words = Array.from({ length: 120 }, (_, i) => `word-${String(i).padStart(3, '0')}`);
    await rig.worker.sourceContext({ glossary: [{ term: 'Anna Berg' }], context: { participants: ['Anna Berg'], meeting_terms: words } });
    const terms = rig.worker.keyterms() as string[];
    assert.deepEqual(terms.slice(0, 2), ['Anna Berg', 'word-000']);
    assert.ok(terms.length <= 100 && terms.join('').length <= 1000, `${terms.length} terms, ${terms.join('').length} characters`);
    assert.deepEqual((rig.worker.sonioxContext() as { terms: string[] }).terms, terms);
  }));

  // catches: the prepared meeting's goal is dropped on the way, so the standby recognizer hears the call without its subject
  it('gives the standby recognizer the meeting goal as general context', () => withWorker({}, async (rig) => {
    await startTranslating(rig);
    await rig.worker.sourceContext({ glossary: [{ term: 'Grant' }], context: { participants: ['Tami'], meeting_terms: [], goal: 'agree the grant budget' } });
    const context = rig.worker.sonioxContext() as { general: { key: string; value: string }[]; terms: string[] };
    assert.deepEqual(context.general, [{ key: 'goal', value: 'agree the grant budget' }]);
    assert.ok(context.terms.includes('Grant'));
  }));
});

describe('both directions keep going through long overlapping speech', () => {
  // catches: one shared slot for both lanes, so one direction stalls or drops phrases while the other talks
  it('says every phrase of both lanes in order over three minutes of overlapping speech', () => withWorker({}, async (rig) => {
    await startTranslating(rig, { speak: 'en', listen: 'en' });
    const PER_LANE = 45;
    for (let i = 0; i < PER_LANE; i++) {
      await rig.say('speak', `мой ${i}`);
      await rig.say('listen', `твой ${i}`);
    }
    for (const lane of ['speak', 'listen'] as const) {
      await waitFor(() => dispositions(rig, 'said').filter((d) => d.lane === lane).length === PER_LANE, 60_000, `${lane}: every phrase said`);
    }
    const text = spokenText(rig);
    for (const word of ['мой', 'твой']) {
      const at = Array.from({ length: PER_LANE }, (_, i) => text.indexOf(`${word} ${i} (translated)`));
      assert.ok(at.every((x) => x >= 0), `${word}: a phrase was never spoken`);
      assert.ok(at.every((x, i) => i === 0 || x > at[i - 1]!), `${word}: phrases out of order`);
    }
  }));
});

describe('no paid work runs beside the call\'s own phrases', () => {
  // catches: a background comparison or verification request is added to the worker
  // three `translate`: an admitted unit, the open phrase ahead of its end, and the last words of a phrase said clause by clause
  it('calls the translator only for the phrase being said, in pieces or whole, an admitted unit and its labels', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const source = fs.readFileSync(path.join(here, '../../../engine/src/voice/worker.ts'), 'utf8');
    const calls = [...source.matchAll(/this\.translator\.(\w+)\(/g)].map((m) => m[1]);
    assert.deepEqual(calls.sort(), ['labels', 'reply', 'translate', 'translate', 'translate']);
    assert.equal(/setInterval\([^)]*translat/.test(source), false);
  });
});
