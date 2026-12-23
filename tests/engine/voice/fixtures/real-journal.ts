import path from 'node:path';
import * as journalModule from '../../../../engine/src/voice/journal.ts';
import * as protocolModule from '../../../../engine/src/voice/journal-protocol.ts';
import { construct, exported } from './bind.ts';
import { tunablesWith } from './tunables.ts';
import { makeTempDir, removeDir } from './wait.ts';

type Message = Record<string, any>;
export type RealJournal = {
  start(): Promise<unknown>;
  close(timeoutMs?: number): Promise<unknown>;
  request(lane: string, command: Message): Promise<any>;
  on(name: string, listener: (...args: any[]) => void): unknown;
  /** the reason the journal stopped, or null */
  readonly faulted: string | null;
};

export type RealJournalHandle = { journal: RealJournal; file: string; dir: string; fatals: string[]; laneTimeouts: string[]; remove(): void };

export async function openRealJournal(o: { dir?: string; callId?: string; tunables?: Record<string, unknown>; start?: boolean } = {}): Promise<RealJournalHandle> {
  const dir = o.dir ?? makeTempDir('voicejournal');
  const file = path.join(dir, 'voice-journal.sqlite');
  const tunables = tunablesWith(o.tunables ?? {});
  const limits = exported(protocolModule, 'journalLimits')(tunables);
  const callId = o.callId ?? 'call-1';
  const journal = construct<RealJournal>(journalModule, 'VoiceJournal', { file, path: file, callId, call_id: callId, limits, tunables });
  const fatals: string[] = [];
  const laneTimeouts: string[] = [];
  journal.on('fatal', (reason: unknown) => { fatals.push(String(reason)); });
  journal.on('lane_timeout', (lane: unknown) => { laneTimeouts.push(String(lane)); });
  if (o.start !== false) await journal.start();
  return { journal, file, dir, fatals, laneTimeouts, remove: () => removeDir(dir) };
}

export function commitOf(prefix: string, count: number, bytesEach: number, kind = 'usage', lane = 'speak'): Message {
  return {
    op: 'commit',
    records: Array.from({ length: count }, (_, i) => ({ key: `${prefix}:${i}`, lane, kind, payload: { filler: 'x'.repeat(bytesEach), i } })),
  };
}
