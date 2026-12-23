// The voice worker's journal thread: the only owner of the call's SQLite journal, so no voice or control event loop ever runs a
// synchronous transaction. It receives the database path, the call id and the bounds, and nothing else: no credentials, no
// audio, no network. Every reply is a value or a stable reason.
import { parentPort, workerData } from 'node:worker_threads';
import fs from 'node:fs';
import Database from 'better-sqlite3';
import { JOURNAL_KINDS, JOURNAL_LANES, MAX_CONSUMERS, MAX_KEY_LENGTH, MAX_REPLAY_LIMIT, TERMINAL_KINDS, journalJSON, type JournalLimits } from './journal-protocol.ts';
import type { JournalEvent, JournalKind, JournalLane, JournalOperation, JournalRecord, JournalRequest, JournalSnapshot } from './interfaces.ts';

if (!parentPort) throw new Error('journal_requires_worker_thread');
const port = parentPort;
const { file, call_id: callId, limits } = workerData as { file: string; call_id: string; limits: JournalLimits };

/** A refusal with its stable reason; anything else thrown here is a defect and ends the thread. */
class Refusal extends Error {}
const refuse = (reason: string): never => { throw new Refusal(reason); };
/** Index, row and WAL overhead charged per stored byte, rounded to the page allocation unit. */
const CHARGE_FACTOR = 3;
const CHARGE_OVERHEAD = 1024;
const CHARGE_UNIT = 64;
const chargeFor = (bytes: number): number => Math.ceil((bytes * CHARGE_FACTOR + CHARGE_OVERHEAD) / CHARGE_UNIT) * CHARGE_UNIT;
const BUSY_TIMEOUT_MS = 1000;
const WAL_AUTOCHECKPOINT_PAGES = 64;

function open(): Database.Database {
  if (!callId || !file || !file.startsWith('/')) throw new Error('journal_invalid_location');
  const created = !fs.existsSync(file);
  const db = new Database(file);
  if (created) fs.chmodSync(file, 0o600);
  db.pragma('journal_mode = WAL'); db.pragma('synchronous = FULL'); db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
  db.pragma(`wal_autocheckpoint = ${WAL_AUTOCHECKPOINT_PAGES}`); db.pragma(`journal_size_limit = ${limits.transaction_bytes}`);
  db.exec(`CREATE TABLE IF NOT EXISTS identity(call_id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS events(cursor INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, lane TEXT NOT NULL,
      kind TEXT NOT NULL, body TEXT NOT NULL, charge INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS events_kind_cursor ON events(kind, cursor);
    CREATE TABLE IF NOT EXISTS consumers(consumer TEXT PRIMARY KEY, cursor INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS snapshots(key TEXT PRIMARY KEY, lane TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL, charge INTEGER NOT NULL);`);
  const identity = db.prepare('SELECT call_id FROM identity').get() as { call_id: string } | undefined;
  if (identity && identity.call_id !== callId) throw new Error('journal_wrong_call');
  if (!identity) db.prepare('INSERT INTO identity(call_id) VALUES (?)').run(callId);
  return db;
}

let db: Database.Database;
try { db = open(); } catch (error) {
  port.postMessage({ fatal: String((error as Error).message).startsWith('journal_wrong_call') ? 'journal_wrong_call' : 'journal_unavailable' });
  process.exit(1);
}
const byKey = db.prepare('SELECT cursor, lane, kind, body FROM events WHERE key = ?');
const insert = db.prepare('INSERT INTO events(key, lane, kind, body, charge) VALUES (?, ?, ?, ?, ?)');
const snapshotByKey = db.prepare('SELECT lane, revision, body, charge FROM snapshots WHERE key = ?');
const upsertSnapshot = db.prepare(`INSERT INTO snapshots(key, lane, revision, body, charge) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(key) DO UPDATE SET revision = excluded.revision, body = excluded.body, charge = excluded.charge`);
const laneCharges = db.prepare('SELECT lane, SUM(charge) AS bytes FROM (SELECT lane, charge FROM events UNION ALL SELECT lane, charge FROM snapshots) GROUP BY lane');

function physicalBytes(): number {
  let sum = 0;
  for (const f of [file, `${file}-wal`, `${file}-shm`]) {
    try { sum += fs.statSync(f).size; } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  }
  return sum;
}
function charges(): Record<JournalLane, number> {
  const out: Record<JournalLane, number> = { speak: 0, listen: 0, shared: 0, terminal: 0 };
  for (const row of laneCharges.all() as { lane: JournalLane; bytes: number }[]) out[row.lane] = row.bytes;
  return out;
}
/** A lane's share and the journal's total (charged and physical) both bound a write; a refusal writes nothing. */
function reserve(costs: Record<JournalLane, number>, lane: JournalLane, extra: number): void {
  costs[lane] += extra;
  const total = Object.values(costs).reduce((a, b) => a + b, 0);
  if (costs[lane] > limits.lane_bytes[lane] || total > limits.total_bytes || physicalBytes() + extra > limits.total_bytes) refuse('journal_lane_full');
}
const isLane = (lane: unknown): lane is JournalLane => (JOURNAL_LANES as readonly unknown[]).includes(lane);
const isKind = (kind: unknown): kind is JournalKind => (JOURNAL_KINDS as readonly unknown[]).includes(kind);
const checkKey = (key: unknown): string => typeof key === 'string' && key.length > 0 && key.length <= MAX_KEY_LENGTH ? key : refuse('decode_error');
const checkCount = (n: unknown): number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : refuse('decode_error');

function commit(records: JournalRecord[]): number[] {
  if (!Array.isArray(records) || records.length < 1 || records.length > limits.transaction_records) refuse('decode_error');
  return db.transaction(() => {
    const costs = charges();
    let batch = 0;
    return records.map((r) => {
      const key = checkKey(r?.key);
      if (!isLane(r.lane) || !isKind(r.kind) || (r.lane === 'terminal' && !TERMINAL_KINDS.includes(r.kind))) refuse('decode_error');
      let body: string;
      try { body = journalJSON(r.payload); } catch { return refuse('decode_error'); }
      const bytes = Buffer.byteLength(body) + Buffer.byteLength(key);
      batch += bytes;
      if (bytes > limits.record_bytes || batch > limits.transaction_bytes) refuse('decode_error');
      const old = byKey.get(key) as { cursor: number; lane: string; kind: string; body: string } | undefined;
      if (old) {
        if (old.body !== body || old.lane !== r.lane || old.kind !== r.kind) refuse('journal_identity_conflict');
        return old.cursor;
      }
      const charge = chargeFor(bytes);
      reserve(costs, r.lane, charge);
      return Number(insert.run(key, r.lane, r.kind, body, charge).lastInsertRowid);
    });
  })();
}

function snapshot(key: string, lane: JournalLane, expected: number, payload: unknown): number {
  checkKey(key); checkCount(expected);
  if (!isLane(lane) || lane === 'terminal') refuse('decode_error');
  let body: string;
  try { body = journalJSON(payload); } catch { return refuse('decode_error'); }
  const bytes = Buffer.byteLength(body) + Buffer.byteLength(key);
  if (bytes > limits.record_bytes) refuse('decode_error');
  return db.transaction(() => {
    const old = snapshotByKey.get(key) as { lane: JournalLane; revision: number; body: string; charge: number } | undefined;
    if (old && old.revision === expected + 1 && old.body === body && old.lane === lane) return old.revision;
    if ((old?.revision ?? 0) !== expected || (old && old.lane !== lane)) refuse('journal_revision_conflict');
    const charge = chargeFor(bytes);
    reserve(charges(), lane, charge - (old?.charge ?? 0));
    upsertSnapshot.run(key, lane, expected + 1, body, charge);
    return expected + 1;
  })();
}

function replay(after: number, limit: number, kinds: JournalKind[] | undefined): JournalEvent[] {
  checkCount(after);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_REPLAY_LIMIT) refuse('decode_error');
  if (kinds !== undefined && (!Array.isArray(kinds) || !kinds.length || !kinds.every(isKind))) refuse('decode_error');
  const rows = (kinds
    ? db.prepare(`SELECT cursor, key, lane, kind, body FROM events WHERE cursor > ? AND kind IN (${kinds.map(() => '?').join(',')}) ORDER BY cursor LIMIT ?`).all(after, ...kinds, limit)
    : db.prepare('SELECT cursor, key, lane, kind, body FROM events WHERE cursor > ? ORDER BY cursor LIMIT ?').all(after, limit)) as
    { cursor: number; key: string; lane: JournalLane; kind: JournalKind; body: string }[];
  const out: JournalEvent[] = [];
  let bytes = 0;
  for (const r of rows) {
    bytes += Buffer.byteLength(r.body);
    if (out.length && bytes > limits.transaction_bytes) break;
    out.push({ cursor: r.cursor, key: r.key, lane: r.lane, kind: r.kind, payload: JSON.parse(r.body) });
  }
  return out;
}

function consumerAck(consumer: string, cursor: number): void {
  if (typeof consumer !== 'string' || !consumer || consumer.length > 128) refuse('decode_error');
  checkCount(cursor);
  const last = (db.prepare('SELECT COALESCE(MAX(cursor), 0) AS n FROM events').get() as { n: number }).n;
  if (cursor > last) refuse('decode_error');
  const known = db.prepare('SELECT cursor FROM consumers WHERE consumer = ?').get(consumer);
  if (!known && (db.prepare('SELECT COUNT(*) AS n FROM consumers').get() as { n: number }).n >= MAX_CONSUMERS) refuse('queue_full');
  db.prepare('INSERT INTO consumers(consumer, cursor) VALUES (?, ?) ON CONFLICT(consumer) DO UPDATE SET cursor = MAX(cursor, excluded.cursor)').run(consumer, cursor);
}

function operation(c: JournalOperation): unknown {
  switch (c.op) {
    case 'commit': return commit(c.records);
    case 'snapshot': return snapshot(c.key, c.lane, c.expected_revision, c.payload);
    case 'read_snapshot': {
      const row = snapshotByKey.get(checkKey(c.key)) as { lane: JournalLane; revision: number; body: string } | undefined;
      return row ? { key: c.key, lane: row.lane, revision: row.revision, payload: JSON.parse(row.body) } satisfies JournalSnapshot : null;
    }
    case 'record': {
      const row = byKey.get(checkKey(c.key)) as { cursor: number; lane: JournalLane; kind: JournalKind; body: string } | undefined;
      return row ? { cursor: row.cursor, key: c.key, lane: row.lane, kind: row.kind, payload: JSON.parse(row.body) } satisfies JournalEvent : null;
    }
    case 'replay': return replay(c.after, c.limit, c.kinds);
    case 'consumer_ack': consumerAck(c.consumer, c.cursor); return null;
    case 'consumer_cursor': {
      if (typeof c.consumer !== 'string' || !c.consumer) refuse('decode_error');
      return (db.prepare('SELECT cursor FROM consumers WHERE consumer = ?').get(c.consumer) as { cursor: number } | undefined)?.cursor ?? 0;
    }
    case 'close': db.pragma('wal_checkpoint(TRUNCATE)'); db.close(); return null;
    default: return refuse('decode_error');
  }
}

port.on('message', (m: JournalRequest) => {
  let value: unknown;
  try { value = operation(m.command); }
  catch (error) {
    if (error instanceof Refusal) { port.postMessage({ id: m.id, ok: false, error: error.message }); return; }
    port.postMessage({ fatal: 'journal_unavailable' });
    process.exit(1);
  }
  port.postMessage({ id: m.id, ok: true, value });
  if (m.command.op === 'close') port.close();
});
port.postMessage({ ready: true });
