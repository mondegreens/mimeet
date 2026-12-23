// people.sqlite: the source of truth for profiles; `.md` views are generated (temp + rename).
// Two Macs: every change goes through write(), which applies it here and appends it to this
// Mac's log; opening the store replays the other Mac's new lines. A replay rebuilds the store from all logs in one order,
// so both Macs end with the same people, notes and links. Notes, preferences and open loops carry a global id (gid), so an
// Undo on either Mac takes back the same row; the same person made on both Macs (one email, or one name and org) becomes
// one: the newer record merges into the older. Guard: a store is never rebuilt from logs that miss a change it already
// has (a log deleted or cut short): it keeps what it has and says so in people_meta.sync_problem.
import Database from 'better-sqlite3';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { uuidv7 } from '../clock/host.ts';
import { PeopleLog, type Op } from './log.ts';

/** Folded key for names, orgs and identities: NFKC, lower case by the JS rules (Cyrillic and accents included), single spaces.
 *  SQLite's lower() and LIKE fold ASCII only, so every name comparison uses this key, computed here, on both sides. */
export const fold = (s: string): string => s.normalize('NFKC').toLocaleLowerCase('en-US').replace(/\s+/g, ' ').trim();
/** The name_org identity value: JSON of the two parts, so "a|b" + "c" and "a" + "b|c" never collide. */
export const nameOrgKey = (name: string, org: string): string => fold(JSON.stringify([fold(name), fold(org)]));

type A = Record<string, unknown>;
const S = (v: unknown): string => (v === undefined || v === null ? '' : String(v));
const N = (v: unknown): string | null => (v === undefined || v === null ? null : String(v));
/** The tables a replay rebuilds (everything about people; nothing else lives in this file). */
const DATA = ['person', 'identity', 'note', 'call', 'participant', 'evidence', 'style_point', 'style_label', 'pref', 'open_loop'] as const;
const GID_TABLES = ['note', 'pref', 'open_loop'] as const;
/** The start of time for rows that were in the store before the log existed: they replay before anything logged since. */
const GENESIS_AT = '1970-01-01T00:00:00.000Z';

export class PeopleStore {
  readonly db: Database.Database; readonly viewsDir: string; readonly log: PeopleLog | null;
  private buffer: Op[] | null = null; private maxBefore = '';
  private stmts = new Map<string, Database.Statement>();
  /** One compiled statement per SQL text (a confirm of thousands of people runs the same few thousands of times). */
  private st(sql: string): Database.Statement { let x = this.stmts.get(sql); if (!x) { x = this.db.prepare(sql); this.stmts.set(sql, x); } return x; }
  constructor(file: string, viewsDir: string, opts: { log?: boolean } = {}) {
    this.viewsDir = viewsDir; fs.mkdirSync(viewsDir, { recursive: true });
    this.db = new Database(file);
    this.db.pragma('journal_mode = WAL'); this.db.pragma('synchronous = FULL'); this.db.pragma('fullfsync = ON'); this.db.pragma('busy_timeout = 2000');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS person(id TEXT PRIMARY KEY, display_name TEXT, org TEXT, role TEXT, created_at TEXT, updated_at TEXT);
      CREATE TABLE IF NOT EXISTS identity(person_id TEXT, kind TEXT CHECK(kind IN ('email','name_org','alias')), value TEXT, confirmed INTEGER, first_call TEXT, UNIQUE(kind, value));
      CREATE TABLE IF NOT EXISTS note(id INTEGER PRIMARY KEY, person_id TEXT, text TEXT, source TEXT CHECK(source IN ('dictation','click','after_call')), created_at TEXT);
      CREATE TABLE IF NOT EXISTS call(id TEXT PRIMARY KEY, started_at TEXT, app TEXT, slug TEXT, health TEXT);
      CREATE TABLE IF NOT EXISTS participant(call_id TEXT, person_id TEXT, vendor_labels TEXT, link TEXT CHECK(link IN ('linked','unlinked','confirmed')));
      CREATE TABLE IF NOT EXISTS evidence(id INTEGER PRIMARY KEY, call_id TEXT, person_id TEXT, session_id TEXT, vendor_label TEXT, seg_id TEXT, feature TEXT, value REAL, quarantined INTEGER);
      CREATE TABLE IF NOT EXISTS style_point(call_id TEXT, person_id TEXT, pace REAL, stance REAL, n_turns INTEGER, n_words INTEGER, confidence TEXT);
      CREATE TABLE IF NOT EXISTS style_label(person_id TEXT, label TEXT, confidence TEXT, source TEXT CHECK(source IN ('computed','confirmed','wrong')), at TEXT);
      CREATE TABLE IF NOT EXISTS pref(person_id TEXT, kind TEXT CHECK(kind IN ('priority','stressor','format')), text TEXT, call_id TEXT, weight REAL);
      CREATE TABLE IF NOT EXISTS open_loop(id INTEGER PRIMARY KEY, person_id TEXT, call_id TEXT, kind TEXT, text TEXT, due TEXT, closed_at TEXT);
      CREATE TABLE IF NOT EXISTS applied_op(id TEXT PRIMARY KEY, at TEXT);
      CREATE TABLE IF NOT EXISTS merged(from_id TEXT PRIMARY KEY, to_id TEXT);
      CREATE TABLE IF NOT EXISTS tombstone(gid TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS people_meta(k TEXT PRIMARY KEY, v TEXT);`);
    // folded keys and global ids (added to databases made before them; keys filled for the rows already there)
    const addCols = (t: string, cs: string[]) => { const have = (this.db.pragma(`table_info(${t})`) as { name: string }[]).map((c) => c.name);
      for (const c of cs) if (!have.includes(c)) { try { this.db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} TEXT`); } catch (e) { if (!/duplicate column/i.test(String((e as Error).message))) throw e; } } };
    addCols('person', ['name_key', 'org_key']); for (const t of GID_TABLES) addCols(t, ['gid']);
    const old = this.db.prepare('SELECT id, display_name, org FROM person WHERE name_key IS NULL OR org_key IS NULL').all() as { id: string; display_name: string; org: string }[];
    if (old.length) this.db.transaction(() => { const u = this.db.prepare('UPDATE person SET name_key = ?, org_key = ? WHERE id = ?'); for (const r of old) u.run(fold(r.display_name ?? ''), fold(r.org ?? ''), r.id); })();
    // indexes: after confirm looks a person up per proposal and links it per call, so none of these may scan the table
    this.db.exec(`CREATE INDEX IF NOT EXISTS person_name_key ON person(name_key);
      CREATE INDEX IF NOT EXISTS participant_call_person ON participant(call_id, person_id);
      CREATE INDEX IF NOT EXISTS participant_person ON participant(person_id);
      CREATE INDEX IF NOT EXISTS note_person ON note(person_id);
      CREATE INDEX IF NOT EXISTS open_loop_person ON open_loop(person_id);
      ${GID_TABLES.map((t) => `CREATE UNIQUE INDEX IF NOT EXISTS ${t}_gid ON ${t}(gid);`).join('\n')}`);
    this.log = opts.log === false || process.env.MC_PEOPLE_LOG === '0' ? null : new PeopleLog(path.join(path.dirname(file), 'people-log'));
    if (this.log) { this.genesis(); this.sync(); }
  }
  now(): string { return new Date().toISOString(); }

  // ---- reads ----
  /** Everyone the person has met, for reading names in a sentence (a person with several orgs appears once per org). */
  everyone(): { name: string; org: string; role: string }[] { return (this.db.prepare('SELECT display_name AS name, org, role FROM person').all() as { name: string; org: string | null; role: string | null }[]).map((p) => ({ name: p.name, org: p.org ?? '', role: p.role ?? '' })); }
  personExists(id: string): boolean { return !!this.db.prepare('SELECT 1 FROM person WHERE id = ?').get(this.pid(id)); }
  /** A person by exact folded display name (first created wins). */
  findByName(name: string): string | null { return (this.db.prepare('SELECT id FROM person WHERE name_key = ? ORDER BY created_at LIMIT 1').get(fold(name)) as { id: string } | undefined)?.id ?? null; }
  /** A person by name and org: the JSON identity, then the old `name|org` identity (only when neither part holds a "|", where it is unambiguous). */
  findByNameOrg(name: string, org: string): string | null {
    return this.findByIdentity(nameOrgKey(name, org)) ?? (name.includes('|') || org.includes('|') ? null : this.findByIdentity(`${name}|${org}`));
  }
  /** Candidates whose folded name (and org) contain the folded text. */
  resolve(name: string, org?: string): unknown[] {
    return this.db.prepare(`SELECT p.id, p.display_name, p.org, (SELECT COUNT(*) FROM note n WHERE n.person_id = p.id) AS notes, (SELECT COUNT(*) FROM participant c WHERE c.person_id = p.id) AS calls
      FROM person p WHERE instr(p.name_key, ?) > 0 ${org ? 'AND instr(p.org_key, ?) > 0' : ''} ORDER BY calls DESC LIMIT 10`).all(...[fold(name), ...(org ? [fold(org)] : [])]);
  }
  findByIdentity(value: string): string | null {
    return (this.db.prepare('SELECT person_id FROM identity WHERE value = ?').get(fold(value)) as { person_id: string } | undefined)?.person_id ?? null;
  }
  stylePoints(person_id: string): { call_id: string; pace: number; stance: number; n_turns: number; confidence: string }[] {
    return this.db.prepare('SELECT sp.call_id, pace, stance, n_turns, confidence FROM style_point sp JOIN call c ON c.id = sp.call_id WHERE person_id = ? ORDER BY c.started_at').all(person_id) as never;
  }
  labels(person_id: string): { label: string; source: string; at: string }[] { return this.db.prepare('SELECT label, source, at FROM style_label WHERE person_id = ? ORDER BY at').all(person_id) as never; }

  // ---- writes: each one is a logged change ----
  upsertPerson(id: string, display_name: string, org = '', role = ''): void { this.write('person', { id, display_name, org, role }); }
  addIdentity(person_id: string, kind: 'email' | 'name_org' | 'alias', value: string, confirmed: boolean, call?: string): void { this.write('identity', { person_id, kind, value: fold(value), confirmed, call: call ?? null }); }
  addNote(person_id: string, text: string, source: 'dictation' | 'click' | 'after_call'): { rowid: number; gid: string } { const gid = uuidv7(); return { rowid: Number(this.write('note', { person_id, text, source, gid })), gid }; }
  addCall(id: string, app: string, slug: string): void { this.write('call', { id, app, slug }); }
  setParticipant(call_id: string, person_id: string, labels: string[], link: 'linked' | 'unlinked' | 'confirmed'): void { this.write('participant', { call_id, person_id, labels, link }); }
  /** Quarantine: evidence from a call with any unlinked span is written quarantined until the person confirms identities. */
  addEvidence(e: { call_id: string; person_id: string; session_id: string; vendor_label: string; seg_id: string; feature: string; value: number }): void { this.write('evidence', { ...e }); }
  releaseQuarantine(call_id: string): number { return Number(this.write('release', { call_id })); }
  setLabel(person_id: string, label: string, confidence: string, source: 'computed' | 'confirmed' | 'wrong'): void { this.write('label', { person_id, label, confidence, source }); }
  addLoop(person_id: string, call_id: string, kind: string, text: string, due?: string): { rowid: number; gid: string } { const gid = uuidv7(); return { rowid: Number(this.write('loop', { person_id, call_id, kind, text, due: due ?? null, gid })), gid }; }
  addPref(person_id: string, kind: 'priority' | 'stressor' | 'format', text: string, call_id: string, weight = 1): { rowid: number; gid: string } { const gid = uuidv7(); return { rowid: Number(this.write('pref', { person_id, kind, text, call_id, weight, gid })), gid }; }
  /** Takes back one note, preference or open loop by its global id, on this Mac and (through the log) on the other. */
  deleteRow(table: 'note' | 'pref' | 'open_loop', gid: string): number { return Number(this.write('delete', { table, gid })); }
  /** A row's global id from its local row number (rows saved before global ids: their gid is given at the first open). */
  gidOf(table: 'note' | 'pref' | 'open_loop', rowid: number, person_id: string): string | null { return (this.db.prepare(`SELECT gid FROM ${table} WHERE rowid = ? AND person_id = ?`).get(rowid, this.pid(person_id)) as { gid: string } | undefined)?.gid ?? null; }

  /** Several writes as one: all applied or none, logged only when the transaction commits. */
  tx<T>(fn: () => T): T {
    const outer = this.buffer === null; if (outer) { this.buffer = []; this.maxBefore = this.lastAt(); }
    try {
      const r = this.db.transaction(fn)();
      if (outer) { const b = this.buffer!; this.buffer = null; this.flush(b, this.maxBefore); }
      return r;
    } catch (e) { if (outer) this.buffer = null; throw e; }
  }

  private write(op: string, a: A): unknown {
    const o: Op = { id: uuidv7(), mac: this.log?.mac ?? '', at: this.now(), op, a };
    if (!this.log) return this.apply(o);
    const before = this.buffer ? '' : this.lastAt();
    let r: unknown;
    const one = () => { r = this.apply(o); this.st('INSERT OR IGNORE INTO applied_op VALUES (?,?)').run(o.id, o.at); };
    if (this.buffer) one(); else this.db.transaction(one)();   // inside tx() the outer transaction already holds both
    if (this.buffer) this.buffer.push(o); else this.flush([o], before);
    return r;
  }
  /** Appends to this Mac's log. If a change applied before these is later in time (the other Mac's clock ahead), the order
   *  applied here is not the replay order: the store is rebuilt at once so both Macs agree. */
  private flush(ops: Op[], maxBefore: string): void {
    if (!this.log || !ops.length) return;
    this.log.append(ops);
    if (maxBefore > ops[0]!.at) this.sync(true);   // something applied before this batch is later in time than it
  }
  private lastAt(): string { return (this.st('SELECT MAX(at) m FROM applied_op').get() as { m: string | null }).m ?? ''; }

  /** Where a person lives now (a record merged into another one answers with the other's id). */
  resolveId(id: string): string { return this.pid(id); }
  /** Where a merged person lives now. */
  private pid(id: unknown): string {
    let x = S(id);
    for (let i = 0; i < 32; i++) { const m = this.st('SELECT to_id FROM merged WHERE from_id = ?').get(x) as { to_id: string } | undefined; if (!m) break; x = m.to_id; }
    return x;
  }
  /** The same person recorded twice (one identity on two records): the newer record moves into the older one. */
  private merge(x: string, y: string): string {
    const a = this.pid(x), b = this.pid(y); if (a === b) return a;
    const row = (id: string) => this.st('SELECT created_at FROM person WHERE id = ?').get(id) as { created_at: string } | undefined;
    const ra = row(a), rb = row(b);
    const [win, lose] = !ra ? [b, a] : !rb ? [a, b] : (ra.created_at < rb.created_at || (ra.created_at === rb.created_at && a < b)) ? [a, b] : [b, a];
    for (const t of ['note', 'pref', 'open_loop', 'participant', 'evidence', 'style_point', 'style_label']) this.st(`UPDATE ${t} SET person_id = ? WHERE person_id = ?`).run(win, lose);
    this.st('UPDATE OR IGNORE identity SET person_id = ? WHERE person_id = ?').run(win, lose);
    this.st('DELETE FROM identity WHERE person_id = ?').run(lose);
    this.st('DELETE FROM participant WHERE rowid NOT IN (SELECT MIN(rowid) FROM participant GROUP BY call_id, person_id)').run();
    this.st('DELETE FROM person WHERE id = ?').run(lose);
    this.st('UPDATE merged SET to_id = ? WHERE to_id = ?').run(win, lose);
    this.st('INSERT OR REPLACE INTO merged VALUES (?,?)').run(lose, win);
    return win;
  }
  /** One change, the same way when it is made here and when it is replayed from a log. */
  private apply(o: Op): unknown {
    const a = o.a, at = S(a.at_override) || o.at;
    const gid = S(a.gid) || `op-${o.id}`;   // never empty: an empty id would collide in the unique index and drop a row
    switch (o.op) {
      case 'person': {
        const id = this.pid(a.id), name = S(a.display_name), org = S(a.org), created = S(a.created_at) || at;
        this.st(`INSERT INTO person(id, display_name, org, role, created_at, updated_at, name_key, org_key) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET display_name=excluded.display_name, org=excluded.org, role=excluded.role, updated_at=excluded.updated_at, name_key=excluded.name_key, org_key=excluded.org_key`)
          .run(id, name, org, S(a.role), created, S(a.updated_at) || at, fold(name), fold(org));
        return null;
      }
      case 'identity': {
        let pid = this.pid(a.person_id);
        const had = this.st('SELECT person_id FROM identity WHERE kind = ? AND value = ?').get(S(a.kind), S(a.value)) as { person_id: string } | undefined;
        if (had && this.pid(had.person_id) !== pid) pid = this.merge(had.person_id, pid);
        this.st('INSERT OR IGNORE INTO identity VALUES (?,?,?,?,?)').run(pid, S(a.kind), S(a.value), a.confirmed ? 1 : 0, N(a.call));
        return null;
      }
      case 'note': {
        if (this.st('SELECT 1 FROM tombstone WHERE gid = ?').get(gid)) return 0;
        return this.st('INSERT OR IGNORE INTO note(person_id, text, source, created_at, gid) VALUES (?,?,?,?,?)').run(this.pid(a.person_id), S(a.text), S(a.source), S(a.created_at) || at, gid).lastInsertRowid;
      }
      case 'call': this.st('INSERT OR IGNORE INTO call VALUES (?,?,?,?,?)').run(S(a.id), S(a.started_at) || at, S(a.app), S(a.slug), S(a.health)); return null;
      case 'participant': {
        const pid = this.pid(a.person_id);
        this.st('DELETE FROM participant WHERE call_id = ? AND person_id = ?').run(S(a.call_id), pid);
        this.st('INSERT INTO participant VALUES (?,?,?,?)').run(S(a.call_id), pid, typeof a.labels === 'string' ? a.labels : JSON.stringify(a.labels ?? []), S(a.link));
        return null;
      }
      case 'evidence': {
        const unlinked = a.quarantined !== undefined ? Number(a.quarantined) > 0 : (this.st("SELECT COUNT(*) n FROM participant WHERE call_id = ? AND link = 'unlinked'").get(S(a.call_id)) as { n: number }).n > 0;
        this.st('INSERT INTO evidence(call_id, person_id, session_id, vendor_label, seg_id, feature, value, quarantined) VALUES (?,?,?,?,?,?,?,?)')
          .run(S(a.call_id), this.pid(a.person_id), S(a.session_id), S(a.vendor_label), S(a.seg_id), S(a.feature), Number(a.value), unlinked ? 1 : 0);
        return null;
      }
      case 'release': return this.st('UPDATE evidence SET quarantined = 0 WHERE call_id = ?').run(S(a.call_id)).changes;
      case 'style_point': this.st('INSERT INTO style_point VALUES (?,?,?,?,?,?,?)').run(S(a.call_id), this.pid(a.person_id), Number(a.pace), Number(a.stance), Number(a.n_turns), Number(a.n_words), S(a.confidence)); return null;
      case 'label': this.st('INSERT INTO style_label VALUES (?,?,?,?,?)').run(this.pid(a.person_id), S(a.label), S(a.confidence), S(a.source), S(a.at) || at); return null;
      case 'loop': {
        if (this.st('SELECT 1 FROM tombstone WHERE gid = ?').get(gid)) return 0;
        return this.st('INSERT OR IGNORE INTO open_loop(person_id, call_id, kind, text, due, closed_at, gid) VALUES (?,?,?,?,?,?,?)').run(this.pid(a.person_id), S(a.call_id), S(a.kind), S(a.text), N(a.due), N(a.closed_at), gid).lastInsertRowid;
      }
      case 'pref': {
        if (this.st('SELECT 1 FROM tombstone WHERE gid = ?').get(gid)) return 0;
        return this.st('INSERT OR IGNORE INTO pref(person_id, kind, text, call_id, weight, gid) VALUES (?,?,?,?,?,?)').run(this.pid(a.person_id), S(a.kind), S(a.text), S(a.call_id), Number(a.weight ?? 1), gid).lastInsertRowid;
      }
      case 'delete': {
        const t = S(a.table); if (!(GID_TABLES as readonly string[]).includes(t) || !S(a.gid)) return 0;
        this.st('INSERT OR IGNORE INTO tombstone VALUES (?)').run(S(a.gid));
        return this.st(`DELETE FROM ${t} WHERE gid = ?`).run(S(a.gid)).changes;
      }
      default: return null;   // a change from a newer copilot on the other Mac: skipped here, kept in its log
    }
  }

  private meta(k: string, v?: string): string | null {
    if (v !== undefined) { this.db.prepare('INSERT OR REPLACE INTO people_meta VALUES (?,?)').run(k, v); return v; }
    return (this.db.prepare('SELECT v FROM people_meta WHERE k = ?').get(k) as { v: string } | undefined)?.v ?? null;
  }
  /** The rows that were here before the log: written once into this Mac's log, so the other Mac gets them too. Their ids
   *  are derived from this Mac and the row, so a second try after a crash writes the same lines (counted once). */
  private genesis(): void {
    if (this.meta('genesis')) return;
    const mac = this.log!.mac, gidFor = (t: string, rowid: number) => `g-${crypto.createHash('sha256').update(`${mac}/${t}/${rowid}`).digest('hex').slice(0, 24)}`;
    const ops: Op[] = []; let n = 0;
    const op = (kind: string, a: A) => ops.push({ id: `${gidFor('op', n++)}`, mac, at: GENESIS_AT, op: kind, a });
    this.db.transaction(() => {
      for (const t of GID_TABLES) for (const r of this.db.prepare(`SELECT rowid AS r FROM ${t} WHERE gid IS NULL OR gid = ''`).all() as { r: number }[]) this.db.prepare(`UPDATE ${t} SET gid = ? WHERE rowid = ?`).run(gidFor(t, r.r), r.r);   // "rowid AS r": in note and open_loop the row number is the id column
      for (const p of this.db.prepare('SELECT * FROM person ORDER BY created_at, id').all() as A[]) op('person', { id: p.id, display_name: p.display_name, org: p.org, role: p.role, created_at: p.created_at, updated_at: p.updated_at });
      for (const c of this.db.prepare('SELECT * FROM call ORDER BY started_at, id').all() as A[]) op('call', { id: c.id, app: c.app, slug: c.slug, started_at: c.started_at, health: c.health });
      for (const i of this.db.prepare('SELECT * FROM identity ORDER BY rowid').all() as A[]) op('identity', { person_id: i.person_id, kind: i.kind, value: i.value, confirmed: !!i.confirmed, call: i.first_call });
      for (const p of this.db.prepare('SELECT * FROM participant ORDER BY rowid').all() as A[]) op('participant', { call_id: p.call_id, person_id: p.person_id, labels: p.vendor_labels, link: p.link });
      for (const e of this.db.prepare('SELECT * FROM evidence ORDER BY rowid').all() as A[]) op('evidence', { call_id: e.call_id, person_id: e.person_id, session_id: e.session_id, vendor_label: e.vendor_label, seg_id: e.seg_id, feature: e.feature, value: e.value, quarantined: e.quarantined });
      for (const s of this.db.prepare('SELECT * FROM style_point ORDER BY rowid').all() as A[]) op('style_point', { ...s });
      for (const l of this.db.prepare('SELECT * FROM style_label ORDER BY rowid').all() as A[]) op('label', { ...l });
      for (const x of this.db.prepare('SELECT * FROM note ORDER BY rowid').all() as A[]) op('note', { person_id: x.person_id, text: x.text, source: x.source, created_at: x.created_at, gid: x.gid });
      for (const x of this.db.prepare('SELECT * FROM pref ORDER BY rowid').all() as A[]) op('pref', { person_id: x.person_id, kind: x.kind, text: x.text, call_id: x.call_id, weight: x.weight, gid: x.gid });
      for (const x of this.db.prepare('SELECT * FROM open_loop ORDER BY rowid').all() as A[]) op('loop', { person_id: x.person_id, call_id: x.call_id, kind: x.kind, text: x.text, due: x.due, closed_at: x.closed_at, gid: x.gid });
      const mark = this.db.prepare('INSERT OR IGNORE INTO applied_op VALUES (?,?)'); for (const o of ops) mark.run(o.id, o.at);
    })();
    this.log!.append(ops);       // before the mark below: a crash in between writes the same lines again next time
    this.meta('genesis', String(ops.length));
  }

  /** Brings in the other Mac's changes: when the logs hold any change this store has not applied, the store is rebuilt from
   *  all logs in the replay order (one transaction; readers see before or after). Returns whether it rebuilt. */
  sync(force = false): boolean {
    if (!this.log) return false;
    const ops = this.log.readAll();
    const done = this.db.transaction(() => {
      const known = (this.db.prepare('SELECT id FROM applied_op').all() as { id: string }[]).map((r) => r.id);
      const have = new Set(ops.map((o) => o.id));
      const lost = known.filter((id) => !have.has(id)).length;
      if (lost) { this.meta('sync_problem', `${new Date().toISOString()}: ${lost} changes here are missing from the logs in ${this.log!.dir}; the store was kept as it is`); return false; }
      const knownSet = new Set(known);
      if (!force && ops.every((o) => knownSet.has(o.id))) return false;
      for (const t of [...DATA, 'merged', 'tombstone', 'applied_op']) this.db.prepare(`DELETE FROM ${t}`).run();
      const mark = this.db.prepare('INSERT OR IGNORE INTO applied_op VALUES (?,?)');
      for (const o of ops) { this.apply(o); mark.run(o.id, o.at); }
      this.db.prepare("DELETE FROM people_meta WHERE k = 'sync_problem'").run();
      return true;
    }).immediate();
    if (done) this.writeAllViews();
    return done;
  }
  /** After a rebuild: every person's card again, and cards of records merged away removed (only files this store wrote). */
  private writeAllViews(): void {
    const ids = new Set((this.db.prepare('SELECT id FROM person').all() as { id: string }[]).map((r) => r.id));
    for (const id of ids) this.writeView(id);
    for (const f of fs.readdirSync(this.viewsDir).filter((n) => n.endsWith('.md'))) {
      const id = f.slice(0, -3), p = path.join(this.viewsDir, f);
      if (!ids.has(id) && fs.readFileSync(p, 'utf8').startsWith('<!-- generated from people.sqlite')) fs.rmSync(p);
    }
  }

  /** Generated view: never edited directly; written to a temp file and renamed. */
  writeView(person_id: string): string {
    person_id = this.pid(person_id);
    const p = this.db.prepare('SELECT * FROM person WHERE id = ?').get(person_id) as { display_name: string; org: string; role: string } | undefined;
    if (!p) return '';
    const notes = this.db.prepare('SELECT text, source, created_at FROM note WHERE person_id = ? ORDER BY created_at').all(person_id) as { text: string; source: string }[];
    const lab = this.labels(person_id).at(-1);
    const loops = this.db.prepare('SELECT kind, text, due FROM open_loop WHERE person_id = ? AND closed_at IS NULL').all(person_id) as { kind: string; text: string; due: string | null }[];
    const md = `<!-- generated from people.sqlite; edit through the engine, not here -->\n# ${p.display_name}\n${[p.role, p.org].filter(Boolean).join(', ')}\n\n` +
      `## My notes\n${notes.map((n) => `- ${n.text} (${n.source})`).join('\n') || '- none'}\n\n## Observed style\n${lab ? `${lab.label} (${lab.source})` : 'not enough evidence yet'}\n\n` +
      `## Open loops\n${loops.map((l) => `- ${l.kind}: ${l.text}${l.due ? ` (due ${l.due})` : ''}`).join('\n') || '- none'}\n`;
    const f = path.join(this.viewsDir, `${person_id}.md`);
    fs.writeFileSync(f + '.tmp', md); fs.renameSync(f + '.tmp', f);
    return f;
  }
}
