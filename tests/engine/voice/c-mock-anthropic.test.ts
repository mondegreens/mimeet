import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { AnthropicMock, MAX_OUTPUT_TOKENS, OPUS, SONNET, validateRequest } from './mock-vendors/anthropic.ts';

const mocks: AnthropicMock[] = [];

function mock(options: ConstructorParameters<typeof AnthropicMock>[0] = {}): AnthropicMock {
  const created = new AnthropicMock(options);
  mocks.push(created);
  return created;
}

function request(changes: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: SONNET, max_tokens: 64000, stream: true, system: [{ type: 'text', text: 'Translate.', cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: JSON.stringify({ context: [], source: 'Hello' }) }],
    output_config: { effort: 'high', format: { type: 'json_schema', schema: { type: 'object' } } }, ...changes,
  };
}

afterEach(async () => { while (mocks.length > 0) await mocks.pop()!.close(); });

describe('anthropic mock refuses what the real messages route refuses', () => {
  it('accepts a request without any thinking field', () => {
    assert.equal(validateRequest(request()), null);
    assert.equal(validateRequest(request({ model: OPUS })), null);
  });

  for (const model of [SONNET, OPUS]) {
    for (const type of ['disabled', 'enabled']) {
      it(`refuses thinking ${type} on ${model}`, () => { assert.ok(validateRequest(request({ model, thinking: { type } }))); });
    }
  }

  it('accepts between_tools only on Sonnet at effort high or lower', () => {
    assert.equal(validateRequest(request({ thinking: { type: 'between_tools' } })), null);
    assert.equal(validateRequest(request({ thinking: { type: 'between_tools' }, output_config: { effort: 'low' } })), null);
    assert.ok(validateRequest(request({ model: OPUS, thinking: { type: 'between_tools' } })));
    assert.ok(validateRequest(request({ thinking: { type: 'between_tools' }, output_config: { effort: 'xhigh' } })));
    assert.ok(validateRequest(request({ thinking: { type: 'between_tools' }, output_config: { effort: 'max' } })));
    assert.ok(validateRequest(request({ thinking: { type: 'between_tools', display: 'summarized' } })));
  });

  for (const name of ['temperature', 'top_p', 'top_k']) {
    it(`refuses ${name}`, () => { assert.ok(validateRequest(request({ [name]: 0 }))); });
  }

  it('refuses an assistant prefill', () => {
    assert.ok(validateRequest(request({ messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: '{' }] })));
  });

  it('refuses max_tokens above 128K and accepts the limit itself', () => {
    assert.ok(validateRequest(request({ max_tokens: MAX_OUTPUT_TOKENS + 1 })));
    assert.equal(validateRequest(request({ max_tokens: MAX_OUTPUT_TOKENS })), null);
  });

  it('refuses an unknown model and an unknown effort', () => {
    assert.ok(validateRequest(request({ model: 'claude-haiku-5-5' })));
    assert.ok(validateRequest(request({ output_config: { effort: 'extreme' } })));
  });
});

describe('anthropic mock answers like the service and counts what it was asked', () => {
  it('returns a schema reply with token usage in its four units and records the call', async () => {
    const anthropic = mock({ translations: { Hello: 'Bonjour' } });
    const result = await anthropic.callFn('test-anthropic-key', request(), { totalMs: 1000 });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(JSON.parse(result.text), { status: 'translated', target_text: 'Bonjour' });
    assert.equal(result.stop_reason, 'end_turn');
    for (const unit of ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']) assert.equal(typeof (result.usage as Record<string, number>)[unit], 'number');
    assert.equal(anthropic.translationCalls().length, 1);
    assert.equal(anthropic.calls[0].source, 'Hello');
  });

  it('maps a refusal stop and a max_tokens stop to the error classes the client library reports', async () => {
    const refusal = mock({ script: () => ({ kind: 'refusal' }) });
    const truncated = mock({ script: () => ({ kind: 'max_tokens' }) });
    const first = await refusal.callFn('test-anthropic-key', request(), {});
    const second = await truncated.callFn('test-anthropic-key', request(), {});
    assert.deepEqual([first.ok, second.ok], [false, false]);
    assert.equal((first as { cls: string }).cls, 'refusal');
    assert.equal((second as { cls: string }).cls, 'truncated');
  });

  it('rejects a wrong key and a refused request without scripting a reply', async () => {
    const anthropic = mock();
    const wrongKey = await anthropic.callFn('other', request(), {});
    const prefill = await anthropic.callFn('test-anthropic-key', request({ temperature: 0 }), {});
    assert.equal((wrongKey as { status: number }).status, 401);
    assert.equal((prefill as { status: number }).status, 400);
    assert.equal(anthropic.translationCalls().length, 0);
    assert.equal(anthropic.refusedCalls().length, 2);
  });

  it('gives up on a hanging call at the caller bound', async () => {
    const anthropic = mock({ script: () => ({ kind: 'hang' }) });
    const result = await anthropic.callFn('test-anthropic-key', request(), { totalMs: 30 });
    assert.equal((result as { cls: string }).cls, 'timeout');
  });

  it('holds a matching call until released', async () => {
    const anthropic = mock();
    const release = anthropic.hold();
    let done = false;
    const pending = anthropic.callFn('test-anthropic-key', request(), {}).then((value) => { done = true; return value; });
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    assert.equal(done, false);
    release();
    assert.equal((await pending).ok, true);
  });

  it('serves the same refusals and a stream over http', async () => {
    const anthropic = mock({ translations: { Hello: 'Hola' } });
    await anthropic.listen();
    const post = (body: unknown, key = 'test-anthropic-key') => fetch(`${anthropic.endpoint}/v1/messages`, { method: 'POST', headers: { 'x-api-key': key, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await post(request({ thinking: { type: 'disabled' } }))).status, 400);
    assert.equal((await post(request(), 'wrong')).status, 401);
    const streamed = await (await post(request())).text();
    assert.match(streamed, /message_start/);
    const text = streamed.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)).delta?.text ?? '').join('');
    assert.equal(JSON.parse(text).target_text, 'Hola');
    assert.match(streamed, /"stop_reason":"end_turn"/);
  });
});
