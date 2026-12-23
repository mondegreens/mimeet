// JSON-lines client for capture/localspeech/bar sockets: hello first, hb every 250 ms, cmd/ack with a 200 ms
// expectation, reconnect every 250 ms. Non-ASCII is escaped on the way out; incoming lines are buffered to the newline.
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { hostNs } from '../clock/host.ts';

export type Msg = { v: 1; type: string; src: string; seq: number; t_ns: number; [k: string]: unknown };

export const encodeLine = (o: object): string =>
  JSON.stringify(o).replace(/[\u007f-￿]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')) + '\n';

export class LineClient extends EventEmitter {
  private sock?: net.Socket;
  private seq = 0;
  private nextId = 1;
  private acks = new Map<string, { res: (m: Msg) => void; rej: (e: Error) => void; t: NodeJS.Timeout }>();
  private hb?: NodeJS.Timeout;
  private stopped = false;
  connected = false;
  peerHello?: Msg;
  lastRx = 0;
  path: string; role: string; src: string; hbFields: () => object;

  constructor(path: string, role: string, src: string, hbFields: () => object = () => ({})) {
    super(); this.path = path; this.role = role; this.src = src; this.hbFields = hbFields;
  }

  start(): void { this.connect(); }
  stop(): void { this.stopped = true; clearInterval(this.hb); this.sock?.destroy(); }

  private connect(): void {
    if (this.stopped) return;
    const s = net.createConnection(this.path);
    let buf = '';
    s.on('connect', () => {
      this.sock = s; this.connected = true; this.seq = 0;
      this.send('hello', { proto: 1, pid: process.pid, build_sha: process.env.COPILOT_BUILD_SHA ?? 'dev', role: this.role, epoch: 0 });
      clearInterval(this.hb);
      this.hb = setInterval(() => this.send('hb', this.hbFields()), 250);
    });
    s.on('data', (d) => {
      buf += d.toString('utf8'); this.lastRx = hostNs();
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!line) continue;
        let m: Msg; try { m = JSON.parse(line); } catch { this.emit('bad_line'); continue; }
        if (m.type === 'hello') { this.peerHello = m; this.emit('hello', m); continue; }
        if (m.type === 'ack' && typeof m.id === 'string' && this.acks.has(m.id)) {
          const a = this.acks.get(m.id)!; clearTimeout(a.t); this.acks.delete(m.id); a.res(m); continue;
        }
        this.emit('msg', m);
      }
    });
    const down = () => {
      if (this.sock === s) { this.sock = undefined; this.connected = false; this.emit('down'); }
      clearInterval(this.hb);
      for (const [, a] of this.acks) { clearTimeout(a.t); a.rej(new Error('connection_lost')); }
      this.acks.clear();
      setTimeout(() => this.connect(), 250);
    };
    s.on('error', () => {}); s.on('close', down);
  }

  send(type: string, fields: object = {}): boolean {
    if (!this.sock) return false;
    this.seq += 1;
    return this.sock.write(encodeLine({ ...fields, v: 1, type, src: this.src, seq: this.seq, t_ns: hostNs() }));
  }

  cmd(name: string, args: object = {}, timeoutMs = 2000, onId?: (id: string) => void): Promise<Msg> {
    const id = `${this.src}-${this.nextId++}`;
    onId?.(id);
    return new Promise((res, rej) => {
      const t = setTimeout(() => { this.acks.delete(id); rej(new Error(`ack_timeout:${name}`)); }, timeoutMs);
      this.acks.set(id, { res, rej, t });
      if (!this.send('cmd', { id, name, args })) { clearTimeout(t); this.acks.delete(id); rej(new Error('not_connected')); }
    });
  }
}
