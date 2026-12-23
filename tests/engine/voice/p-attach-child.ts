// The window's attach child as a real process between a stand-in capture and a stand-in engine on local sockets. Failures a person
// would meet: a voice command said on the talk key while the engine was restarting never runs, and a control the window shows as
// expired while capture still applies it (or the reverse) because the two read different bounds.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, it } from 'node:test';
import { makeTempDir, removeDir, waitFor } from './fixtures/wait.ts';

const MAIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../engine/src/main.ts');
const CALL = 'call-1', CAPTURE = 'capture-1';
const cleanup: (() => void)[] = [];
after(() => { for (const step of cleanup.reverse()) step(); });

type Peer = { lines: Record<string, unknown>[]; server: net.Server; sockets: net.Socket[] };
/** A line server on `file` that records what arrives and answers through `reply`. */
function lineServer(file: string, reply: (m: Record<string, unknown>, socket: net.Socket) => void): Promise<Peer> {
  const peer: Peer = { lines: [], server: net.createServer(), sockets: [] };
  peer.server.on('connection', (socket) => {
    peer.sockets.push(socket);
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
        const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
        if (!line) continue;
        const m = JSON.parse(line) as Record<string, unknown>;
        peer.lines.push(m);
        reply(m, socket);
      }
    });
    socket.on('error', () => undefined);
  });
  cleanup.push(() => { for (const s of peer.sockets) s.destroy(); peer.server.close(); });
  return new Promise((resolve) => peer.server.listen(file, () => resolve(peer)));
}
const send = (socket: net.Socket, body: Record<string, unknown>) => socket.write(`${JSON.stringify(body)}\n`);

/** Capture as attach sees it: an envelope naming the call, then an ack for each control with the talk key's interval. */
function stubCapture(mc: string, answer = true): Promise<Peer> {
  return lineServer(path.join(mc, 'run', 'capture.sock'), (m, socket) => {
    if (m.type === 'hello') send(socket, { v: 1, type: 'voice_control', call_id: CALL, capture_instance: CAPTURE, revision: 1 });
    if (m.type === 'cmd' && answer) {
      const on = (m.args as { on?: boolean }).on === true;
      const value = { command_generation: 1, call_id: CALL, source_kind: 'mic', capture_epoch: 65537, first: 48000, end_exclusive: on ? null : 96000,
        start_host_ns: '1000000000', end_host_ns: on ? null : '2000000000' };
      send(socket, { v: 1, type: 'ack', id: m.id, ok: true, state_revision: 2, value });
    }
  });
}

function startAttach(mc: string): { child: ChildProcess; out: Record<string, unknown>[] } {
  const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', MAIN, 'attach', '--follow', '--client', 'window'],
    { env: { PATH: process.env.PATH, HOME: process.env.HOME, MC_HOME: mc, COPILOT_TEST: '1' }, stdio: ['pipe', 'pipe', 'ignore'] });
  cleanup.push(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  const out: Record<string, unknown>[] = [];
  let buffer = '';
  child.stdout!.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
      const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
      if (line) out.push(JSON.parse(line) as Record<string, unknown>);
    }
  });
  return { child, out };
}
function home(config: Record<string, unknown> = {}): string {
  const mc = makeTempDir('voiceatt');
  fs.mkdirSync(path.join(mc, 'run'), { recursive: true });
  fs.writeFileSync(path.join(mc, 'config.json'), JSON.stringify(config));
  cleanup.push(() => removeDir(mc));
  return mc;
}

describe('a talk key used while the engine is away', () => {
  // catches: the acknowledgment is written to an engine socket that is not there and lost, so the command never runs
  it('hands the acknowledged press and release to the engine once it is back', async () => {
    const mc = home();
    await stubCapture(mc);
    const attach = startAttach(mc);
    await waitFor(() => attach.out.some((m) => m.type === 'voice_control'), 10_000, 'the capture envelope through attach');
    attach.child.stdin!.write(`${JSON.stringify({ cmd: 'ptt', state: 'down' })}\n`);
    attach.child.stdin!.write(`${JSON.stringify({ cmd: 'ptt', state: 'up' })}\n`);
    await waitFor(() => attach.out.filter((m) => m.type === 'voice_control_result' && m.ok === true).length === 2, 5000, 'both talk-key results');
    const engine = await lineServer(path.join(mc, 'run', 'engine.sock'), () => undefined);
    await waitFor(() => engine.lines.filter((m) => m.cmd === 'ptt_acknowledged').length === 2, 10_000, 'both acknowledgments at the engine');
    const [down, up] = engine.lines.filter((m) => m.cmd === 'ptt_acknowledged');
    assert.equal(down!.state, 'down');
    assert.equal(up!.state, 'up');
    assert.equal((up!.value as { end_host_ns: string }).end_host_ns, '2000000000');
    assert.equal(engine.lines.findIndex((m) => m.type === 'hello') < engine.lines.findIndex((m) => m.cmd === 'ptt_acknowledged'), true, 'commands before the hello');
  });
});

describe('the engine going away leaves translation to capture', () => {
  // catches: attach turns translation off at capture when the engine connection drops, so an engine restart mid-call silences it
  it('sends capture nothing when the engine connection closes', async () => {
    const mc = home();
    const capture = await stubCapture(mc);
    const engine = await lineServer(path.join(mc, 'run', 'engine.sock'), () => undefined);
    const attach = startAttach(mc);
    await waitFor(() => attach.out.some((m) => m.type === 'voice_control'), 10_000, 'the capture envelope through attach');
    await waitFor(() => engine.sockets.length > 0, 10_000, 'attach connected to the engine');
    const before = capture.lines.length;
    for (const socket of engine.sockets) socket.destroy();
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.deepEqual(capture.lines.slice(before).filter((m) => m.type === 'cmd'), []);
  });
});

describe('the window and capture expire a control at the same bound', () => {
  // catches: attach expires controls at the built-in default while capture reads the configured bound
  it('expires an unanswered control at the configured capture bound', async () => {
    const mc = home({ capture: { control_timeout_ms: 1500 } });
    await stubCapture(mc, false);
    const attach = startAttach(mc);
    await waitFor(() => attach.out.some((m) => m.type === 'voice_control'), 10_000, 'the capture envelope through attach');
    const sent = Date.now();
    attach.child.stdin!.write(`${JSON.stringify({ cmd: 'voice_out', value: 'english', target_lang: 'de' })}\n`);
    await waitFor(() => attach.out.some((m) => m.type === 'voice_control_result' && m.err === 'control_expired'), 5000, 'the expired control');
    const took = Date.now() - sent;
    assert.ok(took >= 1450 && took < 3000, `expired after ${took} ms, the configured bound is 1500 ms`);
  });
});
