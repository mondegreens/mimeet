import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { dispositions, keysOf, startTranslating, withWorker, type WorkerRig } from './fixtures/worker-rig.ts';
import { waitFor } from './fixtures/wait.ts';

// The worker's pipeline on mock vendors: committed finals → admission → translation → guarded text → synthesis parents → PCM
// blocks to a fake capture, with the journal records each step must leave. Mocks prove the orchestration only.

const spoken = (rig: WorkerRig): string => rig.dialogue.textsSent().join('');
const occurrences = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

describe('only committed speech is translated, and a real short reply is said exactly once', () => {
  // catches: a coalescing timer or a word quota drops a one-word reply
  it('says a one-word reply once and journals its admission before translating it', () => withWorker({ translations: { 'да': 'yes' } }, async (rig) => {
    await startTranslating(rig);
    await rig.say('speak', 'да');
    await rig.waitForParents(1);
    assert.equal(occurrences(spoken(rig), 'yes'), 1);
    assert.equal(keysOf(rig, 'admission:speak:').length, 1);
    const admissionAt = rig.timeline.findIndex((entry) => entry.startsWith('journal:') && entry.includes('admission:speak:'));
    const firstRequest = rig.timeline.findIndex((entry) => entry.startsWith('anthropic:request:'));
    assert.ok(admissionAt >= 0 && admissionAt < firstRequest, 'the admission is durable before translation starts');
    await waitFor(() => dispositions(rig, 'said').length === 1, 5000, 'the said disposition');
  }));

  // catches: the worker waits before admitting a final, so every translated line starts late
  it('admits a final as soon as it arrives', () => withWorker({ translations: { 'да': 'yes' } }, async (rig) => {
    await startTranslating(rig);
    const saidAt = Date.now();
    await rig.say('speak', 'да');
    await waitFor(() => keysOf(rig, 'admission:speak:').length === 1, 600, 'the admission');
    const ms = Date.now() - saidAt;
    assert.ok(ms < 600, `the admission came ${ms} ms after the final; the bound is 600 ms`);
  }));

  // catches: the job size ignores its setting, so a long line is cut into requests that each lose the rest as context
  it('sends a long line within the job size as one translation request', () => withWorker({}, async (rig) => {
    await startTranslating(rig);
    const line = 'Мы обсудили план выпуска на следующий квартал и договорились о сроках. Команда подготовит отчёт к пятнице и пришлёт его всем участникам. После этого мы назначим ещё одну встречу и решим, что делать с бюджетом.';
    await rig.say('speak', line);
    await waitFor(() => rig.anthropic.calls.some((call) => call.kind !== 'serialization'), 5000, 'the translation request');
    await new Promise((resolve) => setTimeout(resolve, 300));
    const requests = rig.anthropic.calls.filter((call) => call.kind !== 'serialization');
    assert.equal(requests.length, 1, `one request for ${line.length} characters, got ${requests.length}`);
    assert.equal(requests[0]!.source, line);
  }));

  // catches: a partial reaches admission
  it('never translates or voices a partial', () => withWorker({}, async (rig) => {
    await startTranslating(rig);
    rig.worker.partial('speak', { source_kind: 'mic', text: 'да', language: null });
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(rig.anthropic.translationCalls().length, 0);
    assert.equal(rig.dialogue.textsSent().length, 0);
  }));

  // catches: identical finals are de-duplicated
  it('keeps two identical finals as two spoken units', () => withWorker({ translations: { 'да': 'yes' } }, async (rig) => {
    await startTranslating(rig);
    await rig.say('speak', 'да');
    await rig.say('speak', 'да');
    await waitFor(() => occurrences(spoken(rig), 'yes') === 2, 8000, 'both replies spoken');
    assert.equal(keysOf(rig, 'admission:speak:').length, 2);
  }));

  // catches: an empty committed final is synthesized
  it('does not admit an empty final', () => withWorker({}, async (rig) => {
    await startTranslating(rig);
    await rig.say('speak', '');
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(keysOf(rig, 'admission:speak:').length, 0);
    assert.equal(rig.anthropic.translationCalls().length, 0);
  }));
});

describe('Own and original open no paid stream', () => {
  // catches: synthesis or translation opens at call start while the lane is Own
  it('makes no translation or synthesis request while Speak is Own', () => withWorker({}, async (rig) => {
    await rig.hello();
    await rig.say('speak', 'встречаемся завтра');
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(rig.anthropic.calls.length, 0);
    assert.equal(rig.dialogue.allContexts().length, 0);
    assert.equal(rig.http.accepted().length, 0);
  }));

  // catches: a prepared target builds its synthesis stream before the switch is committed, so a missing voice key breaks the prepare
  it('prepares a target without the voice key and opens no synthesis stream for it', () => withWorker({ engineKeys: { elevenlabs: '' } }, async (rig) => {
    await rig.hello();
    await rig.routeReady('speak');
    const prepared = await rig.worker.lanePrepare({ type: 'lane_prepare', request_id: 'prepare-only', control_id: 'control-prepare-only', lane: 'speak', target: 'en', target_generation: 1, voice_plan: null }) as { prepared?: boolean; pending?: boolean };
    assert.equal(prepared.prepared, true);
    assert.equal(prepared.pending, true);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(rig.dialogue.connections.length, 0);
    assert.equal(rig.http.accepted().length, 0);
  }));
});

describe('a failed translation keeps the source and never speaks', () => {
  // catches: text from a max_tokens stop is accepted as complete
  it('retries a truncated translation once, then faults the unit without sending text', () => withWorker({ anthropic: { script: () => ({ kind: 'max_tokens' }) } }, async (rig) => {
    await startTranslating(rig);
    await rig.say('speak', 'длинное предложение без конца');
    await waitFor(() => dispositions(rig, 'faulted').length === 1, 8000, 'the faulted disposition');
    assert.equal(rig.anthropic.translationCalls().length, 2, 'one try and one retry');
    assert.equal(rig.dialogue.textsSent().length, 0);
    assert.equal(dispositions(rig, 'faulted')[0]!.reason, 'translation_truncated');
  }));

  // catches: one failed unit stops the lane for the rest of the call
  it('goes on with the next units after one fails', () => withWorker({
    anthropic: { script: (call) => (call.source === 'два' ? { kind: 'refusal' } : { kind: 'translated', target_text: `EN ${call.source}` }) },
  }, async (rig) => {
    await startTranslating(rig);
    for (const word of ['один', 'два', 'три', 'четыре']) await rig.say('speak', word);
    await waitFor(() => ['EN один', 'EN три', 'EN четыре'].every((t) => spoken(rig).includes(t)), 10000, 'units 1, 3 and 4 spoken');
    assert.ok(!spoken(rig).includes('EN два'));
    assert.equal(dispositions(rig, 'faulted').length, 1);
  }));

  // catches: a translation that adds a sentence is spoken without the sentence-for-sentence retry
  it('asks again sentence for sentence when the translation adds a sentence', () => withWorker({
    anthropic: { script: (call) => (String((call.request.system as { text: string }[])[0]!.text).includes('sentence for sentence')
      ? { kind: 'translated', target_text: 'We meet at three.' } : { kind: 'translated', target_text: 'Of course. We meet at three.' }) },
  }, async (rig) => {
    await startTranslating(rig);
    await rig.say('speak', 'Встречаемся в три.');
    await rig.waitForText('We meet at three.');
    assert.equal(rig.anthropic.translationCalls().length, 2);
    assert.ok(!spoken(rig).includes('Of course'));
  }));
});

describe('speech already in the target language is revoiced, not translated', () => {
  // catches: already-target speech is dropped or sent to the translator
  it('revoices an English line on an English Listen lane without a translation request', () => withWorker({}, async (rig) => {
    await startTranslating(rig, { speak: null, listen: 'en' });
    await rig.say('listen', 'see you on Friday', { language: 'en' });
    await rig.waitForText('see you on Friday');
    assert.equal(rig.anthropic.translationCalls().length, 0);
  }));
});

describe('the v3 route serves the targets only v3 speaks', () => {
  // catches: a v3-only target is sent to the v4 WebSocket
  it('speaks a Chichewa target through the HTTP dialogue stream with sealed input', () => withWorker({ translations: { 'привет': 'moni' } }, async (rig) => {
    await startTranslating(rig, { speak: 'ny', listen: null });
    await rig.say('speak', 'привет');
    await waitFor(() => rig.http.accepted().some((request) => request.text.includes('moni')), 8000, 'the HTTP request');
    assert.equal(rig.dialogue.allContexts().length, 0);
  }));
});

describe('lanes never wait for each other', () => {
  // catches: one translation slot is shared by both lanes
  it('keeps Speak translating and speaking while Listen translation is held', () => withWorker({ translations: { 'привет': 'hello', 'hallo': 'привет' } }, async (rig) => {
    await startTranslating(rig, { speak: 'en', listen: 'ru' });
    const release = rig.anthropic.hold((call) => call.source === 'hallo');
    await rig.say('listen', 'hallo', { language: 'de' });
    await rig.say('speak', 'привет');
    await rig.waitForText('hello');
    assert.ok(!spoken(rig).includes('привет'), 'Listen is still held');
    release();
    await rig.waitForText('привет');
  }));
});

describe('each lane counts only its own speech in synthesis', () => {
  // catches: the generation limit counts both lanes together, so Speak waits while Listen's phrase is still being voiced
  it('opens a Speak phrase while a Listen phrase is still generating', () => withWorker({ translations: { 'привет': 'hello', 'hallo': 'привет' }, tunables: { 'voice.contexts_per_lane': 1 } }, async (rig) => {
    await startTranslating(rig, { speak: 'en', listen: 'ru' });
    const release = rig.dialogue.holdAudio();
    await rig.say('listen', 'hallo', { language: 'de' });
    await rig.waitForText('привет');
    await rig.say('speak', 'привет');
    await rig.waitForText('hello', 3000);
    release();
  }));
});

describe('the durable records come before the work they authorize', () => {
  // catches: synthesis input is sent before its range and lease are journaled
  it('journals the target range and the output lease before the first text reaches synthesis', () => withWorker({ translations: { 'да': 'yes' } }, async (rig) => {
    await startTranslating(rig);
    await rig.say('speak', 'да');
    await rig.waitForParents(1);
    const range = rig.timeline.findIndex((entry) => entry.startsWith('journal:') && entry.includes('range:speak:'));
    const lease = rig.timeline.findIndex((entry) => entry.startsWith('journal:') && entry.includes('lease:'));
    const firstText = rig.timeline.findIndex((entry) => entry.startsWith('dialogue:message:') && entry.split(':')[3]!.split(',').includes('inputs'));
    assert.ok(range >= 0 && lease >= 0 && firstText >= 0);
    assert.ok(range < firstText && lease < firstText);
  }));
});

describe('a parent capture no longer holds is never synthesized again, and a replay asks for it explicitly', () => {
  // catches: a recovered parent absent from capture's inventory is resynthesized automatically
  it('quarantines the absent parent as uncertain and replays it only on request, as a new admission', () => withWorker({ translations: { 'да': 'yes' }, autoRender: false }, async (rig) => {
    await startTranslating(rig);
    await rig.say('speak', 'да');
    await rig.waitForParents(1);
    const before = rig.dialogue.textsSent().length;
    await rig.restart({ inventory: [] });
    await waitFor(() => dispositions(rig, 'uncertain').length === 1, 5000, 'the uncertain disposition');
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(rig.dialogue.textsSent().length, before, 'nothing synthesized again on its own');
    const admission = String(dispositions(rig, 'uncertain')[0]!.admission_id);
    await rig.activate('speak', 'en', 2);
    await rig.worker.replayRequest({ lane: 'speak', interval_id: admission, command_generation: 1 });
    await waitFor(() => occurrences(spoken(rig), 'yes') === 2, 8000, 'the replay spoken');
    assert.equal(keysOf(rig, 'admission:speak:').length, 2, 'the replay is a new admission');
  }));

  // catches: a replay of an admission that was said is accepted
  it('refuses a replay of an admission that was never exposed', () => withWorker({ translations: { 'да': 'yes' } }, async (rig) => {
    await startTranslating(rig);
    await rig.say('speak', 'да');
    await waitFor(() => dispositions(rig, 'said').length === 1, 8000, 'said');
    const admission = String(dispositions(rig, 'said')[0]!.admission_id);
    await rig.worker.replayRequest({ lane: 'speak', interval_id: admission, command_generation: 1 });
    await waitFor(() => rig.capture.laneFaults('speak').some((f) => f.reason === 'replay_unavailable'), 3000, 'replay_unavailable');
  }));
});

describe('usage is metered for every request, retries included', () => {
  // catches: a retried translation is not metered
  it('records translation usage for the try and the retry', () => withWorker({ anthropic: { script: (call) => (call.index === 0 ? { kind: 'malformed' } : { kind: 'translated', target_text: 'yes' }) } }, async (rig) => {
    await startTranslating(rig);
    await rig.say('speak', 'да');
    await rig.waitForText('yes');
    const usage = rig.journal.recordsOfKind('usage').map((r) => r.payload as { kind: string; role: string });
    assert.ok(usage.some((u) => u.kind === 'translation' && u.role === 'primary'));
    assert.ok(usage.some((u) => u.kind === 'translation' && u.role === 'retry'));
    assert.ok(usage.some((u) => u.kind === 'synthesis'));
  }));
});
