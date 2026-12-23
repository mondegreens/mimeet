// Live JSONL files: common {seq, call_id, t_ns}; seq continues after an engine restart from the last
// good line; a line that will not parse is truncated to the last newline and logged as torn_tail {file, bytes}.
import fs from 'node:fs';
import { hostNs } from '../clock/host.ts';

/** Lines that could not be written (a full disk, a closed descriptor), all files together; a write failure never throws. */
export const jsonlWriteFailures = { total: 0 };

export class JsonlLog {
  private fd: number; seq = 0;
  readonly file: string; readonly callId: string; torn = 0;
  /** Lines this file lost to a failed write (the call goes on; the line is missing). */
  writeFailures = 0; lastError = '';
  /** Whether the last line was written: a full disk that has space again shows as a written line after failures. */
  lastOk = true;
  private size = 0;
  constructor(file: string, callId: string, onTorn?: (e: { file: string; bytes: number }) => void) {
    this.file = file; this.callId = callId;
    if (fs.existsSync(file)) {
      const buf = fs.readFileSync(file);
      const lastNl = buf.lastIndexOf(0x0a);
      const keep = lastNl + 1;
      if (keep < buf.length) { fs.truncateSync(file, keep); this.torn = buf.length - keep; onTorn?.({ file, bytes: this.torn }); }
      const text = buf.subarray(0, keep).toString('utf8').trimEnd();
      const lastLine = text.slice(text.lastIndexOf('\n') + 1);
      if (lastLine) { try { this.seq = JSON.parse(lastLine).seq ?? 0; } catch { /* torn mid-file never happens: we append whole lines */ } }
    }
    this.fd = fs.openSync(file, 'a');
    try { this.size = fs.fstatSync(this.fd).size; } catch { /* the first failed write finds out */ }
  }
  /** Never throws: a failed write is counted (writeFailures, jsonlWriteFailures) and the half-written line is cut off again. */
  append(o: object): number {
    this.seq += 1;
    try {
      const buf = Buffer.from(JSON.stringify({ seq: this.seq, call_id: this.callId, t_ns: hostNs(), ...o }) + '\n');
      let off = 0;
      while (off < buf.length) off += fs.writeSync(this.fd, buf, off, buf.length - off);
      this.size += buf.length; this.lastOk = true;
    } catch (e) {
      this.lastOk = false; this.writeFailures += 1; jsonlWriteFailures.total += 1; this.lastError = String((e as Error)?.message ?? e).slice(0, 200);
      try { fs.ftruncateSync(this.fd, this.size); } catch { /* nothing more to do */ }
    }
    return this.seq;
  }
  /** Source projection ACK boundary. A transport cursor must not outrun this. */
  appendDurable(o: object): number {
    const previousSize = this.size;
    const seq = this.append(o);
    if (!this.lastOk) throw new Error(`transcript_persistence:${this.lastError}`);
    try { fs.fsyncSync(this.fd); }
    catch (error) {
      this.lastOk = false; this.writeFailures++; this.lastError = String(error);
      fs.ftruncateSync(this.fd, previousSize); this.size = previousSize;
      throw error;
    }
    return seq;
  }
  /** Lines are written with writeSync (in the OS cache at once); flush makes them durable before sleep. */
  flush(): void { try { fs.fsyncSync(this.fd); } catch { /* closed */ } }
  close(): void { try { fs.closeSync(this.fd); } catch { /* closed */ } }
}
