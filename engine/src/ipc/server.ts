// JSON-lines server for engine.sock: hello first, hb every 250 ms, cmd/ack; roles bar, cli, attach.
import net from 'node:net';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { encodeLine, type Msg } from './client.ts';
import { hostNs } from '../clock/host.ts';

/** A reader this far behind is dropped rather than buffered without end: it connects again and
 *  catches up from its last seq or a snapshot, as after any engine restart. */
export const PEER_BACKLOG_MAX = 16 * 1024 * 1024;
export class Peer { role = ''; seq = 0; helloed = false; hello: Record<string, unknown> = {}; readonly sock: net.Socket; constructor(s: net.Socket) { this.sock = s; }
  send(type: string, f: object = {}): void {
    if (!this.sock.writable) return;
    if (this.sock.writableLength > PEER_BACKLOG_MAX) { console.error(JSON.stringify({ event: 'peer_dropped_backlog', role: this.role, bytes: this.sock.writableLength })); this.sock.destroy(); return; }
    this.seq++; this.sock.write(encodeLine({ ...f, v: 1, type, src: 'engine', seq: this.seq, t_ns: hostNs() }));
  } }

export class LineServer extends EventEmitter {
  private srv?: net.Server; peers = new Set<Peer>(); private hb?: NodeJS.Timeout;
  readonly path: string; helloFields: () => object = () => ({});
  constructor(path: string) { super(); this.path = path; }
  /** Whether a live server answers on the socket (another engine on the same folder); a leftover socket file answers nothing. */
  static async answers(p: string, ms = 500): Promise<boolean> {
    return await new Promise((r) => { const s = net.connect(p); const t = setTimeout(() => { s.destroy(); r(false); }, ms);
      s.once('connect', () => { clearTimeout(t); s.destroy(); r(true); }); s.once('error', () => { clearTimeout(t); r(false); }); });
  }
  start(): Promise<void> {
    if (this.path.length > 103) throw new Error('socket path > 103 bytes');
    try { fs.unlinkSync(this.path); } catch { /* none */ }
    this.srv = net.createServer((s) => {
      const p = new Peer(s); this.peers.add(p); let buf = '';
      p.send('hello', { proto: 1, pid: process.pid, build_sha: process.env.COPILOT_BUILD_SHA ?? 'dev', role: 'engine', ...this.helloFields() });
      s.on('data', (d) => { buf += d.toString('utf8'); let i: number; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (!l) continue;
        let m: Msg; try { m = JSON.parse(l); } catch { continue; }
        if (!p.helloed) { if (m.type !== 'hello' || m.proto !== 1) { s.destroy(); return; } p.helloed = true; p.role = String(m.role ?? ''); p.hello = m; this.emit('peer', p); continue; }
        if (m.type === 'hb') continue;
        this.emit('msg', p, m); } });
      s.on('close', () => { this.peers.delete(p); this.emit('gone', p); }); s.on('error', () => {});
    });
    this.hb = setInterval(() => { for (const p of this.peers) if (p.helloed) p.send('hb', {}); }, 250);
    return new Promise((r) => this.srv!.listen(this.path, () => { fs.chmodSync(this.path, 0o600); r(); }));
  }
  broadcast(type: string, f: object, role?: string): void { for (const p of this.peers) if (p.helloed && (!role || p.role === role)) p.send(type, f); }
  stop(): void { clearInterval(this.hb); this.srv?.close(); for (const p of this.peers) p.sock.destroy(); }
}
