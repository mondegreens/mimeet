// The shipped engine layout, checked against the real build files without building: engine/bundle.mjs entries,
// install/build-engine.sh output layout, the journal worker URL in journal.ts and the worker path capture launches
// (WorkerProcess.swift). A rename on one side that the other does not follow fails here before a bundle is ever made. The price
// file's path is c-prices-path's.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { engineEntries } from '../../../engine/bundle.mjs';
const read = (p) => fs.readFileSync(new URL(`../../../${p}`, import.meta.url), 'utf8');

test('the worker and its journal ship as bundled entries beside main.mjs, and every side names the same files (break: a .ts or dev path in the bundle)', () => {
  assert.equal(engineEntries['voice-worker'], 'src/voice/worker-main.ts');
  assert.equal(engineEntries['voice-journal-worker'], 'src/voice/journal-worker.ts');
  assert.match(read('engine/src/voice/journal.ts'), /new URL\('\.\/voice-journal-worker\.mjs', moduleUrl\)/, 'the journal thread is found beside the shipped worker module');
  assert.match(read('swift/Sources/copilot-capture/WorkerProcess.swift'), /Resources\/engine\/voice-worker\.mjs/, 'capture launches the bundled worker');
  const build = read('install/build-engine.sh');
  assert.match(build, /node engine\/bundle\.mjs "\$OUT\/engine"/); assert.match(build, /cp config\/prices\.json "\$OUT\/config\/"/);
});

