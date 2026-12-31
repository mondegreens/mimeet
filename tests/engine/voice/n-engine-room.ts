// People in one room, through the whole engine: the voice worker's lines come over its real socket, the engine runs from source in its
// own home, the window's own reader sends the person's choices, and the notes are asked of a local stand-in for the model. Failures a
// person meets: a colleague's promise is written as theirs in the notes; what they said about the voices is gone after a restart; a
// recording without a key that tells voices apart, or with the service down, loses lines or says nothing about it.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { Msg } from '../../../engine/src/ipc/client.ts';
import { LineServer, type Peer } from '../../../engine/src/ipc/server.ts';
import { meetingText } from '../../../engine/src/recall/passages.ts';
import { callPaths } from '../../../engine/src/voice/interfaces.ts';
import { anthropicMock } from '../anthropic-mock.ts';
import { buildFinalOf, iface, sourceEventOf } from './fixtures/engine-shapes.ts';
import { MemoryJournal } from './fixtures/journal-memory.ts';
import { startOutboxServer } from './fixtures/outbox-server.ts';
import { makeSourceRef } from './fixtures/pcm.ts';
import { RingWriter } from './fixtures/ring-writer.ts';
import { createTempKeychain } from './fixtures/temp-keychain.ts';
import { makeTempDir, removeDir, waitFor } from './fixtures/wait.ts';
import { CALL, CAPTURE, CLOSED } from './fixtures/worker-process.ts';

const ENGINE = path.resolve(import.meta.dirname, '../../../engine/src/main.ts'), RATE = 16_000, ME = 'Anna';
type Row = Record<string, unknown>;
type Said = [speaker: string | null, text: string][];
type Provider = 'elevenlabs' | 'soniox' | 'deepgram' | 'local';

async function meeting(port: number, keys: string[], run: (m: Meeting) => Promise<void>): Promise<void> {
  const mc = makeTempDir('voiceroom'), meetings = path.join(mc, 'meetings'), children: ChildProcess[] = [], peers: Peer[] = [], asked: string[] = [];
  fs.mkdirSync(path.join(mc, 'run'), { recursive: true, mode: 0o700 }); fs.mkdirSync(path.join(meetings, 'pending'), { recursive: true });
  fs.writeFileSync(path.join(mc, 'config.json'), JSON.stringify({ owner: { names: [ME] }, assist: { live: false }, capture: { autostart: false }, paths: { meetings }, models: { transport: 'api' },
    speech: { urls: { elevenlabs: CLOSED.ws, soniox: CLOSED.ws, deepgram: CLOSED.ws } } }));
  const keychain = createTempKeychain(Object.fromEntries(keys.map((k) => [k, `test-${k}`])));
  const env = { ...process.env, HOME: mc, MC_HOME: mc, MC_LOGS: path.join(mc, 'logs'), COPILOT_TEST: '1', MC_KEYCHAIN: keychain.file, MC_ANTHROPIC_URL: `http://127.0.0.1:${port}`, MC_MODEL_TRANSPORT: 'api', MC_TRACE_FILE: '' };
  const model = await anthropicMock(port, (r) => {
    const request = JSON.stringify((r.body as { messages: unknown }).messages); asked.push(request);
    // the notes name people as the record does
    return { text: request.includes('TRANSCRIPT (') ? JSON.stringify({ summary: 'Speaker 2 sends the budget.', decisions: [], actions: [{ who: 'Speaker 2', what: 'send the budget', when: null }], open_loops: [], people: [{ ref: 'Speaker 2', prefs: [], notes_proposed: ['likes budgets'] }] }) : '{}' };
  });
  // the call's sound files: a word's place in time is read against them
  const sound = path.join(mc, 'run/voice-source'); fs.mkdirSync(sound, { recursive: true });
  const rings = (['mic', 'remote'] as const).map((kind) => new RingWriter({ file: path.join(sound, `${kind}.ring`), kind, sampleRate: RATE, capacityFrames: RATE }));
  const capture = new LineServer(path.join(mc, 'run/capture.sock'));
  let live = true;
  capture.on('msg', (peer: Peer, m: Msg) => {
    if (!peers.includes(peer)) peers.push(peer);
    if (m.type === 'cmd') peer.send('ack', { id: m.id, ok: true, ...(m.name === 'status' ? { enabled: true, call: live ? { call_id: CALL, app_bundle_id: 'manual' } : null, capture_instance: CAPTURE } : {}) });
  });
  const journal = new MemoryJournal(), worker = await startOutboxServer(mc, journal, 10, callPaths.workerSocket(mc, CALL));
  const start = (args: string[]): ChildProcess => {
    const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', ENGINE, ...args], { env, stdio: ['pipe', args.length ? 'pipe' : 'ignore', 'pipe'] });
    child.stderr!.on('data', (d: Buffer) => { errors.push(d.toString('utf8')); }); children.push(child); return child;
  };
  const errors: string[] = [];
  let at = 0, n = 0;
  const publish = (key: string, kind: 'source_final' | 'metadata', payload: unknown): void => {
    const cursor = journal.seedEvent('listen', { key, lane: 'listen', kind, payload });
    worker.outbox.published(cursor, sourceEventOf({ key, lane: 'listen', kind, payload, cursor }));
  };
  const it: Meeting = {
    asked, errors, seen: [],
    dir: () => path.join(meetings, fs.readdirSync(meetings).find((d) => fs.existsSync(path.join(meetings, d, 'call.json'))) ?? 'none'),
    say(said, provider = 'elevenlabs', kind = 'mic', session = 'session-1') {
      const id = { call_id: CALL, source_kind: kind, source_generation: 1, provider_session: session, provider_segment_index: n++ }, key = iface.finalKey(id);
      const from = at, words = said.flatMap(([speaker_id, text]) => text.split(' ').map((w) => { const start_frame = at; at += RATE / 2; return { text: w, start_frame, end_frame: at, type: 'word', speaker_id, logprob: null }; }));
      const labelled = said.some(([speaker]) => speaker !== null);
      publish(`final:${key}`, 'source_final', buildFinalOf({ id, text: said.map(([, t]) => t).join(' '), ref: makeSourceRef({ kind, rate: RATE, callId: CALL, captureInstance: CAPTURE }),
        timing: labelled ? { state: 'pending' } : { state: 'known', range: { first: from, end_exclusive: at } }, language: { state: 'unknown' }, provider, ownerId: 'owner-1', commitCause: 'turn_prediction' }));
      // the service says who spoke only after the words
      if (labelled) publish(`meta:${key}:1`, 'metadata', { final: key, revision: 1, kind: 'diarization', words, received_host_ns: '1000000000' });
      return `final:${key}`;
    },
    read: () => meetingText(it.dir()).split('\n').filter((l) => /^\d/.test(l)).map((l) => l.replace(/^\S+ /, '')),
    room: () => { try { return JSON.parse(fs.readFileSync(path.join(it.dir(), 'room.json'), 'utf8')) as Row; } catch { return {}; } },
    send: (command) => { window.stdin!.write(`${JSON.stringify(command)}\n`); },
    last: (type) => it.seen.findLast((m) => m.type === type),
    async restart() {
      const connected = worker.server.connections.length;
      engine.kill('SIGKILL'); await waitFor(() => engine.signalCode !== null, 5000, 'the engine to be gone');
      fs.rmSync(path.join(mc, 'run/engine.sock'), { force: true });
      engine = start([]); await waitFor(() => worker.server.connections.length > connected, 30000, 'the new engine to rejoin the meeting');
      window.kill('SIGKILL'); it.seen.length = 0; window = watch();
    },
    end() { live = false; for (const p of peers) p.send('call_ended', { call_id: CALL, reason: 'stopped_by_user' }); },
  };
  const watch = (): ChildProcess => {
    const child = start(['attach', '--follow', '--since', '0', '--epoch', 'none', '--client', 'window']); let rest = '';
    child.stdout!.on('data', (chunk: Buffer) => {
      rest += chunk.toString('utf8');
      for (let end = rest.indexOf('\n'); end >= 0; end = rest.indexOf('\n')) {
        const m = JSON.parse(rest.slice(0, end)) as Row; rest = rest.slice(end + 1); it.seen.push(m);
        if (m.type === 'snapshot' && (m.live as Row | undefined)?.room) it.seen.push((m.live as { room: Row }).room);
        if (m.type === 'snapshot' && m.room) it.seen.push(m.room as Row);
      }
    });
    return child;
  };
  let engine: ChildProcess, window: ChildProcess;
  await capture.start();
  engine = start([]);
  try {
    await waitFor(() => worker.server.connections.length > 0, 30000, 'the engine to join the meeting');
    window = watch(); await waitFor(() => it.seen.some((m) => m.type === 'snapshot'), 10000, 'the window to be connected');
    await run(it);
    assert.equal(engine.exitCode, null, `the engine is alive\n${errors.join('')}`);
  } finally {
    for (const child of children) child.kill('SIGKILL');
    await waitFor(() => children.every((c) => c.exitCode !== null || c.signalCode !== null), 5000, 'the processes to be gone');
    await worker.close(); await capture.stop(); await new Promise<void>((r) => { model.srv.closeAllConnections(); model.srv.close(() => r()); });
    for (const ring of rings) ring.close();
    keychain.remove(); removeDir(mc);
  }
}
type Meeting = {
  asked: string[]; errors: string[]; seen: Row[]; dir(): string;
  say(said: Said, provider?: Provider, kind?: 'mic' | 'remote', session?: string): string;
  /** the transcript as Ask and memory read it: "Who: words" */
  read(): string[];
  room(): Row; send(command: Row): void; last(type: string): Row | undefined; restart(): Promise<void>; end(): void;
};
const talk = (m: Meeting, provider: Provider = 'elevenlabs') => {
  m.say([['a', 'I will start with the plan']], provider); m.say([['b', 'I can send the budget']], provider);
  m.say([['a', 'Can you do it today?'], ['b', 'Yes, I can.']], provider); m.say([['a', 'Good, thank you very much']], provider);
};
const TWO = ['Speaker 1: I will start with the plan', 'Speaker 2: I can send the budget', 'Speaker 1: Can you do it today?', 'Speaker 2: Yes, I can.', 'Speaker 1: Good, thank you very much'];
const reads = (m: Meeting, lines: string[], what: string) => waitFor(() => JSON.stringify(m.read()) === JSON.stringify(lines), 10000, what).catch((e: Error) => { assert.deepEqual(m.read(), lines, `${e.message}\n${m.errors.join('')}\n${JSON.stringify(m.room())}\n${fs.readFileSync(path.join(m.dir(), 'live/transcript.jsonl'), 'utf8').split('\n').filter((l) => !l.includes('"kind":"final"')).slice(0, 4).join('\n').slice(0, 1500)}`); });

describe('people in one room', { concurrency: true }, () => {
  it('are written apart, stay who they are through a restart, and reach the notes', () => meeting(19741, ['elevenlabs', 'anthropic'], async (m) => {
    talk(m); await reads(m, TWO, 'two voices');
    await waitFor(() => m.last('room')?.on === true, 5000, 'the window to hear of the room');
    m.send({ cmd: 'room_voice', call_id: CALL, chip_id: 'p1', value: 'me' });
    const mine = TWO.map((l) => l.replace('Speaker 1', ME)); await reads(m, mine, 'the voice of the person');
    await m.restart();
    await waitFor(() => (m.last('room')?.owner as string[] | undefined)?.[0] === 'p1', 10000, 'the new engine to tell the window');
    m.say([['b', 'I promise it for Friday']]); await reads(m, [...mine, 'Speaker 2: I promise it for Friday'], 'the same voice after the restart');
    m.end(); await waitFor(() => fs.existsSync(path.join(m.dir(), 'after.md')), 20000, 'the notes');
    const request = m.asked.find((r) => r.includes('TRANSCRIPT ('))!;
    assert.ok(request.includes('ROOM: several people') && request.includes('Speaker 2'), 'the notes are asked with the speakers');
    assert.ok(!new RegExp(`${ME}[^}]*I promise it`).test(request), 'a promise of somebody else is not the person\'s');
    const notes = () => JSON.parse(fs.readFileSync(path.join(m.dir(), 'after.json'), 'utf8')) as { summary: string; actions: { who: string }[] };
    await waitFor(() => fs.existsSync(path.join(m.dir(), 'pending_write.json')), 5000, 'the people notes');
    assert.deepEqual((JSON.parse(fs.readFileSync(path.join(m.dir(), 'pending_write.json'), 'utf8')) as { persons: unknown[] }).persons, [], 'nobody is remembered as "Speaker 2"');
    m.send({ cmd: 'room_voice', call_id: CALL, chip_id: 'p2', choice: 'Jonas' });
    await waitFor(() => notes().actions[0]?.who === 'Jonas', 10000, 'a name given after the meeting to reach the notes');
    assert.equal(notes().summary, 'Jonas sends the budget.'); assert.ok(m.read().includes('Jonas: I promise it for Friday'));
  }));
  it('are told apart with a Soniox key alone', () => meeting(19742, ['soniox'], async (m) => { talk(m, 'soniox'); await reads(m, TWO, 'two voices'); }));
  it('are all the person without a key that tells voices apart, and the window says what would', () => meeting(19743, [], async (m) => {
    m.say([[null, 'I will start with the plan']], 'local'); m.say([[null, 'I can send the budget']], 'local');
    await reads(m, [`${ME}: I will start with the plan`, `${ME}: I can send the budget`], 'every line');
    await waitFor(() => /ElevenLabs or Soniox key/.test(String(m.last('room')?.note)), 5000, 'the reason in the window');
    assert.equal(m.last('room')?.on, false);
  }));
  it('keep every line while the service is down, and nobody\'s words become the person\'s', () => meeting(19744, ['elevenlabs'], async (m) => {
    talk(m); await reads(m, TWO, 'two voices'); m.send({ cmd: 'room_voice', call_id: CALL, chip_id: 'p1', value: 'me' });
    m.say([[null, 'I promise to pay for it']], 'local');
    const mine = [...TWO.map((l) => l.replace('Speaker 1', ME)), 'Someone: I promise to pay for it']; await reads(m, mine, 'the line written on this Mac');
    await waitFor(() => /can't be told apart/.test(String(m.last('room')?.note)), 5000, 'the reason in the window');
    m.say([['a', 'and we are back again']]); await reads(m, [...mine, `${ME}: and we are back again`], 'the voice after the service came back');
    await waitFor(() => m.last('room')?.note === '', 5000, 'the reason to be gone');
  }));
  it('are a call as before when the other side spoke first', () => meeting(19745, ['elevenlabs'], async (m) => {
    m.say([['x', 'Hello, can you hear me']], 'elevenlabs', 'remote', 'session-9'); talk(m);
    await reads(m, ['Them: Hello, can you hear me', `${ME}: I will start with the plan`, `${ME}: I can send the budget`, `${ME}: Can you do it today? Yes, I can.`, `${ME}: Good, thank you very much`], 'a call as before');
    assert.notEqual(m.last('room')?.on, true);
  }));
  it('stay apart when the Mac plays a film to them', () => meeting(19746, ['elevenlabs'], async (m) => {
    talk(m); await reads(m, TWO, 'two voices'); m.say([['x', 'Welcome to our short film']], 'elevenlabs', 'remote', 'session-9'); m.say([['b', 'I promise it for Friday']]);
    await reads(m, [...TWO, 'Them: Welcome to our short film', 'Speaker 2: I promise it for Friday'], 'the room and the film');
  }));
});
