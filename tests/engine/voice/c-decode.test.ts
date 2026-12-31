import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { decodeCaptureToWorker, decodeLocalToWorker, decodeMainToWorker, decodeWorkerToCapture, decodeWorkerToMain, isMainMessageType } from '../../../engine/src/voice/decode.ts';

// The worker's own field checks beyond what both sides share: empty identities, inverted ranges, byte counts that disagree with
// their frames, host times written as numbers, raw views. Each example starts from a valid shared fixture and breaks one field.
const DIR = path.resolve(import.meta.dirname, '../../fixtures/voice/messages');
const valid = (file: string, type: string): Record<string, any> =>
  structuredClone((JSON.parse(fs.readFileSync(path.join(DIR, file), 'utf8')) as { messages: Record<string, { valid: Record<string, any>[] }> }).messages[type]!.valid[0]!);
const refused = (decode: (v: unknown) => unknown, message: unknown, field: RegExp): void => {
  assert.throws(() => decode(message), (e: unknown) => (e as { reason?: string }).reason === 'decode_error' && field.test(String((e as Error).message)));
};

describe('the worker refuses a capture message whose fields break the contract', () => {
  // catches: an empty identity string passes as present
  it('refuses an empty control id', () => {
    const m = valid('ch1-capture-to-worker.json', 'lane_commit'); m.control_id = '';
    refused(decodeCaptureToWorker, m, /control_id/);
  });
  // catches: a host time is accepted as a JSON number, which rounds past 2^53
  it('refuses a host time written as a number', () => {
    const m = valid('ch1-capture-to-worker.json', 'heartbeat'); m.host_ns = 5_000_000_000;
    refused(decodeCaptureToWorker, m, /host_ns/);
  });
  // catches: a nested record is not checked
  it('refuses a cut whose sample is negative inside the commit', () => {
    const m = valid('ch1-capture-to-worker.json', 'lane_commit'); m.cut.cut_sample = -1;
    refused(decodeCaptureToWorker, m, /cut\.cut_sample/);
  });
  // catches: a source reference to a raw view reaches the worker
  it('refuses a raw view in the hello', () => {
    const m = valid('ch1-capture-to-worker.json', 'capture_hello'); m.views[0].view_id = 'mic:raw:s16le:48000';
    refused(decodeCaptureToWorker, m, /views\[0\]/);
  });
  // catches: a closed command interval without its end host time is accepted
  it('refuses a command interval closed in samples but not in host time', () => {
    const m = valid('ch1-capture-to-worker.json', 'command_interval'); m.interval.end_host_ns = null;
    refused(decodeCaptureToWorker, m, /end_exclusive/);
  });
  // catches: a progress message carrying a terminal receipt is applied as progress
  it('refuses a progress message that carries a terminal receipt', () => {
    const m = valid('ch1-capture-to-worker.json', 'progress'); m.receipt.kind = 'terminal';
    refused(decodeCaptureToWorker, m, /receipt\.kind/);
  });
  // catches: a parent key that is not the five-part array passes
  it('refuses a malformed parent key', () => {
    const m = valid('ch1-capture-to-worker.json', 'cancel_status_reply'); m.parent_key = '["call-1","speak"]';
    refused(decodeCaptureToWorker, m, /parent_key/);
  });
  // catches: an unknown message type falls through to a default branch
  it('refuses an unknown message type', () => {
    refused(decodeCaptureToWorker, { type: 'lane_teleport' }, /type/);
  });
  // catches: extra fields are refused, so adding an optional field would break older peers
  it('ignores a field it does not know', () => {
    const m = valid('ch1-capture-to-worker.json', 'lane_stop'); m.added_later = { any: 'value' };
    assert.doesNotThrow(() => decodeCaptureToWorker(m));
  });
});

describe('the worker checks what it sends capture', () => {
  // catches: a block whose byte count disagrees with its frames is sent
  it('refuses a PCM block whose byte count is not its frames times the frame size', () => {
    const m = valid('ch1-worker-to-capture.json', 'pcm_block'); m.block.byte_count = 9601;
    refused(decodeWorkerToCapture, m, /byte_count/);
  });
  // catches: an empty or inverted pin is sent
  it('refuses a pin that holds no samples', () => {
    const m = valid('ch1-worker-to-capture.json', 'source_pin'); m.to_sample = m.from_sample;
    refused(decodeWorkerToCapture, m, /to_sample/);
  });
});

describe('main and local speech are held to their messages', () => {
  // catches: main's control-like messages are accepted
  it('knows that main may send only its four messages', () => {
    assert.deepEqual(['main_hello', 'consumer_ack', 'source_context', 'keys_reply', 'lane_prepare'].map(isMainMessageType), [true, true, true, true, false]);
  });
  // catches: the glossary is unbounded
  it('refuses a glossary over its bound', () => {
    const m = valid('ch2-main-to-worker.json', 'source_context'); m.glossary = Array.from({ length: 101 }, (_, i) => ({ term: `term ${i}` }));
    refused(decodeMainToWorker, m, /glossary/);
  });
  // catches: a local final in a range that ends before it starts is applied
  it('refuses a local final whose range ends before it starts', () => {
    const m = valid('ch8-local-to-worker.json', 'asr_final'); m.range = { first: 800, end_exclusive: 100 };
    refused(decodeLocalToWorker, m, /range/);
  });
  // catches: a hello without the optional issues list is refused
  it('accepts a local speech hello without issues', () => {
    const m = valid('ch8-local-to-worker.json', 'hello'); delete m.issues;
    assert.doesNotThrow(() => decodeLocalToWorker(m));
  });
});

describe('main is held to the events the worker sends', () => {
  const event = (i: number): Record<string, any> => {
    const all = (JSON.parse(fs.readFileSync(path.join(DIR, 'ch2-worker-to-main.json'), 'utf8')) as { messages: Record<string, { valid: Record<string, any>[] }> }).messages;
    return structuredClone(all.source_event!.valid[i]!);
  };
  // catches: a final identified by both a segment index and an ordinal is consumed
  it('refuses a final with two identities', () => {
    const m = event(0); m.event.final.id.persisted_final_ordinal = 3;
    refused(decodeWorkerToMain, m, /exactly one/);
  });
  // catches: a final with known timing but no range reaches the transcript
  it('refuses known timing without its range', () => {
    const m = event(0); m.event.final.timing = { state: 'known' };
    refused(decodeWorkerToMain, m, /timing\.range/);
  });
  // catches: a usage record with a negative quantity reaches the spend ledger
  it('refuses a usage record with a negative quantity', () => {
    const m = event(2); m.event.usage.quantity = -48000;
    refused(decodeWorkerToMain, m, /usage\.quantity/);
  });
  // catches: usage measured in seconds of audio (a fraction) is refused, so recognition is never priced
  it('accepts a usage record of fractional audio seconds', () => {
    const m = event(2); m.event.usage.unit = 'audio_seconds'; m.event.usage.quantity = 3.27; m.event.usage.cumulative_watermark = 12.5;
    assert.doesNotThrow(() => decodeWorkerToMain(m));
  });
  // catches: an unknown event kind is consumed as a line
  it('refuses an unknown event kind', () => {
    const m = event(1); m.event.kind = 'rumour';
    refused(decodeWorkerToMain, m, /kind/);
  });
  // catches: the sentence that tells the others about the recording is refused on its way, so the transcript never shows it
  it('accepts the notice said to the others and its fate', () => {
    for (const fields of [{ target: 'en', text: 'This call is recorded.' }, { state: 'unsaid', reason: 'lane_stopped' }])
      assert.doesNotThrow(() => decodeWorkerToMain({ type: 'voice_event', lane: 'speak', event: { type: 'notice', admission_id: 'notice:en:1', ...fields } }));
  });
});
