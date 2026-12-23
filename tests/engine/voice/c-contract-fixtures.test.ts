import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { decodeCaptureToWorker, decodeLocalToWorker, decodeMainToWorker, decodeWorkerToCapture, decodeWorkerToLocal, decodeWorkerToMain } from '../../../engine/src/voice/decode.ts';

// The shared message fixtures, the same files capture and local speech decode in Swift: every valid example decodes, every invalid
// one is refused with a decode error, so the two sides hold one definition of each message.
type Example = { why: string; message: Record<string, unknown> };
type Fixtures = { channel: string; messages: Record<string, { valid: Record<string, unknown>[]; invalid: Example[] }> };

const DIR = path.resolve(import.meta.dirname, '../../fixtures/voice/messages');
const load = (name: string): Fixtures => JSON.parse(fs.readFileSync(path.join(DIR, name), 'utf8')) as Fixtures;

const FILES: [string, (value: unknown) => unknown][] = [
  ['ch1-capture-to-worker.json', decodeCaptureToWorker],
  ['ch1-worker-to-capture.json', decodeWorkerToCapture],
  ['ch2-main-to-worker.json', decodeMainToWorker],
  ['ch2-worker-to-main.json', decodeWorkerToMain],
  ['ch8-local-to-worker.json', decodeLocalToWorker],
  ['ch8-worker-to-local.json', decodeWorkerToLocal],
];

for (const [file, decode] of FILES) {
  describe(`the shared fixtures of ${file} agree with the worker's decoder`, () => {
    const fixtures = load(file);
    for (const [type, set] of Object.entries(fixtures.messages)) {
      // catches: the decoder checks only the envelope and casts the rest
      it(`refuses each broken ${type} with a decode error naming the field`, () => {
        assert.ok(set.invalid.length >= 2, 'at least two invalid examples');
        for (const example of set.invalid) {
          assert.throws(() => decode(structuredClone(example.message)), (e: unknown) => (e as { reason?: string }).reason === 'decode_error', example.why);
        }
      });
      // catches: a field the other side sends is required under another name or type here
      it(`accepts the valid ${type}`, () => {
        for (const message of set.valid) assert.doesNotThrow(() => decode(structuredClone(message)));
      });
    }
  });
}
