import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { contextRecord, openContext, probe, runHttp, startDialogue, startHttpDialogue, VOICE, waitForContexts, type DialogueFixture, type HttpFixture } from './fixtures/dialogue-rig.ts';
import { matchesPattern } from './fixtures/audio.ts';
import { refusalOfAsync } from './fixtures/bind.ts';
import { waitFor } from './fixtures/wait.ts';

const fixtures: DialogueFixture[] = [];
const httpFixtures: HttpFixture[] = [];

async function dialogue(options: Parameters<typeof startDialogue>[0] = {}): Promise<DialogueFixture> {
  const created = await startDialogue(options);
  fixtures.push(created);
  return created;
}

async function http(options: Parameters<typeof startHttpDialogue>[0] = {}): Promise<HttpFixture> {
  const created = await startHttpDialogue(options);
  httpFixtures.push(created);
  return created;
}

const framesFor = (text: string): number => [...text].length * 480;
const keysOf = (message: Record<string, unknown>): string[] => Object.keys(message).sort();

afterEach(async () => {
  while (fixtures.length > 0) await fixtures.pop()!.close();
  while (httpFixtures.length > 0) await httpFixtures.pop()!.close();
});

describe('a context speaks with exactly the documented message sequence', () => {
  it('sends open, append, flush and close with only listed fields and the same context id', async () => {
    const f = await dialogue();
    const context = await openContext(f, 'p1', 'Hello there.');
    const seen = probe(context);
    await context.append('More words.');
    await context.flush();
    await context.end();
    await seen.done();
    const record = contextRecord(f);
    const messages = record.messages.filter((message) => message.keep_alive !== true);
    // no voice settings: no values are specified, so the voice keeps the provider's defaults
    assert.deepEqual(keysOf(messages[0]), ['context_id', 'inputs', 'voices']);
    assert.deepEqual(messages[0].voices, [VOICE]);
    assert.deepEqual(messages[0].inputs, [{ text: 'Hello there.', voice_id: VOICE }]);
    // the first text ends a clause, so its flush may come before the next text
    assert.deepEqual(messages.slice(1).find((message) => 'inputs' in message), { context_id: record.id, inputs: [{ text: 'More words.', voice_id: VOICE }] });
    assert.ok(messages.some((message) => keysOf(message).join() === 'context_id,flush' && message.flush === true));
    assert.deepEqual(messages[messages.length - 1], { context_id: record.id, close_context: true });
    assert.ok(messages.every((message) => message.context_id === record.id));
    assert.equal(record.newTurns, 0);
    assert.deepEqual(f.server.mock.refusals, []);
  });

  it('connects once with the model, resolved output format, language and key header', async () => {
    const f = await dialogue();
    const context = await openContext(f, 'p1', 'Hello.');
    await context.end();
    await probe(context).done();
    const connection = f.server.mock.connections[0];
    assert.equal(f.server.mock.connections.length, 1);
    assert.equal(connection.query.get('model_id'), 'eleven_v4_turbo');
    assert.equal(connection.query.get('output_format'), 'pcm_48000');
    assert.equal(connection.query.get('language_code'), 'en');
    assert.equal(connection.headers['xi-api-key'], 'test-elevenlabs-key');
  });

  it('has the service write numbers out as words, or the voice says other numbers than the text', async () => {
    const f = await dialogue();
    const context = await openContext(f, 'p1', 'That is 352, plus 17 for the tickets.');
    await context.end();
    await probe(context).done();
    assert.equal(f.server.mock.connections[0].query.get('apply_text_normalization'), 'on');
    assert.deepEqual(f.server.mock.refusals, []);
  });

  it('opens no context before it has text and never sends an empty first message', async () => {
    const f = await dialogue();
    assert.equal(f.server.mock.connections.length, 0);
    const context = await openContext(f, 'p1', 'Hello.');
    await context.end();
    await probe(context).done();
    assert.equal(f.server.mock.allContexts().filter((record) => record.openedEmpty).length, 0);
  });

  it('delivers the exact audio, then completes only at the final marker even when the end-of-turn marker comes early', async () => {
    // no clause end and a long flush deadline: the whole text is synthesized at close, where the marker can come before the tail
    const f = await dialogue({ mock: { turnFinalBeforeTail: true }, tunables: { 'voice.flush_deadline_ms': 5000 } });
    const text = 'The tail arrives after the turn marker';
    const context = await openContext(f, 'p1', text);
    const seen = probe(context);
    await context.end();
    const done = await seen.done();
    assert.ok(!done.failed);
    assert.equal(seen.frames(), framesFor(text));
    assert.ok(matchesPattern(seen.pcm(), 0, 2));
    assert.equal(done.frames, framesFor(text));
    const last = seen.tape.entries[seen.tape.entries.length - 1];
    assert.equal(last.name, 'done', 'no audio event follows completion');
    assert.ok(contextRecord(f).turnFinalAtAudioMessage !== null, 'the early marker was really sent');
  });

  it('finishes after the tail even when the character counter ended before the audio did', async () => {
    const f = await dialogue({ mock: { alignment: 'counter_first' } });
    const text = 'Alignment ends first.';
    const context = await openContext(f, 'p1', text);
    const seen = probe(context);
    await context.end();
    const done = await seen.done();
    assert.ok(!done.failed);
    assert.equal(seen.frames(), framesFor(text));
  });

  for (const alignment of ['none', 'disagree'] as const) {
    it(`plays the same audio when alignment is ${alignment}`, async () => {
      const f = await dialogue({ mock: { alignment } });
      const text = 'Alignment never gates playback.';
      const context = await openContext(f, 'p1', text);
      const seen = probe(context);
      await context.end();
      const done = await seen.done();
      assert.ok(!done.failed);
      assert.ok(matchesPattern(seen.pcm(), 0, 2));
      assert.equal(seen.frames(), framesFor(text));
      assert.deepEqual(f.faults, []);
    });
  }

  it('fails a context that received no audio for non-empty text', async () => {
    const f = await dialogue({ mock: { framesPerChar: 0 } });
    const context = await openContext(f, 'p1', 'Text with no audio.');
    const seen = probe(context);
    await context.end();
    const done = await seen.done();
    assert.equal(done.failed, 'synthesis_protocol_error');
  });

  it('sends no pcm event after cancel and closes the context at the service', async () => {
    const f = await dialogue({ mock: { turnFinalBeforeTail: false } });
    const context = await openContext(f, 'p1', 'x'.repeat(200));
    const seen = probe(context);
    await context.end();
    await seen.tape.waitForCount('pcm', 1, 4000);
    await context.cancel();
    const countAtCancel = seen.tape.count('pcm');
    const record = contextRecord(f);
    await waitFor(() => record.finalSent || f.server.mock.connections[0].closedBy !== null, 6000, 'the service to finish or lose the context');
    assert.equal(seen.tape.count('pcm'), countAtCancel, 'no audio is delivered after cancel');
    const done = await seen.done();
    assert.equal(done.cancelled, true);
  });
});

describe('contexts keep alive without ever being closed by a flush', () => {
  it('flushes a clause end without closing the context', async () => {
    const f = await dialogue({ tunables: { 'voice.flush_deadline_ms': 5000 } });
    const context = await openContext(f, 'p1', 'A full clause.');
    await waitFor(() => (contextRecord(f)?.flushes ?? 0) >= 1, 2000, 'a flush at the clause end');
    assert.equal(contextRecord(f).closeRequested, false);
    await context.end();
    await probe(context).done();
  });

  it('flushes text without a clause end only after the flush deadline', async () => {
    const f = await dialogue({ tunables: { 'voice.flush_deadline_ms': 300 } });
    const started = Date.now();
    await openContext(f, 'p1', 'and then we');
    await waitFor(() => f.server.mock.allContexts().length > 0 && contextRecord(f).flushes >= 1, 3000, 'a flush after the deadline');
    assert.ok(Date.now() - started >= 250, `flushed after ${Date.now() - started} ms`);
    assert.equal(contextRecord(f).closeRequested, false);
  });

  it('sends keep-alive on an open context so the service never idles it out', async () => {
    const f = await dialogue({ mock: { contextIdleMs: 400 }, tunables: { 'voice.context_keepalive_ms': 120, 'voice.flush_deadline_ms': 60 } });
    await openContext(f, 'p1', 'Waiting for more.');
    await waitFor(() => f.server.mock.allContexts().length > 0 && contextRecord(f).keepAlives >= 6, 4000, 'six keep-alives');
    assert.equal(contextRecord(f).idleClosed, false);
    assert.equal(contextRecord(f).finalSent, false);
  });

  // catches: the stall watch stays armed after a flush's audio ended, so an open context waiting for the next range fails
  it('keeps an open context whose audio has ended, and still reports a close that never gets its audio', async () => {
    const f = await dialogue({ tunables: { 'voice.context_keepalive_ms': 100, 'voice.flush_deadline_ms': 60 } });
    const context = await openContext(f, 'p1', 'A full clause.');
    const watch = probe(context);
    await waitFor(() => watch.frames() > 0, 3000, 'the audio of the flushed clause');
    await new Promise<void>((resolve) => setTimeout(resolve, 400));
    assert.equal(watch.tape.named('done').length, 0, 'the open context was failed while it waited for more input');
    f.server.mock.holdAudio();
    context.append('One more.');
    context.end();
    assert.equal((await watch.done()).failed, 'synthesis_timeout');
  });

  it('stops keep-alive once the input is closed', async () => {
    const f = await dialogue({ mock: { contextIdleMs: 400 }, tunables: { 'voice.context_keepalive_ms': 100, 'voice.flush_deadline_ms': 60 } });
    const context = await openContext(f, 'p1', 'Done soon.');
    await waitFor(() => (contextRecord(f)?.keepAlives ?? 0) >= 1, 3000, 'a first keep-alive');
    await context.end();
    await probe(context).done();
    const count = contextRecord(f).keepAlives;
    await new Promise<void>((resolve) => setTimeout(resolve, 350));
    assert.equal(contextRecord(f).keepAlives, count);
  });
});

describe('contexts are limited per connection', () => {
  it('never lets more than five contexts open on one connection', async () => {
    const f = await dialogue({ tunables: { 'voice.contexts_per_connection': 5 } });
    for (let i = 1; i <= 5; i++) await openContext(f, `p${i}`, `Text ${i}.`);
    await waitForContexts(f, 5);
    const sixth = await Promise.race([
      refusalOfAsync(async () => { await openContext(f, 'p6', 'Text 6.'); return true; }),
      new Promise<string>((resolve) => setTimeout(() => resolve('waiting'), 400)),
    ]);
    assert.ok(f.socket.contextCount <= 5, `context count ${f.socket.contextCount}`);
    assert.equal(f.server.mock.peakOpenContexts() <= 5, true);
    assert.deepEqual(f.server.mock.refusals, [], `the client never made the service refuse (sixth: ${String(sixth)})`);
  });
});

describe('a service error fails every context on the connection with a precise reason', () => {
  it('reports the refusal for each open context and for the socket', async () => {
    const f = await dialogue();
    f.server.mock.failNext({ code: 'quota_exceeded', afterAudioMessages: 0 });
    const first = await openContext(f, 'p1', 'First context.');
    const second = await openContext(f, 'p2', 'Second context.');
    const seenFirst = probe(first);
    const seenSecond = probe(second);
    await first.flush();
    const doneFirst = await seenFirst.done();
    const doneSecond = await seenSecond.done();
    for (const done of [doneFirst, doneSecond]) assert.match(String(done.failed), /^synthesis_refused:|^synthesis_protocol_error$/);
    await waitFor(() => f.faults.length >= 1, 4000, 'a socket fault');
    assert.match(f.faults[0], /synthesis_refused|synthesis_protocol_error/);
  });

  // catches: the reason carries the socket's close number, so the person is sent to check a key that is right
  it('names a voice the service no longer has, on both routes', async () => {
    const f = await dialogue({ mock: { acceptVoices: ['another-voice'] } });
    const context = await openContext(f, 'p1', 'Hello.');
    assert.equal((await probe(context).done()).failed, 'synthesis_refused:voice_not_found');
    const h = await http({ mock: { acceptVoices: ['another-voice'] } });
    assert.equal((await (await runHttp(h, 'Hello.')).done()).failed, 'synthesis_refused:voice_not_found');
  });

  it('keeps the audio delivered before the failure', async () => {
    const f = await dialogue({ mock: { turnFinalBeforeTail: false } });
    f.server.mock.failNext({ code: 'service_error', afterAudioMessages: 3 });
    const context = await openContext(f, 'p1', 'x'.repeat(100));
    const seen = probe(context);
    await context.end();
    const done = await seen.done();
    assert.ok(done.failed);
    assert.ok(seen.frames() > 0 && seen.frames() < framesFor('x'.repeat(100)));
    assert.ok(matchesPattern(seen.pcm(), 0, 2));
  });

  it('gives a precise reason when the service does not accept the baseline model, with no silent model swap', async () => {
    const f = await dialogue({ mock: { acceptModels: ['eleven_v3'] } });
    let failure: string | null = null;
    try {
      const context = await openContext(f, 'p1', 'Hello.');
      const seen = probe(context);
      await context.end();
      const done = await seen.done(4000).catch(() => null);
      failure = done === null ? null : String(done.failed);
    } catch (error) {
      failure = String((error as { reason?: string }).reason ?? error);
    }
    await waitFor(() => failure !== null || f.faults.length > 0, 4000, 'a visible failure');
    assert.match(String(failure ?? f.faults[0]), /synthesis/);
    assert.equal(f.server.mock.connections.length, 0, 'the service never accepted any model');
    assert.ok(f.server.mock.refusals.length >= 1);
  });
});

describe('pronunciation dictionaries use only configured ids', () => {
  const locator = { pronunciation_dictionary_id: 'dict-1', version_id: 'version-1' };

  it('sends a configured locator once, in the first message of a context', async () => {
    const f = await dialogue({ socket: { locators: [locator] } });
    const context = await openContext(f, 'p1', 'Hello.');
    await context.append('More.');
    await context.end();
    await probe(context).done();
    const messages = contextRecord(f).messages;
    assert.deepEqual(messages[0].pronunciation_dictionary_locators, [locator]);
    assert.equal(messages.slice(1).filter((message) => 'pronunciation_dictionary_locators' in message).length, 0);
    assert.deepEqual(f.server.mock.refusals, []);
  });

  // catches: a locator without its version is sent and refused by the service
  it('refuses a locator without a version before the socket exists', async () => {
    await assert.rejects(dialogue({ socket: { locators: [{ pronunciation_dictionary_id: 'dict-1' }] } }), /route_unavailable/);
  });

  // catches: phoneme dictionaries are sent to a model that does not support them
  it('refuses dictionaries for a model without phoneme support before the socket exists', async () => {
    await assert.rejects(dialogue({ socket: { model: 'eleven_v3_conversational', locators: [locator] } }), /route_unavailable/);
  });
});

describe('the http route seals the whole input and uses only http fields', () => {
  it('sends one request with model and inputs only and streams the exact audio', async () => {
    const f = await http();
    const text = 'A complete sealed input.';
    const run = await runHttp(f, text);
    const done = await run.done();
    assert.ok(!done.failed);
    const request = f.mock.accepted()[0];
    assert.deepEqual(Object.keys(request.body!).sort(), ['inputs', 'model_id']);
    assert.deepEqual((request.body as { inputs: unknown }).inputs, [{ text, voice_id: VOICE }]);
    assert.equal(request.query.get('output_format'), 'pcm_48000');
    assert.equal(request.headers['xi-api-key'], 'test-elevenlabs-key');
    assert.equal(run.frames(), framesFor(text));
    assert.ok(matchesPattern(run.pcm(), 0, 2));
    assert.equal(f.mock.refused().length, 0);
  });

  it('splits a sealed input above two thousand characters at sentence ends and plays the parts in order', async () => {
    const f = await http();
    const sentence = 'This is one sentence of moderate length. ';
    const text = sentence.repeat(70);
    assert.ok(text.length > 2000);
    const run = await runHttp(f, text);
    const done = await run.done(15000);
    assert.ok(!done.failed);
    const accepted = f.mock.accepted();
    assert.ok(accepted.length >= 2);
    assert.ok(accepted.every((request) => request.text.length <= 2000));
    assert.ok(accepted.every((request) => /\.\s*$/.test(request.text)));
    assert.equal(accepted.map((request) => request.text).join(''), text);
    assert.equal(run.frames(), framesFor(text));
    assert.equal(run.pcm().length, framesFor(text) * 2);
  });

  it('sends a configured locator in the http body and no websocket fields', async () => {
    const locator = { pronunciation_dictionary_id: 'dict-1', version_id: 'version-1' };
    const f = await http({ dialogue: { locators: [locator] } });
    const run = await runHttp(f, 'Hello.');
    await run.done();
    const body = f.mock.accepted()[0].body!;
    assert.deepEqual(body.pronunciation_dictionary_locators, [locator]);
    for (const wsField of ['voices', 'voice_settings', 'context_id', 'flush', 'close_context', 'keep_alive']) assert.ok(!(wsField in body), `${wsField} is a websocket field`);
  });
});

