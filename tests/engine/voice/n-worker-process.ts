// The voice worker as a process. Failures a person would meet: a second worker for one call doubling speech or spend, a
// worker that keeps running (and billing) after the call or after capture died, a restarted worker that cannot take its call back,
// a key that leaks into a process listing or a log, a translation that hangs because the engine is not there to hand over keys.
import assert from 'node:assert/strict';
import { execFileSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { afterEach, describe, it } from 'node:test';
import {
  WorkerPeer, alive, captureHello, lanePrepare, spawnUnderParent, spawnWorker, workerHome, type Spawned, type WorkerHome,
} from './fixtures/worker-process.ts';
import { waitFor } from './fixtures/wait.ts';

const homes: WorkerHome[] = [];
const children: ChildProcess[] = [];
const pids: number[] = [];
const peers: WorkerPeer[] = [];

function home(): WorkerHome { const h = workerHome(); homes.push(h); return h; }
function start(h: WorkerHome): Spawned { const s = spawnWorker(h); children.push(s.child); return s; }
async function peer(h: WorkerHome): Promise<WorkerPeer> { const p = await WorkerPeer.connect(h.sock); peers.push(p); return p; }
async function helloFromCapture(h: WorkerHome): Promise<WorkerPeer> {
  const capture = await peer(h);
  capture.send(captureHello());
  const reply = await capture.waitForReply('hello-1');
  assert.equal(reply.ok, true, `capture hello refused: ${JSON.stringify(reply)}`);
  capture.startHeartbeat();
  return capture;
}

afterEach(() => {
  for (const p of peers.splice(0)) p.close();
  for (const c of children.splice(0)) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
  for (const pid of pids.splice(0)) if (alive(pid)) process.kill(pid, 'SIGKILL');
  for (const h of homes.splice(0)) h.remove();
});

describe('one worker per call, and none after it', () => {
  // catches: the owner lock is not taken, so a second worker serves the same call
  it('refuses a second worker for a call whose worker is running and leaves the first one serving', async () => {
    const h = home();
    const first = start(h);
    await peer(h);
    const second = start(h);
    assert.notEqual(await second.exit, 0);
    assert.match(second.stderr(), /voice_worker_predecessor_running/);
    assert.equal(alive(first.child.pid!), true);
    const again = await peer(h);
    await waitFor(() => again.ofType('worker_hello').length === 1, 5000, 'the first worker greeting a new peer');
  });

  // catches: a stale lock of a dead worker blocks the restart, so the call loses translation until it ends
  it('starts again for the same call after its worker was killed and keeps the call journal', async () => {
    const h = home();
    const first = start(h);
    await helloFromCapture(h);
    const journal = `${h.dir}/live/voice-journal.sqlite`;
    assert.equal(fs.existsSync(journal), true);
    first.child.kill('SIGKILL');
    await first.exit;
    assert.equal(fs.existsSync(`${h.sock}.owner`), true, 'the killed worker left no lock, so the test proves nothing');
    start(h);
    await helloFromCapture(h);
    assert.equal(fs.existsSync(journal), true);
  });

  // catches: shutdown answers but the process stays, still holding sockets and vendor sessions
  it('exits with its socket and lock removed when capture says the call is over', async () => {
    const h = home();
    const worker = start(h);
    const capture = await helloFromCapture(h);
    capture.send({ type: 'shutdown', request_id: 'stop-1', reason: 'call_end' });
    assert.equal((await capture.waitForReply('stop-1')).ok, true);
    assert.equal(await worker.exit, 0);
    assert.equal(fs.existsSync(h.sock), false);
    assert.equal(fs.existsSync(`${h.sock}.owner`), false);
  });

  // catches: no exit on parent death
  it('exits when capture, its parent, dies', async () => {
    const h = home();
    const { parent, workerPid } = await spawnUnderParent(h);
    children.push(parent);
    pids.push(workerPid);
    await peer(h);
    parent.kill('SIGKILL');
    await waitFor(() => !alive(workerPid), 8000, 'the worker to exit after its parent died');
  });

  // catches: a worker whose capture connection is gone waits for ever
  it('exits when capture goes away and does not say hello again', async () => {
    const h = home();
    const worker = start(h);
    const capture = await helloFromCapture(h);
    capture.close();
    assert.equal(await Promise.race([worker.exit, new Promise<string>((resolve) => setTimeout(() => resolve('still running'), 15_000))]), 0);
  });

  // catches: the first hello has no deadline, so a worker whose capture died while starting it waits for ever
  it('exits when capture never says hello', async () => {
    const h = home();
    const worker = start(h);
    await peer(h);
    assert.equal(await Promise.race([worker.exit, new Promise<string>((resolve) => setTimeout(() => resolve('still running'), 15_000))]), 0);
    assert.match(fs.readFileSync(h.log, 'utf8'), /capture_never_connected/);
  });

  // catches: any capture message after the authority loss cancels the exit, so the worker answers heartbeats and never speaks again
  it('exits after an authority loss when capture resumes its heartbeat without saying hello', async () => {
    const h = home();
    const worker = start(h);
    const capture = await peer(h);
    capture.send(captureHello());
    assert.equal((await capture.waitForReply('hello-1')).ok, true);
    await new Promise((resolve) => setTimeout(resolve, 2500));
    capture.startHeartbeat();
    assert.equal(await Promise.race([worker.exit, new Promise<string>((resolve) => setTimeout(() => resolve('still running'), 15_000))]), 0);
  });
});

describe('keys reach the worker from the engine, never through its arguments or log', () => {
  const SENTINEL = { anthropic: 'sk-test-sentinel-anthropic-7c1f', elevenlabs: 'el-test-sentinel-9a4b' };

  // catches: keys read from the Keychain although the engine answered, or passed on the command line
  it('takes the keys the engine sends and shows them nowhere', async () => {
    const h = home();
    const worker = start(h);
    const capture = await helloFromCapture(h);
    const main = await peer(h);
    main.onMessage = (m) => { if (m.type === 'keys_request') main.send({ type: 'keys_reply', request_id: m.request_id, keys: SENTINEL }); };
    main.send({ type: 'main_hello', request_id: 'main-1', consumer: 'main', after_cursor: 0 });
    // the engine is connected before the activation; one arriving first finds no engine and reads the (empty) test Keychain
    await main.waitForReply('main-1');
    capture.send(lanePrepare('prepare-1'));
    await waitFor(() => capture.ofType('lane_ready').length + capture.ofType('lane_prepare_failed').length >= 1, 5000, 'the prepared lane');
    assert.equal(capture.ofType('lane_prepare_failed').length, 0, JSON.stringify(capture.ofType('lane_prepare_failed')));
    // the key the source path read before the engine connected was asked for again
    const asked = new Set(main.ofType('keys_request').flatMap((r) => r.vendors as string[]));
    assert.ok(asked.has('anthropic') && asked.has('elevenlabs'), `asked for ${[...asked].join(', ')}`);
    const listing = execFileSync('/bin/ps', ['-o', 'command=', '-p', String(worker.child.pid)], { encoding: 'utf8' });
    for (const key of Object.values(SENTINEL)) {
      assert.equal(listing.includes(key), false, 'a key is in the process arguments');
      assert.equal(fs.existsSync(h.log) && fs.readFileSync(h.log, 'utf8').includes(key), false, 'a key is in the worker log');
    }
  });

  // catches: with no engine the lane waits for keys without bound, or prepares with an empty key
  it('falls back to its own Keychain read when the engine is absent and reports the missing key in time', async () => {
    const h = home();
    start(h);
    const capture = await helloFromCapture(h);
    const started = Date.now();
    capture.send(lanePrepare('prepare-2'));
    await waitFor(() => capture.ofType('lane_prepare_failed').length >= 1, 8000, 'the refused preparation');
    assert.ok(Date.now() - started < 6500, `the key read took ${Date.now() - started} ms`);
    assert.equal(capture.ofType('lane_prepare_failed')[0]!.reason, 'key_missing');
    assert.equal(capture.ofType('lane_ready').length, 0);
  });
});
