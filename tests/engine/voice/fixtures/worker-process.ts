// The voice worker as a real process, started the way capture starts it, with a line peer for capture and one for main. Every vendor
// address points at a closed local port and the Keychain at a file that does not exist, so no test reads a real key or reaches a
// service.
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { callPaths } from '../../../../engine/src/voice/interfaces.ts';
import { makeTempDir, removeDir, waitFor } from './wait.ts';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
export const WORKER_MAIN = path.join(REPO, 'engine/src/voice/worker-main.ts');
export const CALL = 'call-1';
export const CAPTURE = 'capture-1';
const MESSAGES = path.join(REPO, 'tests/fixtures/voice/messages/ch1-capture-to-worker.json');
export const CLOSED = { ws: 'ws://127.0.0.1:1', http: 'http://127.0.0.1:1' };

export type WorkerHome = { mc: string; sock: string; dir: string; log: string; remove(): void };

/** A private home with the configuration a test call uses: the API route chosen, every endpoint closed. */
export function workerHome(extraConfig: Record<string, unknown> = {}): WorkerHome {
  const mc = makeTempDir('voiceproc');
  fs.mkdirSync(path.join(mc, 'run'), { recursive: true, mode: 0o700 });
  const config = {
    voice_out: { transport: 'api', urls: { dialogue: CLOSED.ws, dialogue_http: CLOSED.http, anthropic: CLOSED.http } },
    speech: { urls: { elevenlabs: CLOSED.ws, soniox: CLOSED.ws, deepgram: CLOSED.ws } },
    ...extraConfig,
  };
  fs.writeFileSync(path.join(mc, 'config.json'), JSON.stringify(config));
  return {
    mc, sock: callPaths.workerSocket(mc, CALL), dir: path.join(mc, 'run', `voice-${CALL}`),
    log: path.join(mc, 'run', `voice-worker-${CALL}.log`), remove: () => removeDir(mc),
  };
}

export function workerArgs(home: WorkerHome): string[] {
  return ['--experimental-strip-types', '--no-warnings', WORKER_MAIN, '--sock', home.sock, '--call', CALL, '--capture-instance', CAPTURE, '--dir', home.dir];
}
export function workerEnv(home: WorkerHome): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH, HOME: process.env.HOME, MC_HOME: home.mc, COPILOT_TEST: '1', MC_KEYCHAIN: path.join(home.mc, 'no.keychain-db') };
}

export type Spawned = { child: ChildProcess; stderr: () => string; exit: Promise<number | null> };
export function spawnWorker(home: WorkerHome): Spawned {
  const child = spawn(process.execPath, workerArgs(home), { env: workerEnv(home), stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  child.stderr!.on('data', (chunk: Buffer) => { err += chunk.toString('utf8'); });
  const exit = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
  return { child, stderr: () => err, exit };
}

/** The worker started by a parent process that stays, as capture does; the parent prints the worker's pid. */
export async function spawnUnderParent(home: WorkerHome): Promise<{ parent: ChildProcess; workerPid: number }> {
  const script = 'const { spawn } = require("node:child_process"); const s = JSON.parse(process.env.R9_SPAWN);'
    + 'const c = spawn(process.execPath, s.args, { env: s.env, stdio: "ignore" }); console.log(c.pid); setInterval(() => {}, 1000);';
  const parent = spawn(process.execPath, ['-e', script], { env: { ...workerEnv(home), R9_SPAWN: JSON.stringify({ args: workerArgs(home), env: workerEnv(home) }) },
    stdio: ['ignore', 'pipe', 'ignore'] });
  const pid = await new Promise<number>((resolve, reject) => {
    parent.stdout!.once('data', (chunk: Buffer) => resolve(Number(chunk.toString('utf8').trim())));
    parent.once('exit', () => reject(new Error('the parent exited before starting the worker')));
  });
  return { parent, workerPid: pid };
}

export function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** A peer on the worker's socket that sends CH-1/CH-2 envelopes and records every message it receives. */
export class WorkerPeer {
  readonly received: Record<string, unknown>[] = [];
  /** called with each message as it arrives, after it is recorded */
  onMessage: ((message: Record<string, unknown>) => void) | null = null;
  private socket!: net.Socket;
  private seq = 0;
  private beat?: NodeJS.Timeout;
  closed = false;
  static async connect(sock: string, boundMs = 10_000): Promise<WorkerPeer> {
    await waitFor(() => fs.existsSync(sock), boundMs, 'the worker socket');
    const peer = new WorkerPeer();
    // a killed worker leaves its socket file behind until the next one takes the path over: a refused connection,
    // or a file gone in between, is tried again
    const until = Date.now() + boundMs;
    for (;;) {
      const refused = await new Promise<boolean>((resolve, reject) => {
        peer.socket = net.createConnection(sock, () => resolve(false));
        peer.socket.once('error', (error: NodeJS.ErrnoException) => (['ECONNREFUSED', 'ENOENT'].includes(error.code ?? '') && Date.now() < until ? resolve(true) : reject(error)));
      });
      if (!refused) break;
      peer.socket.destroy();
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    let buffer = '';
    peer.socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
        const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
        if (!line) continue;
        const message = JSON.parse(line) as Record<string, unknown>;
        peer.received.push(message);
        peer.onMessage?.(message);
      }
    });
    peer.socket.on('close', () => { peer.closed = true; });
    return peer;
  }
  send(body: Record<string, unknown>): void {
    this.socket.write(`${JSON.stringify({ v: 1, call_id: CALL, capture_instance: CAPTURE, worker_instance: null, seq: ++this.seq, ...body })}\n`);
  }
  ofType(type: string): Record<string, unknown>[] { return this.received.filter((m) => m.type === type); }
  replyTo(requestId: string): Record<string, unknown> | undefined { return this.received.find((m) => m.type === 'reply' && m.request_id === requestId); }
  async waitForReply(requestId: string, boundMs = 10_000): Promise<Record<string, unknown>> {
    await waitFor(() => this.replyTo(requestId) !== undefined, boundMs, `the reply to ${requestId}`);
    return this.replyTo(requestId)!;
  }
  /** Capture's heartbeat, which keeps its authority over the worker alive while a test waits. */
  /** `hostNs`: the time the recorder tells, when the scene has a clock of its own. */
  startHeartbeat(everyMs = 200, hostNs?: () => string): void { this.beat ??= setInterval(() => this.send({ ...heartbeat(), ...(hostNs ? { host_ns: hostNs() } : {}) }), everyMs); }
  close(): void { clearInterval(this.beat); this.socket.destroy(); }
}

type Examples = Record<string, { valid: Record<string, unknown>[] }>;
const examples = (): Examples => (JSON.parse(fs.readFileSync(MESSAGES, 'utf8')) as { messages: Examples }).messages;

/** Capture's hello for the test call: the microphone source acknowledged, no parents, receipts or command intervals. */
export function captureHello(requestId = 'hello-1'): Record<string, unknown> {
  return { ...structuredClone(examples().capture_hello!.valid[0]!), request_id: requestId, inventory: { complete: true, parents: [] }, receipts: [], command_intervals: [] };
}
/** A Speak activation request with no persisted plan. */
export function lanePrepare(requestId = 'prepare-1', target = 'de'): Record<string, unknown> {
  return { type: 'lane_prepare', request_id: requestId, control_id: `control-${requestId}`, lane: 'speak', target, target_generation: 1, voice_plan: null };
}
export function heartbeat(): Record<string, unknown> {
  return structuredClone(examples().heartbeat!.valid[0]!);
}
