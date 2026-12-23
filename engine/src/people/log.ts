// The people store on two Macs (history synced Mac to Mac with Syncthing, no cloud). people.sqlite is never
// synced as a file: two Macs copying one live database corrupt it or lose one side's writes. Instead every change to the
// people store is also one line in <meetings>/people-log/<this Mac>.jsonl, which only this Mac ever writes; Syncthing carries
// the logs; each Mac's own people.sqlite is the replay of every log in one order (store.ts), so both Macs end the same.
// Order: each Mac's lines stay in the order that Mac wrote them; the Macs' lines interleave by time, ties by Mac id. A line
// cut off by a sync in progress is skipped until it arrives whole; a line seen twice counts once (each has its own id).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export type Op = { id: string; mac: string; at: string; op: string; a: Record<string, unknown> };

let cachedMac: string | null = null;
/** This Mac's name in the logs: a hash of its hardware id, so it is stable, differs between the two Macs, never travels in
 *  a setup file or a backup, and does not show the hardware id itself. Tests name their "Macs" with MC_MAC_ID. */
export function macId(): string {
  if (process.env.MC_MAC_ID) return process.env.MC_MAC_ID;
  if (cachedMac) return cachedMac;
  let hw = '';
  try { hw = execFileSync('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).match(/"IOPlatformUUID" = "([^"]+)"/)?.[1] ?? ''; } catch { /* below */ }
  cachedMac = 'mac-' + crypto.createHash('sha256').update(hw || `host:${process.env.HOST ?? ''}`).digest('hex').slice(0, 10);
  return cachedMac;
}

export class PeopleLog {
  readonly dir: string; readonly mac: string;
  constructor(dir: string, mac: string = macId()) { this.dir = dir; this.mac = mac; }
  get file(): string { return path.join(this.dir, `${this.mac}.jsonl`); }
  /** One write per batch of lines (O_APPEND): a reader sees whole lines or a cut last line, never lines mixed. */
  append(ops: Op[]): void {
    if (!ops.length) return;
    fs.mkdirSync(this.dir, { recursive: true });
    fs.appendFileSync(this.file, ops.map((o) => JSON.stringify(o)).join('\n') + '\n');
  }
  /** Every Mac's lines in the one replay order. Files that are not logs (Syncthing's own, conflict copies) are left out. */
  readAll(): Op[] {
    if (!fs.existsSync(this.dir)) return [];
    const perMac: Op[][] = [];
    for (const f of fs.readdirSync(this.dir).filter((n) => /^mac-[a-z0-9-]+\.jsonl$/.test(n)).sort()) {
      const seen = new Set<string>(); const ops: Op[] = [];
      for (const l of fs.readFileSync(path.join(this.dir, f), 'utf8').split('\n')) {
        if (!l.trim()) continue;
        let o: Op; try { o = JSON.parse(l); } catch { continue; }   // cut off by a sync in progress: whole next time
        if (!o || typeof o.id !== 'string' || typeof o.op !== 'string' || typeof o.at !== 'string' || seen.has(o.id)) continue;
        seen.add(o.id); ops.push(o);
      }
      if (ops.length) perMac.push(ops);
    }
    // merge by time, each Mac's own order kept: always take the earliest head (time, then Mac id)
    const out: Op[] = []; const at = perMac.map(() => 0);
    for (;;) {
      let best = -1;
      for (let i = 0; i < perMac.length; i++) {
        const h = perMac[i]![at[i]!]; if (!h) continue;
        const b = best < 0 ? undefined : perMac[best]![at[best]!]!;
        if (!b || h.at < b.at || (h.at === b.at && h.mac < b.mac)) best = i;
      }
      if (best < 0) break;
      out.push(perMac[best]![at[best]!++]!);
    }
    return out;
  }
}
