// Call-scoped card metadata: bounded in memory, durable in the call folder for old-ID lookups and engine recovery.
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

export type LiveCard = Record<string, unknown> & { hint_id: string; shown_at: number };
export type CallState = 'active' | 'interrupted' | 'closed';
export type VisibleCardPage = { cards: LiveCard[]; total: number; offset: number; nextOffset: number | null };
export type ValuePage = { entries: [string, unknown][]; total: number; offset: number; nextOffset: number | null };

const TERMINAL_STATES = "'withdrawn','dismissed','failed','confirmed','no_t1'";

export class LiveCardCache {
  private db: Database.Database | null = null;
  // the card upsert, prepared once per database, and when the files were last made
  // owner-only (not on every write)
  private upsert: { db: Database.Database; stmt: Database.Statement } | null = null; private securedAt = 0;
  private file: string;
  private resident = new Map<string, LiveCard>();
  private readonly activeCallId: string;
  private readonly residentLimit: number;
  private readonly residentValues = new Map<string, unknown>();
  private readonly localClaims = new Map<string, true>();
  private readonly essentialFallbackClaims = new Map<string, true>();
  private closed = false;
  degraded = false;
  lastError = '';
  readonly counters = { reads: 0, cacheHits: 0, diskReads: 0, writes: 0, evictions: 0, misses: 0, storageFailures: 0, markerClaims: 0 };

  constructor(file: string, callId: string, residentLimit = 128) {
    if (!callId.trim()) throw new Error('A non-empty call namespace is required.');
    if (!Number.isInteger(residentLimit) || residentLimit < 1 || residentLimit > 2048) throw new Error('residentLimit must be an integer from 1 to 2048.');
    this.file = file;
    this.activeCallId = callId;
    this.residentLimit = residentLimit;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // Pre-create with restrictive permissions, then enforce them on existing files and SQLite sidecars.
      const fd = fs.openSync(file, 'a', 0o600);
      fs.closeSync(fd);
      fs.chmodSync(file, 0o600);
      const db = new Database(file);
      this.db = db;
      db.pragma('journal_mode = WAL');
      db.pragma('busy_timeout = 2000');
      db.pragma('foreign_keys = ON');
      db.exec(`CREATE TABLE IF NOT EXISTS call_namespaces (
          call_id TEXT PRIMARY KEY,
          state TEXT NOT NULL CHECK (state IN ('active', 'interrupted', 'closed')),
          opened_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          closed_at INTEGER
        );
        CREATE TABLE IF NOT EXISTS card_metadata (
          call_id TEXT NOT NULL,
          hint_id TEXT NOT NULL,
          payload TEXT NOT NULL,
          shown_at INTEGER NOT NULL,
          state TEXT NOT NULL,
          persist INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (call_id, hint_id),
          FOREIGN KEY (call_id) REFERENCES call_namespaces(call_id)
        );
        CREATE TABLE IF NOT EXISTS one_shot_markers (
          call_id TEXT NOT NULL,
          hint_id TEXT NOT NULL,
          marker TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (call_id, hint_id, marker),
          FOREIGN KEY (call_id) REFERENCES call_namespaces(call_id)
        );
        CREATE TABLE IF NOT EXISTS call_values (
          call_id TEXT NOT NULL,
          key TEXT NOT NULL,
          value TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (call_id, key),
          FOREIGN KEY (call_id) REFERENCES call_namespaces(call_id)
        );
        CREATE TABLE IF NOT EXISTS call_turns (
          call_id TEXT NOT NULL,
          seg_id TEXT NOT NULL,
          person TEXT NOT NULL,
          start_ms REAL NOT NULL,
          end_ms REAL NOT NULL,
          words INTEGER NOT NULL,
          act TEXT,
          addressee TEXT,
          interrupted INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY(call_id, seg_id),
          FOREIGN KEY (call_id) REFERENCES call_namespaces(call_id)
        );
        CREATE INDEX IF NOT EXISTS call_turns_person ON call_turns(call_id, person, start_ms);
        CREATE INDEX IF NOT EXISTS call_turns_end_person ON call_turns(call_id, end_ms, person);
        CREATE INDEX IF NOT EXISTS call_values_recent ON call_values(call_id, updated_at DESC);
        CREATE INDEX IF NOT EXISTS card_metadata_recent ON card_metadata(call_id, shown_at DESC);
        CREATE INDEX IF NOT EXISTS card_metadata_visible ON card_metadata(call_id, state, persist, shown_at DESC);
        CREATE INDEX IF NOT EXISTS card_metadata_priority ON card_metadata(call_id, persist, state, shown_at DESC);`);
      const now = Date.now();
      db.prepare(`INSERT INTO call_namespaces(call_id,state,opened_at,updated_at,closed_at)
        VALUES(?, 'active', ?, ?, NULL)
        ON CONFLICT(call_id) DO UPDATE SET state='active', updated_at=excluded.updated_at, closed_at=NULL`).run(callId, now, now);
      this.secureFiles(true); this.securedAt = 0;   // the first write creates the journal files: they are made owner-only then too
    } catch (error) {
      this.fail(error);
      try { this.db?.close(); } catch { /* best effort */ }
      this.db = null;
    }
  }

  get callId(): string { return this.activeCallId; }
  get residentSize(): number { return this.resident.size; }

  private fail(error: unknown): void {
    this.degraded = true;
    this.counters.storageFailures++;
    this.lastError = String((error as Error)?.message ?? error).slice(0, 200);
  }

  private secureFiles(force = false): void {
    if (!force && Date.now() - this.securedAt < 30_000) return;
    this.securedAt = Date.now();
    for (const file of [this.file, `${this.file}-wal`, `${this.file}-shm`]) {
      try { if (fs.existsSync(file)) fs.chmodSync(file, 0o600); } catch (error) { this.fail(error); }
    }
  }

  private touch(id: string, card: LiveCard): LiveCard {
    this.resident.delete(id);
    this.resident.set(id, card);
    while (this.resident.size > this.residentLimit) {
      const oldest = this.resident.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.resident.delete(oldest);
      this.counters.evictions++;
    }
    return card;
  }

  private touchValue(key: string, value: unknown): unknown {
    this.residentValues.delete(key);
    this.residentValues.set(key, value);
    while (this.residentValues.size > this.residentLimit * 4) this.residentValues.delete(this.residentValues.keys().next().value as string);
    return value;
  }

  private persist(card: LiveCard): boolean {
    if (!this.db || this.closed) return false;
    try {
      const now = Date.now();
      if (this.upsert?.db !== this.db) this.upsert = { db: this.db, stmt: this.db.prepare(`INSERT INTO card_metadata(call_id,hint_id,payload,shown_at,state,persist,updated_at)
        VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(call_id,hint_id) DO UPDATE SET payload=excluded.payload, shown_at=excluded.shown_at,
        state=excluded.state, persist=excluded.persist, updated_at=excluded.updated_at`) };
      this.upsert.stmt.run(this.activeCallId, card.hint_id, JSON.stringify(card), card.shown_at,
          String(card.state ?? 'unchecked'), card.persist === true ? 1 : 0, now);
      this.counters.writes++;
      this.secureFiles();
      return true;
    } catch (error) { this.fail(error); return false; }
  }

  put(card: LiveCard): LiveCard {
    if (this.closed) return card;
    const id = String(card.hint_id ?? '');
    if (!id) throw new Error('Card metadata requires hint_id.');
    const normalized = { ...card, hint_id: id, shown_at: Number.isFinite(card.shown_at) ? card.shown_at : Date.now() };
    this.persist(normalized);
    return this.touch(id, normalized);
  }

  get(idValue: string): LiveCard | null {
    if (this.closed) return null;
    const id = String(idValue);
    this.counters.reads++;
    const resident = this.resident.get(id);
    if (resident) { this.counters.cacheHits++; return this.touch(id, resident); }
    if (!this.db) { this.counters.misses++; return null; }
    try {
      const row = this.db.prepare('SELECT payload FROM card_metadata WHERE call_id=? AND hint_id=?').get(this.activeCallId, id) as { payload?: string } | undefined;
      if (!row?.payload) { this.counters.misses++; return null; }
      const parsed = JSON.parse(row.payload) as LiveCard;
      this.counters.diskReads++;
      return this.touch(id, parsed);
    } catch (error) { this.fail(error); this.counters.misses++; return null; }
  }

  question(id: string): string {
    const value = this.get(id)?.question;
    return typeof value === 'string' ? value : '';
  }

  updateField(id: string, field: string, value: unknown): LiveCard | null {
    if (this.closed || !field || ['hint_id', 'shown_at'].includes(field)) return null;
    const current = this.get(id);
    if (!current) return null;
    const next = { ...current, [field]: value } as LiveCard;
    this.persist(next);
    return this.touch(id, next);
  }

  /** Read a durable one-shot marker. Markers are never model-visible card fields. */
  getMarker(idValue: string, markerValue: string): boolean {
    if (this.closed || !markerValue) return false;
    const key = `${String(idValue)}\0${markerValue}`;
    if (this.localClaims.has(key) || this.essentialFallbackClaims.has(key)) return true;
    if (!this.db) return false;
    try {
      const found = this.db.prepare('SELECT 1 FROM one_shot_markers WHERE call_id=? AND hint_id=? AND marker=?')
        .get(this.activeCallId, String(idValue), markerValue);
      return !!found;
    } catch (error) { this.fail(error); return false; }
  }

  /** Atomically claim one-shot work; storage failure fails closed so optional paid work is not duplicated. */
  markOnce(idValue: string, markerValue: string): boolean {
    if (this.closed || !this.db || !markerValue) return false;
    try {
      const result = this.db.prepare('INSERT OR IGNORE INTO one_shot_markers(call_id,hint_id,marker,created_at) VALUES(?,?,?,?)')
        .run(this.activeCallId, String(idValue), markerValue, Date.now());
      this.counters.markerClaims += Number(result.changes === 1);
      this.secureFiles();
      if (result.changes === 1) this.rememberClaim(this.localClaims, `${String(idValue)}\0${markerValue}`);
      return result.changes === 1;
    } catch (error) { this.fail(error); return false; }
  }

  private rememberClaim(target: Map<string, true>, key: string): void {
    target.delete(key); target.set(key, true);
    while (target.size > this.residentLimit * 8) target.delete(target.keys().next().value as string);
  }

  /** Essential answer publication can proceed on bounded process-local state if storage is unavailable. */
  claimEssentialOnce(idValue: string, markerValue: string): boolean {
    if (this.closed || !markerValue) return false;
    const key = `${String(idValue)}\0${markerValue}`;
    if (this.getMarker(idValue, markerValue)) return false;
    if (!this.degraded && this.markOnce(idValue, markerValue)) return true;
    if (this.essentialFallbackClaims.has(key)) return false;
    this.rememberClaim(this.essentialFallbackClaims, key);
    return true;
  }

  getValue<T = unknown>(keyValue: string): T | null {
    if (this.closed || !keyValue) return null;
    const key = String(keyValue);
    if (this.residentValues.has(key)) {
      const value = this.residentValues.get(key) as T;
      this.touchValue(key, value); return value;
    }
    if (!this.db) return null;
    try {
      const row = this.db.prepare('SELECT value FROM call_values WHERE call_id=? AND key=?').get(this.activeCallId, key) as { value?: string } | undefined;
      if (!row?.value) return null;
      return this.touchValue(key, JSON.parse(row.value)) as T;
    } catch (error) { this.fail(error); return null; }
  }

  setValue(keyValue: string, value: unknown): boolean {
    if (this.closed || !keyValue) return false;
    const key = String(keyValue);
    this.touchValue(key, value);
    if (!this.db) return false;
    try {
      this.db.prepare(`INSERT INTO call_values(call_id,key,value,updated_at) VALUES(?,?,?,?)
        ON CONFLICT(call_id,key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`)
        .run(this.activeCallId, key, JSON.stringify(value), Date.now());
      this.secureFiles();
      return true;
    } catch (error) { this.fail(error); return false; }
  }

  deleteValue(keyValue: string): boolean {
    const key = String(keyValue); this.residentValues.delete(key);
    if (this.closed || !this.db) return false;
    try { this.db.prepare('DELETE FROM call_values WHERE call_id=? AND key=?').run(this.activeCallId, key); return true; }
    catch (error) { this.fail(error); return false; }
  }

  /** Exact durable turn lookup; old turns remain available after the bounded in-memory window evicts them. */
  getTurn(segId: string): { seg_id: string; label: string; person: string; start_ms: number; end_ms: number; words: number; act?: string; addressee?: string | null; interrupted?: boolean } | null {
    if (this.closed || !this.db) return null;
    try {
      const row = this.db.prepare('SELECT seg_id,person,start_ms,end_ms,words,act,addressee,interrupted FROM call_turns WHERE call_id=? AND seg_id=?')
        .get(this.activeCallId, String(segId)) as { seg_id: string; person: string; start_ms: number; end_ms: number; words: number; act: string | null; addressee: string | null; interrupted: number } | undefined;
      return row ? { seg_id: row.seg_id, label: row.person, person: row.person, start_ms: row.start_ms, end_ms: row.end_ms, words: row.words,
        ...(row.act ? { act: row.act } : {}), addressee: row.addressee, interrupted: row.interrupted === 1 } : null;
    } catch (error) { this.fail(error); return null; }
  }

  putTurn(turn: { seg_id: string; person: string; start_ms: number; end_ms: number; words: number; act?: string; addressee?: string | null; interrupted?: boolean }): boolean {
    if (this.closed || !this.db || !turn.seg_id || !turn.person) return false;
    try {
      this.db.prepare(`INSERT INTO call_turns(call_id,seg_id,person,start_ms,end_ms,words,act,addressee,interrupted)
        VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(call_id,seg_id) DO UPDATE SET person=excluded.person,start_ms=excluded.start_ms,
        end_ms=excluded.end_ms,words=excluded.words,act=COALESCE(excluded.act,call_turns.act),
        addressee=COALESCE(excluded.addressee,call_turns.addressee),interrupted=excluded.interrupted`)
        .run(this.activeCallId, turn.seg_id, turn.person, turn.start_ms, turn.end_ms, turn.words, turn.act ?? null, turn.addressee ?? null, turn.interrupted ? 1 : 0);
      return true;
    } catch (error) { this.fail(error); return false; }
  }

  updateTurn(segId: string, patch: { person?: string; act?: string; addressee?: string | null }): boolean {
    if (this.closed || !this.db) return false;
    try {
      const current = this.getTurn(segId); if (!current) return false;
      this.db.prepare('UPDATE call_turns SET person=?,act=?,addressee=? WHERE call_id=? AND seg_id=?')
        .run(patch.person ?? current.person, patch.act ?? current.act ?? null,
          patch.addressee === undefined ? current.addressee ?? null : patch.addressee,
          this.activeCallId, String(segId));
      return true;
    } catch (error) { this.fail(error); return false; }
  }

  turnLabelPage(exclude: string[] = [], limit = 64, offset = 0): { labels: string[]; total: number; offset: number; nextOffset: number | null } {
    if (!Number.isInteger(limit) || limit < 1 || limit > 128 || !Number.isInteger(offset) || offset < 0) throw new Error('turnLabelPage requires limit 1–128 and non-negative offset.');
    if (this.closed || !this.db) return { labels: [], total: 0, offset, nextOffset: null };
    try {
      const where = exclude.length ? ` AND person NOT IN (${exclude.map(() => '?').join(',')})` : '';
      const params = [this.activeCallId, ...exclude];
      const total = Number((this.db.prepare(`SELECT COUNT(DISTINCT person) count FROM call_turns WHERE call_id=?${where}`).get(...params) as { count: number }).count) || 0;
      const rows = this.db.prepare(`SELECT person,MAX(end_ms) latest,MIN(rowid) first_row FROM call_turns WHERE call_id=?${where}
        GROUP BY person ORDER BY latest DESC,first_row LIMIT ? OFFSET ?`).all(...params, limit, offset) as { person: string }[];
      return { labels: rows.map((r) => r.person), total, offset, nextOffset: offset + rows.length < total ? offset + rows.length : null };
    } catch (error) { this.fail(error); return { labels: [], total: 0, offset, nextOffset: null }; }
  }

  styleStats(person: string): { total_ms: number; spoke_ms: number; people: number; min_start: number; max_end: number; n_turns: number; n_words: number; interruptions: number; requests: number; questions: number; objections: number; support: number; agreements: number; return_gap_ms: number | null } | null {
    if (this.closed || !this.db) return null;
    try {
      const row = this.db.prepare(`SELECT COALESCE(SUM(end_ms-start_ms),0) total_ms,
        COALESCE(SUM(CASE WHEN person=? AND words>0 THEN end_ms-start_ms ELSE 0 END),0) spoke_ms,
        COUNT(DISTINCT person) people,COALESCE(MIN(start_ms),0) min_start,COALESCE(MAX(end_ms),0) max_end,
        SUM(CASE WHEN person=? AND words>0 THEN 1 ELSE 0 END) n_turns,
        COALESCE(SUM(CASE WHEN person=? AND words>0 THEN words ELSE 0 END),0) n_words,
        SUM(CASE WHEN person=? AND words>0 AND interrupted=1 THEN 1 ELSE 0 END) interruptions,
        SUM(CASE WHEN person=? AND act='request' AND words>0 THEN 1 ELSE 0 END) requests,
        SUM(CASE WHEN person=? AND act='question' AND words>0 THEN 1 ELSE 0 END) questions,
        SUM(CASE WHEN person=? AND act='objection' AND words>0 THEN 1 ELSE 0 END) objections,
        SUM(CASE WHEN person=? AND act='support' AND words>0 THEN 1 ELSE 0 END) support,
        SUM(CASE WHEN person=? AND act='agreement' AND words>0 THEN 1 ELSE 0 END) agreements
        FROM call_turns WHERE call_id=?`).get(person, person, person, person, person, person, person, person, person, this.activeCallId) as Record<string, number>;
      const gap = this.db.prepare(`WITH gaps AS (
        SELECT MAX(0, mine.start_ms - (SELECT MAX(other.end_ms) FROM call_turns other WHERE other.call_id=mine.call_id AND other.person<>mine.person AND other.end_ms<=mine.start_ms+200)) gap
        FROM call_turns mine WHERE mine.call_id=? AND mine.person=? AND mine.words>0
          AND EXISTS (SELECT 1 FROM call_turns other WHERE other.call_id=mine.call_id AND other.person<>mine.person AND other.end_ms<=mine.start_ms+200)
      ), ranked AS (SELECT gap,ROW_NUMBER() OVER (ORDER BY gap) rn,COUNT(*) OVER () n FROM gaps)
      SELECT gap FROM ranked WHERE rn=CAST(n/2 AS INTEGER)+1`).get(this.activeCallId, person) as { gap?: number } | undefined;
      return { total_ms: Number(row.total_ms) || 0, spoke_ms: Number(row.spoke_ms) || 0, people: Number(row.people) || 0,
        min_start: Number(row.min_start) || 0, max_end: Number(row.max_end) || 0, n_turns: Number(row.n_turns) || 0,
        n_words: Number(row.n_words) || 0, interruptions: Number(row.interruptions) || 0, requests: Number(row.requests) || 0,
        questions: Number(row.questions) || 0, objections: Number(row.objections) || 0, support: Number(row.support) || 0,
        agreements: Number(row.agreements) || 0, return_gap_ms: gap?.gap ?? null };
    } catch (error) { this.fail(error); return null; }
  }

  groupStats(activeLabels: string[] = this.turnLabelPage([], 64).labels): { shares: Record<string, number>; answers: { a: string; b: string; n: number }[]; edges: { a: string; b: string; kind: 'agree' | 'challenge'; n: number }[]; decision_maker: string | null; quiet: string[] } | null {
    if (this.closed || !this.db) return null;
    try {
      const activePeople = [...new Set(activeLabels.filter((p) => p && p !== 'remote'))].slice(0, 64);
      if (!activePeople.length) return { shares: {}, answers: [], edges: [], decision_maker: null, quiet: [] };
      const inList = activePeople.map(() => '?').join(','); const baseParams = [this.activeCallId, ...activePeople];
      const sharesRows = this.db.prepare(`SELECT person, SUM(end_ms-start_ms) spoke,MIN(rowid) first_row FROM call_turns WHERE call_id=? AND person IN (${inList}) GROUP BY person ORDER BY first_row`).all(...baseParams) as { person: string; spoke: number; first_row: number }[];
      const total = sharesRows.reduce((s, r) => s + Number(r.spoke), 0) || 1;
      const shares = Object.fromEntries(sharesRows.map((r) => [r.person, +(Number(r.spoke) / total).toFixed(3)]));
      const ordered = `WITH ordered AS (SELECT person,act,addressee,LAG(person) OVER (ORDER BY rowid) prev FROM call_turns WHERE call_id=? AND person IN (${inList}))`;
      const answers = this.db.prepare(`${ordered} SELECT person a,prev b,COUNT(*) n FROM ordered WHERE prev IS NOT NULL AND prev<>person GROUP BY person,prev ORDER BY person,prev`).all(...baseParams) as { a: string; b: string; n: number }[];
      const edges = this.db.prepare(`${ordered} SELECT person a,COALESCE(addressee,prev) b,CASE WHEN act='objection' THEN 'challenge' ELSE 'agree' END kind,COUNT(*) n FROM ordered
        WHERE COALESCE(addressee,prev) IS NOT NULL AND COALESCE(addressee,prev)<>person AND act IN ('agreement','support','objection') GROUP BY person,b,kind ORDER BY person,b,kind`)
        .all(...baseParams) as { a: string; b: string; kind: 'agree' | 'challenge'; n: number }[];
      const req = this.db.prepare(`SELECT person,COUNT(*) n FROM call_turns WHERE call_id=? AND person IN (${inList}) AND act='request' GROUP BY person`).all(...baseParams) as { person: string; n: number }[];
      const scores = new Map<string, number>(); for (const r of req) scores.set(r.person, Number(r.n));
      for (const e of edges) if (e.kind === 'agree') scores.set(e.b, (scores.get(e.b) ?? 0) + Number(e.n));
      const labels = sharesRows.map((r) => r.person);
      const decision_maker = labels.slice().sort((a, b) => (scores.get(b) ?? 0) - (scores.get(a) ?? 0))[0] ?? null;
      return { shares, answers, edges, decision_maker: decision_maker && (scores.get(decision_maker) ?? 0) > 0 ? decision_maker : null,
        quiet: labels.filter((p) => (shares[p] ?? 0) < 0.5 / (labels.length || 1)) };
    } catch (error) { this.fail(error); return null; }
  }

  /** Small active-context scan only; older values remain pageable and individually retrievable. */
  listValues(prefix: string, limit = 128, offset = 0): ValuePage {
    if (!Number.isInteger(limit) || limit < 1 || limit > 2048 || !Number.isInteger(offset) || offset < 0) throw new Error('listValues requires limit 1–2048 and a non-negative offset.');
    if (this.closed) return { entries: [], total: 0, offset, nextOffset: null };
    if (!this.db) {
      const all = [...this.residentValues].filter(([key]) => key.startsWith(prefix));
      const entries = all.slice(offset, offset + limit);
      return { entries, total: all.length, offset, nextOffset: offset + entries.length < all.length ? offset + entries.length : null };
    }
    try {
      const total = Number((this.db.prepare('SELECT COUNT(*) AS count FROM call_values WHERE call_id=? AND substr(key,1,length(?))=?').get(this.activeCallId, prefix, prefix) as { count: number }).count) || 0;
      const rows = this.db.prepare('SELECT key,value FROM call_values WHERE call_id=? AND substr(key,1,length(?))=? ORDER BY updated_at DESC,key LIMIT ? OFFSET ?')
        .all(this.activeCallId, prefix, prefix, limit, offset) as { key: string; value: string }[];
      const entries = rows.flatMap((row) => { try { return [[row.key, this.touchValue(row.key, JSON.parse(row.value))] as [string, unknown]]; } catch (error) { this.fail(error); return []; } });
      const nextOffset = offset + rows.length < total ? offset + rows.length : null;
      return { entries, total, offset, nextOffset };
    } catch (error) { this.fail(error); return { entries: [], total: 0, offset, nextOffset: null }; }
  }

  /** Bounded page: unresolved and pinned cards first; old rows remain durable and directly retrievable by ID. */
  visiblePage(now = Date.now(), horizonMs = 60_000, limit = 256, offset = 0): VisibleCardPage {
    if (!Number.isInteger(limit) || limit < 1 || limit > 2048) throw new Error('visiblePage limit must be 1–2048.');
    if (!Number.isInteger(offset) || offset < 0) throw new Error('visiblePage offset must be a non-negative integer.');
    if (this.closed) return { cards: [], total: 0, offset, nextOffset: null };
    if (!this.db) {
      const cards = [...this.resident.values()].filter((card) => !['withdrawn', 'dismissed'].includes(String(card.state)))
        .sort((a, b) => Number(b.persist === true) - Number(a.persist === true) || Number(b.shown_at) - Number(a.shown_at));
      const slice = cards.slice(offset, offset + limit);
      return { cards: slice, total: cards.length, offset, nextOffset: offset + slice.length < cards.length ? offset + slice.length : null };
    }
    try {
      const totalRow = this.db.prepare("SELECT COUNT(*) AS count FROM card_metadata WHERE call_id=? AND state NOT IN ('withdrawn','dismissed')").get(this.activeCallId) as { count: number };
      const rows = this.db.prepare(`SELECT hint_id,payload FROM card_metadata WHERE call_id=? AND state NOT IN ('withdrawn','dismissed')
        ORDER BY CASE WHEN persist=1 THEN 0 WHEN state NOT IN (${TERMINAL_STATES}) THEN 1
          WHEN shown_at>=? THEN 2 ELSE 3 END, shown_at DESC, hint_id ASC LIMIT ? OFFSET ?`)
        .all(this.activeCallId, now - Math.max(0, horizonMs), limit, offset) as { hint_id: string; payload: string }[];
      const cards = rows.flatMap((row) => {
        try { return [JSON.parse(row.payload) as LiveCard]; }
        catch (error) { this.fail(error); return []; }
      });
      for (const card of cards) this.touch(card.hint_id, card);
      const total = Number(totalRow.count) || 0;
      const nextOffset = offset + rows.length < total ? offset + rows.length : null;
      return { cards, total, offset, nextOffset };
    } catch (error) {
      this.fail(error);
      const cards = [...this.resident.values()].filter((card) => !['withdrawn', 'dismissed'].includes(String(card.state)));
      return { cards: cards.slice(offset, offset + limit), total: cards.length, offset, nextOffset: offset + limit < cards.length ? offset + limit : null };
    }
  }

  /** Compatibility helper for one bounded snapshot. Use visiblePage when callers need the continuation signal. */
  recentVisible(now = Date.now(), horizonMs = 60_000, limit = 256): LiveCard[] {
    return this.visiblePage(now, horizonMs, limit).cards;
  }

  state(next: CallState): void {
    if (this.closed || !this.db) return;
    try {
      const now = Date.now();
      this.db.prepare('UPDATE call_namespaces SET state=?,updated_at=?,closed_at=? WHERE call_id=?')
        .run(next, now, next === 'closed' ? now : null, this.activeCallId);
      this.secureFiles(true);
    } catch (error) { this.fail(error); }
  }

  /** Close this process's handles. `interrupted` preserves a resumable live call; neither state deletes rows. */
  close(next: Exclude<CallState, 'active'> = 'interrupted'): void {
    if (this.closed) return;
    this.state(next);
    this.closed = true;
    this.resident.clear();
    this.residentValues.clear(); this.localClaims.clear(); this.essentialFallbackClaims.clear();
    try { this.db?.close(); } catch (error) { this.fail(error); }
    this.db = null;
  }
}
