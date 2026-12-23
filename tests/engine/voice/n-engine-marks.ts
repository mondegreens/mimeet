// The marks on transcript lines when the engine is killed in the middle of a call: launchd starts it again, it rejoins the call from
// its folder, and the window asks it for everything. A line whose translation nobody heard must still say so, although the voice
// worker sends that event only once. The real engine runs from source in its own home; capture and the worker are local sockets, no
// key is present and every service address is a closed port.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { LineServer, type Peer } from '../../../engine/src/ipc/server.ts';
import type { Msg } from '../../../engine/src/ipc/client.ts';
import { iface } from './fixtures/engine-shapes.ts';
import { MemoryJournal } from './fixtures/journal-memory.ts';
import { startOutboxServer } from './fixtures/outbox-server.ts';
import { makeTempDir, removeDir, waitFor } from './fixtures/wait.ts';
import { CALL, CAPTURE, CLOSED } from './fixtures/worker-process.ts';
import { callPaths } from '../../../engine/src/voice/interfaces.ts';

const ENGINE = path.resolve(import.meta.dirname, '../../../engine/src/main.ts');
const FINAL = iface.finalKey({ call_id: CALL, source_kind: 'remote', source_generation: 1, provider_session: 'session-1', provider_segment_index: 0 });

describe('an engine killed in the middle of a call', () => {
  it('still tells the window which lines were not heard', async () => {
    const mc = makeTempDir('voicemarks');
    fs.mkdirSync(path.join(mc, 'run'), { recursive: true, mode: 0o700 });
    const meetings = path.join(mc, 'meetings');
    fs.mkdirSync(path.join(meetings, 'pending'), { recursive: true });
    fs.writeFileSync(path.join(mc, 'config.json'), JSON.stringify({ assist: { live: false }, capture: { autostart: false }, paths: { meetings }, models: { transport: 'api' },
      speech: { urls: { elevenlabs: CLOSED.ws, soniox: CLOSED.ws, deepgram: CLOSED.ws } } }));
    const env = { ...process.env, HOME: mc, MC_HOME: mc, MC_LOGS: path.join(mc, 'logs'), COPILOT_TEST: '1', MC_KEYCHAIN: path.join(mc, 'none.keychain-db'),
      MC_ANTHROPIC_URL: CLOSED.http, MC_MODEL_TRANSPORT: 'api', MC_TRACE_FILE: '' };
    const children: ChildProcess[] = [];
    const run = (args: string[], stdout: 'ignore' | 'pipe'): ChildProcess => {
      const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', ENGINE, ...args], { env, stdio: ['pipe', stdout, 'ignore'] });
      children.push(child);
      return child;
    };
    const capture = new LineServer(path.join(mc, 'run/capture.sock'));
    capture.on('msg', (peer: Peer, m: Msg) => {
      if (m.type === 'cmd') peer.send('ack', { id: m.id, ok: true, ...(m.name === 'status' ? { enabled: true, call: { call_id: CALL, app_bundle_id: 'us.zoom.xos' }, capture_instance: CAPTURE } : {}) });
    });
    const journal = new MemoryJournal();
    const worker = await startOutboxServer(mc, journal, 10, callPaths.workerSocket(mc, CALL));
    /** Every mark the window is given: in the snapshot it starts from, then one by one. */
    const windowMarks = (): Record<string, unknown>[] => {
      const seen: Record<string, unknown>[] = [];
      let rest = '';
      run(['attach', '--follow', '--since', '0', '--epoch', 'none', '--client', 'window'], 'pipe').stdout!.on('data', (chunk: Buffer) => {
        rest += chunk.toString('utf8');
        for (let end = rest.indexOf('\n'); end >= 0; end = rest.indexOf('\n')) {
          const m = JSON.parse(rest.slice(0, end)) as Record<string, unknown>;
          rest = rest.slice(end + 1);
          if (m.type === 'voice_mark') seen.push(m);
          if (m.type === 'snapshot') seen.push(...(m.voice_marks as Record<string, unknown>[] | undefined ?? []));
        }
      });
      return seen;
    };
    const marked = (seen: Record<string, unknown>[]) => seen.some((m) => m.mark === 'not_heard' && m.admission_id === 'admission-1' && (m.seg_ids as string[]).includes(`final:${FINAL}`));
    try {
      await capture.start();
      journal.seedEvent('listen', { key: 'disposition:admission-1:1', lane: 'listen', kind: 'disposition',
        payload: { state: 'faulted', lane: 'listen', admission_id: 'admission-1', final_ids: [FINAL], reason: 'translation_timeout' } });
      const engine = run([], 'ignore');
      await waitFor(() => journal.consumerCursorNow('main') === 1, 30000, 'the engine to take the event');
      const before = windowMarks();
      await waitFor(() => marked(before), 10000, 'the mark before the restart');
      engine.kill('SIGKILL');
      await waitFor(() => engine.signalCode !== null, 5000, 'the engine to be gone');
      fs.rmSync(path.join(mc, 'run/engine.sock'), { force: true });
      const connected = worker.server.connections.length;
      run([], 'ignore');
      await waitFor(() => worker.server.connections.length > connected, 30000, 'the new engine to rejoin the call');
      const after = windowMarks();
      await waitFor(() => marked(after), 10000, 'the mark after the restart');
      assert.equal(journal.consumerCursorNow('main'), 1, 'the event was not sent a second time');
    } finally {
      for (const child of children) child.kill('SIGKILL');
      await waitFor(() => children.every((c) => c.exitCode !== null || c.signalCode !== null), 5000, 'the processes to be gone');
      await worker.close();
      await capture.stop();
      removeDir(mc);
    }
  });
});
