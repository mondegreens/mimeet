// Test library for copilot-capture: socket client (as the engine), pread ring reader with the seqlock, strict schema check.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const schema = JSON.parse(fs.readFileSync(path.join(here, '../../proto/capture.schema.json'), 'utf8'));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const hostNs = () => Number(process.hrtime.bigint()); // the same clock as mach_absolute_time on Apple silicon is assumed; R4 checks t_ns only

// ---- strict validator: throws on any keyword it does not implement ----
const KNOWN = new Set(['type', 'required', 'properties', 'additionalProperties', 'enum', 'const', 'minimum', 'items', '$comment', 'description']);
function typeOk(t, v) {
  const ts = Array.isArray(t) ? t : [t];
  return ts.some((x) => (x === 'integer' ? Number.isInteger(v) : x === 'number' ? typeof v === 'number'
    : x === 'null' ? v === null : x === 'array' ? Array.isArray(v) : x === 'object' ? v !== null && typeof v === 'object' && !Array.isArray(v)
    : typeof v === x));
}
export function validate(s, v, at = '$') {
  for (const k of Object.keys(s)) if (!KNOWN.has(k)) throw new Error(`validator: unsupported keyword ${k} at ${at}`);
  const errs = [];
  if (s.type && !typeOk(s.type, v)) return [`${at}: type ${JSON.stringify(s.type)} got ${JSON.stringify(v)}`];
  if ('const' in s && v !== s.const) errs.push(`${at}: const ${s.const}`);
  if (s.enum && !s.enum.includes(v)) errs.push(`${at}: enum ${JSON.stringify(v)}`);
  if (s.minimum !== undefined && typeof v === 'number' && v < s.minimum) errs.push(`${at}: minimum`);
  if (s.required) for (const r of s.required) if (!(r in v)) errs.push(`${at}: missing ${r}`);
  if (s.properties && v && typeof v === 'object') {
    for (const [k, sub] of Object.entries(s.properties)) if (k in v) errs.push(...validate(sub, v[k], `${at}.${k}`));
    if (s.additionalProperties === false) for (const k of Object.keys(v)) if (!(k in s.properties)) errs.push(`${at}: extra ${k}`);
  }
  if (s.items && Array.isArray(v)) v.forEach((x, i) => errs.push(...validate(s.items, x, `${at}[${i}]`)));
  return errs;
}
export function validateMsg(m) {
  const s = (m.src === 'localspeech' ? schema.$defs['ls_' + m.type] : null) ?? schema.$defs[m.type];
  if (!s) return [`no schema for type ${m.type}`];
  return validate(s, m);
}

// ---- socket client ----
export class Client {
  constructor(sock, { role = 'engine', proto = 1, onRaw } = {}) {
    this.sock = sock; this.role = role; this.proto = proto; this.onRaw = onRaw;
    this.msgs = []; this.waiters = []; this.acks = new Map(); this.nextId = 1; this.closed = false; this.raw = [];
  }
  connect() {
    return new Promise((res, rej) => {
      this.c = net.createConnection(this.sock);
      let buf = '';
      this.c.on('connect', () => {
        this.write({ v: 1, type: 'hello', src: this.role === 'bar' ? 'bar' : 'engine', seq: 0, t_ns: 0, proto: this.proto, pid: process.pid, build_sha: 'test', role: this.role, epoch: 0 });
        res(this);
      });
      this.c.on('error', rej);
      this.c.on('close', () => { this.closed = true; this.closedAt = Date.now(); });
      this.c.on('data', (d) => {
        buf += d.toString('latin1');
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          this.raw.push(line);
          const m = JSON.parse(line); m._rx = Date.now(); m._rxns = hostNs();
          this.msgs.push(m);
          if (m.type === 'ack' && this.acks.has(m.id)) { this.acks.get(m.id)(m); this.acks.delete(m.id); }
          this.waiters = this.waiters.filter((w) => { if (w.pred(m)) { w.res(m); return false; } return true; });
        }
      });
    });
  }
  write(o) { this.c.write(JSON.stringify(o) + '\n'); }
  cmd(name, args = {}) {
    const id = `h${this.nextId++}`; const t0 = Date.now();
    return new Promise((res, rej) => {
      const to = setTimeout(() => { this.acks.delete(id); rej(new Error(`no ack for ${name}`)); }, 3000);
      this.acks.set(id, (m) => { clearTimeout(to); m._ms = Date.now() - t0; res(m); });
      this.write({ v: 1, type: 'cmd', src: 'engine', seq: 0, t_ns: 0, id, name, args });
    });
  }
  waitFor(pred, ms = 5000, label = 'event') {
    const hit = this.msgs.find((m) => !m._used && pred(m));
    if (hit) { hit._used = true; return Promise.resolve(hit); }
    return new Promise((res, rej) => {
      const to = setTimeout(() => rej(new Error(`timeout waiting for ${label}`)), ms);
      this.waiters.push({ pred: (m) => pred(m), res: (m) => { clearTimeout(to); m._used = true; res(m); } });
    });
  }
  events(type) { return this.msgs.filter((m) => m.type === type); }
  close() { this.c.destroy(); }
}

// ---- ring reader (pread, no mmap): the reader rule ----
export const CAP = 14_400_000n;
export class Ring {
  constructor(file) { this.fd = fs.openSync(file, 'r'); this.h = Buffer.alloc(128); this.retries = 0; }
  header() {
    fs.readSync(this.fd, this.h, 0, 128, 0);
    const h = this.h;
    return { magic: h.toString('ascii', 0, 4), version: h.readUInt16LE(4), channel: h.readUInt16LE(6), rate: h.readUInt32LE(8), format: h.readUInt16LE(12),
      capacity: h.readBigUInt64LE(16), epoch: h.readBigUInt64LE(24), epoch_start_ns: h.readBigUInt64LE(32), seq: h.readBigUInt64LE(48),
      write_index: h.readBigUInt64LE(56), anchor_sample: h.readBigUInt64LE(64), anchor_ns: h.readBigUInt64LE(72), state: h.readUInt32LE(80),
      enabled: h.readUInt32LE(84), overruns: h.readBigUInt64LE(88), io_cycles: h.readBigUInt64LE(96), last_io_ns: h.readBigUInt64LE(104) };
  }
  seqWi() { fs.readSync(this.fd, this.h, 0, 64, 0); return [this.h.readBigUInt64LE(48), this.h.readBigUInt64LE(56)]; }
  /** Returns {ok, samples:Int16Array} | {overrun, validFrom} | {notYet}. from/count: BigInt/Number */
  read(from, count) {
    from = BigInt(from);
    for (let tries = 0; tries < 10_000; tries++) {
      const [s1, wi] = this.seqWi();
      if (s1 & 1n) { this.retries++; continue; }
      const validFrom = wi > CAP - 16000n ? wi - CAP + 16000n : 0n;
      if (from < validFrom) return { overrun: true, validFrom };
      if (from + BigInt(count) > wi) return { notYet: true, wi };
      const out = Buffer.alloc(count * 2);
      let done = 0;
      while (done < count) {
        const pos = Number((from + BigInt(done)) % CAP);
        const k = Math.min(count - done, Number(CAP) - pos);
        fs.readSync(this.fd, out, done * 2, k * 2, 4096 + pos * 2);
        done += k;
      }
      const [s2] = this.seqWi();
      if (s1 !== s2) { this.retries++; continue; }
      return { ok: true, samples: new Int16Array(out.buffer, out.byteOffset, count) };
    }
    throw new Error('seqlock: no stable read in 10,000 tries');
  }
}

export function rmsDb(x) { let s = 0; for (const v of x) { const f = v / 32768; s += f * f; } const r = Math.sqrt(s / x.length); return r > 0 ? 20 * Math.log10(r) : -200; }
export function peakHz(x, lo = 100, hi = 4000, step = 5) {
  let best = [0, -1];
  for (let f = lo; f <= hi; f += step) {
    const w = 2 * Math.PI * f / 16000, c = 2 * Math.cos(w); let s1 = 0, s2 = 0;
    for (const v of x) { const s0 = v / 32768 + c * s1 - s2; s2 = s1; s1 = s0; }
    const p = s1 * s1 + s2 * s2 - c * s1 * s2; if (p > best[1]) best = [f, p];
  }
  return best[0];
}
export function readMarks(dir, ch) {
  const p = path.join(dir, 'ring', `${ch}.events.jsonl`);
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}
export function pctl(a, p) { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; }
