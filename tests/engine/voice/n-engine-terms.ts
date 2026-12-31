// What a prepared meeting tells the voice worker, from the files the New Meeting form writes to the message the worker gets. Failure a
// person meets: the words of the meeting's title count as names, so the translation of every sentence with one of them comes late.
// The real engine runs from source in its own home; capture and the worker are local sockets, no key is present and every service
// address is a closed port.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { LineServer, type Peer } from '../../../engine/src/ipc/server.ts';
import type { Msg } from '../../../engine/src/ipc/client.ts';
import { callPaths } from '../../../engine/src/voice/interfaces.ts';
import { MemoryJournal } from './fixtures/journal-memory.ts';
import { startOutboxServer } from './fixtures/outbox-server.ts';
import { makeTempDir, removeDir, waitFor } from './fixtures/wait.ts';
import { CALL, CAPTURE, CLOSED } from './fixtures/worker-process.ts';

const ENGINE = path.resolve(import.meta.dirname, '../../../engine/src/main.ts');

describe('a prepared meeting', () => {
  // catches: every line of the names list goes to the translator as a name
  it('gives the translator its people and organisations, and the recognizers the words of its title too', async () => {
    const mc = makeTempDir('voiceterms'), meetings = path.join(mc, 'meetings'), pending = path.join(meetings, 'pending/offer');
    fs.mkdirSync(path.join(mc, 'run'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(pending, { recursive: true });
    fs.writeFileSync(path.join(pending, 'brief.md'), `---\nslug: offer\ntitle: Offer Review  Berlin\ngoal: agree the price\nexpected_start: ${new Date().toISOString()}\nwindow_min: 30\nduration_min: 60\ncall_app: any\n`
      + 'counterparts: [{name: Jonas Keller, org: Nordwind, role: Buyer}]\n---\n# Offer Review, Berlin\n');
    fs.writeFileSync(path.join(pending, 'glossary.txt'), 'Jonas Keller\nNordwind\nOffer\nReview,\nBerlin\n');
    fs.writeFileSync(path.join(mc, 'config.json'), JSON.stringify({ assist: { live: false }, capture: { autostart: false }, paths: { meetings }, models: { transport: 'api' },
      speech: { urls: { elevenlabs: CLOSED.ws, soniox: CLOSED.ws, deepgram: CLOSED.ws } } }));
    const capture = new LineServer(path.join(mc, 'run/capture.sock'));
    capture.on('msg', (peer: Peer, m: Msg) => {
      if (m.type === 'cmd') peer.send('ack', { id: m.id, ok: true, ...(m.name === 'status' ? { enabled: true, call: { call_id: CALL, app_bundle_id: 'us.zoom.xos' }, capture_instance: CAPTURE } : {}) });
    });
    const worker = await startOutboxServer(mc, new MemoryJournal(), 10, callPaths.workerSocket(mc, CALL));
    await capture.start();
    const engine = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', ENGINE], { stdio: 'ignore',
      env: { ...process.env, HOME: mc, MC_HOME: mc, MC_LOGS: path.join(mc, 'logs'), COPILOT_TEST: '1', MC_KEYCHAIN: path.join(mc, 'none.keychain-db'), MC_ANTHROPIC_URL: CLOSED.http, MC_MODEL_TRANSPORT: 'api', MC_TRACE_FILE: '' } });
    try {
      const told = () => worker.server.connections.flatMap((c) => c.ofType('source_context'))[0] as { glossary: { term: string }[]; context: { participants: string[]; meeting_terms: string[]; goal: string } } | undefined;
      await waitFor(() => !!told(), 30000, 'what the engine tells the worker about the meeting');
      assert.deepEqual(told()!.glossary.map((g) => g.term), ['Jonas Keller', 'Nordwind']);
      assert.deepEqual(told()!.context, { participants: ['Jonas Keller'], meeting_terms: ['Offer', 'Review,', 'Berlin'], goal: 'agree the price' });
    } finally {
      engine.kill('SIGKILL');
      await waitFor(() => engine.exitCode !== null || engine.signalCode !== null, 5000, 'the engine to be gone');
      await worker.close();
      await capture.stop();
      removeDir(mc);
    }
  });
});
