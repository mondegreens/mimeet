// Everything the app holds, searched on this Mac: earlier meetings' notes, what was said, briefs and files, in one ranking.
// Built as derived data (Kleppmann, DDIA ch. 11-12): the meeting folders are the source of truth; this index in $MC/library.sqlite
// follows them and can be deleted at any time (it is rebuilt from the folders). The engine is its only writer: it reads changed
// folders in small steps between calls (write path); a question reads the index only (read path), so the work per question does
// not grow with the archive beyond what its deadline allows. A meeting the index has not reached yet is read from its folder by
// its words. The passages go to the answer seam (answer/seam.ts), or are shown as found when no model key is there.
import Database from 'better-sqlite3';
import fs from 'node:fs';
import { window } from '../after/ask.ts';
import { COMMON_MIN, COMMON_SHARE, commonWords, namesIn, searchable, shortWord, stemOf, STEM_LEN, wordsOf } from '../text/locale.ts';
import type { Reading } from './question.ts';
import { offText } from '../keys/capabilities.ts';
import { isOwner as isOwnerName } from '../owner.ts';
import type { Passage, PassageKind } from '../answer/seam.ts';
import { fingerprint, meetingDirs, passageHash, readMeeting, unindexedDirs, type RawPassage } from './passages.ts';
import { budgetTokens, charsFor, type Place, type Reader } from '../answer/readers.ts';

export type Embed = (texts: string[], kind: 'query' | 'passage') => Promise<Float32Array[]>;

/** Bump when what a meeting is read into changes: every meeting is then read again (reprocessing, not migration). */
const VERSION = 'lib5';   // speakers by the names the call learned, also when the voice was told after the line, words split by the system's word breaker (Japanese, Chinese), a meeting's day where the person is, not in UTC
/** Vector rows read per step of the meaning scan: a few milliseconds each, the engine breathes between steps. */
const PAGE = 2000;
/** Candidates kept from the word search and from the meaning search before they are fused, at least: more when the budget is large
 *  (a passage is about 400 characters, so a budget of N characters needs N / 400 of them). */
const POOL_MIN = 200;
/** Reciprocal rank fusion constant (as stores/materials.ts). */
const RRF_K = 60;
/** Meetings the index has not reached that one question reads from their folders, newest first. */
const SCAN_MEETINGS = 30;
/** Passages written to the index per step, and texts embedded per step (each embedding step stops the process ~20 ms a text). */
const EMBED_STEP = 4;
/** A question asked in a call searches earlier meetings this long at most (the answer waits for it, tiers/ask.ts EARLIER_MS). */
export const CALL_SEARCH_MS = 1300;
/** How much passage text a search returns for its reader and place (answer/readers.ts): a model reader's budget at
 *  that place (in a call the frame builder then keeps the call first and trims the pieces to what is left); no model, what a
 *  screen holds. The search itself always covers everything; this only says how much of what it found goes on. */
export function passageChars(reader: Reader | 'mac', place: Place): number {
  return reader === 'mac' ? SHOWN_CHARS : charsFor(reader, budgetTokens(reader, place));
}
/** Without a model the person reads what was found: as much as a screen holds. */
const SHOWN_CHARS = 4_000;
/** When every word of a question is common in the person's meetings, how many of its least common words still search. */
const ALL_COMMON_KEEP = 3;
/** What the sort of thing a question asks for (a decision, a promise) adds to a passage's fused score. */
const KIND_BOOST = 0.02;
/** At least this many passages of each sort when there are any, so a large archive never pushes out the files or the meetings. */
const KEEP_EACH = 3;

/** A vector stored in a quarter of the space: int8 with one scale (the embedder's vectors are normalised). */
export function packVec(v: Float32Array): Buffer {
  let m = 0; for (let i = 0; i < v.length; i++) m = Math.max(m, Math.abs(v[i]!));
  const s = m || 1, b = Buffer.alloc(4 + v.length); b.writeFloatLE(s / 127, 0);
  for (let i = 0; i < v.length; i++) b.writeInt8(Math.round((v[i]! / s) * 127), 4 + i);
  return b;
}
/** A passage found by meaning alone must be at least this close to the question (cosine, multilingual e5). Without a floor every
 *  question, however unrelated, took the nearest passages and a model call. tests/engine/ask.ts checks that an unrelated question finds
 *  nothing and that a paraphrase with no shared word still finds the decision. */
export const MEANING_FLOOR = Number(process.env.MC_MEANING_FLOOR ?? 0.78);
function dot(q: Float32Array, b: Buffer): number | null {
  if (b.length - 4 !== q.length) return null;   // a vector of another embedder: not comparable
  const s = b.readFloatLE(0), v = new Int8Array(b.buffer, b.byteOffset + 4, q.length); let d = 0;
  for (let i = 0; i < q.length; i++) d += q[i]! * v[i]!;
  return d * s;
}

/** The words a question is searched by, as the system's word breaker splits them, in any language. No stop list: a word
 *  common in the meetings weighs little (BM25 in the index; its rarity among the passages read here), so the question's rare words
 *  decide the match. */
export function queryTerms(q: string): string[] { return [...new Set(wordsOf(q).filter(searchable))]; }
const stem = stemOf;
/** A term of the index search: a word of STEM_LEN letters or more is found by its first letters ("budget" finds "budgets"), a
 *  shorter one whole. */
const ftsTerm = (t: string) => { const q = t.replace(/"/g, ''); return [...q].length >= STEM_LEN ? `"${stemOf(q)}"*` : `"${q}"`; };
/** How much a word found tells, from how many of the passages hold it (inverse document frequency): a word in every passage, ~0. */
function rarity(docs: Set<string>[]): (w: string) => number {
  const df = new Map<string, number>(); for (const d of docs) for (const w of d) df.set(w, (df.get(w) ?? 0) + 1);
  return (w) => Math.log(1 + docs.length / (df.get(w) ?? 0.5));
}
/** The question's words that search: of those the meetings hold, the ones that are not common. When every one is common (a topic in
 *  most of the person's meetings, "what about the budget?"), its least common words still search: leaving them all out found nothing. */
function keepRare<T>(present: T[], notCommon: (x: T) => boolean, rarerFirst: (a: T, b: T) => number, short: (x: T) => boolean): T[] {
  const rare = present.filter(notCommon);
  return rare.length ? rare : present.filter((x) => !short(x)).sort(rarerFirst).slice(0, ALL_COMMON_KEEP);
}
/** The stems of a text's words. */
const stemsOf = (text: string) => new Set(wordsOf(text).filter(searchable).map(stem));

export type SearchOpts = {
  q: string; nowLocal: string; owner: string[]; known: string[];
  /** the question's vector from the on-device embedder; null: words only */
  queryVec: Float32Array | null;
  /** meetings left out (the call that is live, for the in-call Ask: its own lines and files come another way) */
  exclude?: string[];
  /** how much passage text to return (passageChars) */
  chars?: number;
  /** the search returns what it has by then */
  deadlineMs?: number; signal?: AbortSignal;
  /** the question as a model read it (recall/question.ts): its days, person and sort of thing; without it the days come from the
   *  system's month and day names and every sort is searched */
  reading?: Reading | null;
  /** the person's languages, for month and day names (text/locale.ts personLocales) */
  locales?: string[];
};
export type LibraryResult = { passages: Passage[]; meetings_searched: number; files_searched: number; window: { from: string; to: string } | null; person: string | null;
  /** false when the deadline stopped the search before every meeting was looked at */
  complete: boolean };

type Cand = { key: string; kind: PassageKind; who: string; text: string; date: string; dir: string; meeting: string; file: string; locator: string; ranks: number[] };
const tick = () => new Promise<void>((r) => setImmediate(r));

/** The index of everything. `open` for the engine (writer); `read` for a process that only asks (`copilot ask all`). */
export class Library {
  private db: Database.Database | null;
  private pass: { dirs: string[]; i: number } | null = null;
  private embedder: string;
  readonly file: string; readonly meetings: string;
  counters = { indexed: 0, removed: 0, embedded: 0, rebuilt: 0, searches: 0 };
  private readonly log: (e: Record<string, unknown>) => void;

  private constructor(file: string, meetings: string, db: Database.Database | null, embedder: string, log: (e: Record<string, unknown>) => void) {
    this.file = file; this.meetings = meetings; this.db = db; this.embedder = embedder; this.log = log;
  }

  static open(file: string, meetings: string, o: { embedderId: string | null; log?: (e: Record<string, unknown>) => void }): Library {
    const log = o.log ?? (() => {});
    const lib = new Library(file, meetings, null, o.embedderId ?? 'none', log);
    lib.db = lib.create(o.embedderId);
    return lib;
  }
  /** Read only; no index yet (or unreadable) is a library of folders read by their words. */
  static read(file: string, meetings: string): Library {
    let db: Database.Database | null = null;
    try { db = new Database(file, { readonly: true, fileMustExist: true }); db.prepare('SELECT 1 FROM lib_meetings LIMIT 1').get(); } catch { try { db?.close(); } catch { /* none */ } db = null; }
    return new Library(file, meetings, db, '', () => {});
  }

  /** The index file, made fresh when it is unreadable; null when even a fresh one cannot be made (a full disk, no permission): Ask
   *  then reads the folders by their words, and the engine keeps running. */
  private create(embedderId: string | null): Database.Database | null {
    let db: Database.Database, raw: Database.Database | null = null;
    try { raw = new Database(this.file); db = this.schema(raw); }
    catch (e) {
      this.log({ event: 'library_rebuilt', reason: String((e as Error).message).slice(0, 160) }); this.counters.rebuilt++;
      try { raw?.close(); } catch { /* unreadable */ }
      this.drop();
      try { db = this.schema(new Database(this.file)); }
      catch (e2) { this.log({ event: 'library_unavailable', reason: String((e2 as Error).message).slice(0, 160) }); return null; }
    }
    // a page damaged inside a file whose header is sound fails only on the first read: the index is derived, so it is made again
    try { return this.setup(db, embedderId); }
    catch (e) {
      if (!this.damaged(e)) throw e;
      this.log({ event: 'library_rebuilt', reason: String((e as Error).message).slice(0, 160) }); this.counters.rebuilt++;
      try { db.close(); } catch { /* closed */ }
      this.drop();
      try { return this.setup(this.schema(new Database(this.file)), embedderId); }
      catch (e2) { this.log({ event: 'library_unavailable', reason: String((e2 as Error).message).slice(0, 160) }); return null; }
    }
  }
  /** The index's version and embedder, checked on open: another reading of meetings makes the index again. */
  private setup(dbIn: Database.Database, embedderId: string | null): Database.Database | null {
    let db = dbIn;
    const meta = (k: string) => (db.prepare('SELECT v FROM lib_meta WHERE k = ?').get(k) as { v: string } | undefined)?.v ?? null;
    if (meta('version') !== VERSION) {   // another reading of meetings: the index is made again from the folders
      const fresh = (db.prepare('SELECT COUNT(*) AS n FROM lib_meetings').get() as { n: number }).n === 0;
      if (!fresh) {
        // its word index was built another way: deleting its rows would ask the new triggers to remove words that were never added
        this.log({ event: 'library_rebuilt', reason: `version ${meta('version')} → ${VERSION}` }); this.counters.rebuilt++;
        try { db.close(); } catch { /* closed */ }
        this.drop();
        try { db = this.schema(new Database(this.file)); } catch (e) { this.log({ event: 'library_unavailable', reason: String((e as Error).message).slice(0, 160) }); return null; }
      }
      db.prepare('INSERT OR REPLACE INTO lib_meta(k, v) VALUES (?, ?)').run('version', VERSION);
    }
    // vectors of another embedder are not comparable: every meeting is read and embedded again (the fingerprint carries the embedder)
    this.embedder = embedderId ?? meta('embedder') ?? 'none';
    if (embedderId && meta('embedder') !== embedderId) db.prepare('INSERT OR REPLACE INTO lib_meta(k, v) VALUES (?, ?)').run('embedder', embedderId);
    return db;
  }
  private schema(db: Database.Database): Database.Database {
    db.pragma('journal_mode = WAL'); db.pragma('busy_timeout = 3000');
    // the index holds each passage's words as the system's word breaker splits them (FTS5's own tokenizer keeps a run of Japanese or
    // Chinese as one word); deterministic, so a deleted row's words are found again
    db.function('mc_words', { deterministic: true }, (t: unknown) => wordsOf(String(t ?? '')).join(' '));
    db.exec(`CREATE TABLE IF NOT EXISTS lib_meta(k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS lib_meetings(dir TEXT PRIMARY KEY, sig TEXT NOT NULL, date TEXT NOT NULL, title TEXT NOT NULL, people TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS lib_passages(id INTEGER PRIMARY KEY, dir TEXT NOT NULL, kind TEXT NOT NULL, who TEXT NOT NULL, text TEXT NOT NULL, date TEXT NOT NULL,
        file TEXT NOT NULL, locator TEXT NOT NULL, h TEXT NOT NULL, vec BLOB);
      CREATE INDEX IF NOT EXISTS lib_passages_dir ON lib_passages(dir);
      CREATE INDEX IF NOT EXISTS lib_passages_date ON lib_passages(date, id);
      CREATE INDEX IF NOT EXISTS lib_passages_todo ON lib_passages(date, id) WHERE vec IS NULL;
      CREATE VIRTUAL TABLE IF NOT EXISTS lib_fts USING fts5(text, content='lib_passages', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
      DROP TRIGGER IF EXISTS lib_passages_ai; DROP TRIGGER IF EXISTS lib_passages_ad;
      CREATE TRIGGER IF NOT EXISTS lib_passages_ai3 AFTER INSERT ON lib_passages BEGIN INSERT INTO lib_fts(rowid, text) VALUES (new.id, mc_words(new.text)); END;
      CREATE TRIGGER IF NOT EXISTS lib_passages_ad3 AFTER DELETE ON lib_passages BEGIN INSERT INTO lib_fts(lib_fts, rowid, text) VALUES ('delete', old.id, mc_words(old.text)); END;
      CREATE VIRTUAL TABLE IF NOT EXISTS lib_vocab USING fts5vocab(lib_fts, 'row');
      DROP TABLE IF EXISTS vecs;`);
    db.prepare('SELECT COUNT(*) FROM lib_meetings').get();   // an unreadable file fails here, not in the middle of a call
    return db;
  }
  /** The index is derived: when it is damaged it is deleted and read again from the folders. */
  private drop(): void {
    try { this.db?.close(); } catch { /* already closed */ }
    for (const f of [this.file, `${this.file}-wal`, `${this.file}-shm`]) { try { fs.rmSync(f, { force: true }); } catch { /* not removable: the fresh file fails next, and the library works without it */ } }
  }
  /** set when a search met a damaged index: the next sync drops it and reads the folders again */
  private rebuildNext = false;
  private damaged(e: unknown): boolean { return /SQLITE_CORRUPT|SQLITE_NOTADB|malformed/.test(String((e as { code?: string }).code ?? '') + String((e as Error).message ?? '')); }

  close(): void { try { this.db?.close(); } catch { /* closed */ } this.db = null; }

  /** The question's words that are not common in the index: in more than COMMON_SHARE of the passages once it holds COMMON_MIN of
   *  them; a smaller index cannot tell, and then the short words count as common (text/locale.ts shortWord). */
  private rareTerms(terms: string[]): string[] {
    if (!this.db) return terms;
    try {
      const n = (this.db.prepare('SELECT COUNT(*) AS n FROM lib_passages').get() as { n: number }).n;
      if (n < COMMON_MIN) return terms.filter((t) => !shortWord(t));
      const exact = this.db.prepare('SELECT doc FROM lib_vocab WHERE term = ?'), prefix = this.db.prepare('SELECT MAX(doc) AS doc FROM lib_vocab WHERE term >= ? AND term < ?');
      const counted = terms.map((t) => {
        const q = t.replace(/"/g, '');
        // a word found by its first letters: its most common form stands for it
        return { t, doc: [...q].length >= STEM_LEN ? ((prefix.get(stemOf(q), `${stemOf(q)}\u{10FFFF}`) as { doc: number | null }).doc ?? 0) : ((exact.get(q) as { doc: number } | undefined)?.doc ?? 0) };
      });
      return keepRare(counted.filter((x) => x.doc > 0), (x) => x.doc <= n * COMMON_SHARE, (a, b) => a.doc - b.doc, (x) => shortWord(x.t)).map((x) => x.t);
    } catch { return terms.filter((t) => !shortWord(t)); }
  }

  // ---- write path (the engine only) ----

  /** Reads the meetings whose folders changed since they were indexed, newest first, and forgets the ones that are gone. Stops at
   *  `budgetMs` (after one meeting at least) or when `stop()` says so and carries on from there next time; a meeting is written whole in one transaction with
   *  its fingerprint, so a step stopped or repeated leaves the index as if it ran once. Returns whether there is more to do. */
  async sync(o: { budgetMs: number; stop?: () => boolean }): Promise<{ indexed: number; removed: number; more: boolean }> {
    if (this.rebuildNext) { this.rebuildNext = false; this.log({ event: 'library_rebuilt', reason: 'damaged page met by a search' }); this.counters.rebuilt++;
      this.drop(); this.pass = null; this.db = this.create(this.embedder === 'none' ? null : this.embedder); }
    if (!this.db) return { indexed: 0, removed: 0, more: false };
    const end = Date.now() + o.budgetMs; let indexed = 0, removed = 0;
    try {
      this.pass ??= { dirs: meetingDirs(this.meetings), i: 0 };
      const version = `${VERSION}:${this.embedder}`;
      const sigOf = this.db.prepare('SELECT sig FROM lib_meetings WHERE dir = ?');
      let looked = 0;
      while (this.pass.i < this.pass.dirs.length) {
        // every step moves on by at least one meeting, so a short budget still finishes in the end
        if (o.stop?.() || (looked++ > 0 && Date.now() >= end)) return { indexed, removed, more: true };
        const dir = this.pass.dirs[this.pass.i++]!;
        const sig = fingerprint(dir, version);
        if ((sigOf.get(dir) as { sig: string } | undefined)?.sig === sig) continue;
        this.write(dir, sig, readMeeting(dir)); indexed++; this.counters.indexed++;
        await tick();
        if (!this.db) return { indexed, removed, more: true };
      }
      const seen = new Set(this.pass.dirs); this.pass = null;
      for (const r of this.db.prepare('SELECT dir FROM lib_meetings').all() as { dir: string }[]) if (!seen.has(r.dir)) { this.forget(r.dir); removed++; this.counters.removed++; }
      return { indexed, removed, more: false };
    } catch (e) {
      if (!this.damaged(e)) throw e;
      this.log({ event: 'library_rebuilt', reason: String((e as Error).message).slice(0, 160) }); this.counters.rebuilt++;
      this.drop(); this.pass = null; this.db = this.create(this.embedder === 'none' ? null : this.embedder);
      return { indexed, removed, more: true };
    }
  }
  private write(dir: string, sig: string, m: { date: string; title: string; people: string[]; passages: RawPassage[] }): void {
    const db = this.db!;
    db.transaction(() => {
      // vectors of passages that did not change are kept, so reading a meeting again does not embed it again
      const kept = new Map((db.prepare('SELECT h, vec FROM lib_passages WHERE dir = ? AND vec IS NOT NULL').all(dir) as { h: string; vec: Buffer }[]).map((r) => [r.h, r.vec]));
      db.prepare('DELETE FROM lib_passages WHERE dir = ?').run(dir);
      const ins = db.prepare('INSERT INTO lib_passages(dir, kind, who, text, date, file, locator, h, vec) VALUES (?,?,?,?,?,?,?,?,?)');
      for (const p of m.passages) { const h = passageHash(p); ins.run(dir, p.kind, p.who, p.text, m.date, p.file, p.locator, h, kept.get(h) ?? (p.vec ? packVec(p.vec) : null)); }
      db.prepare('INSERT OR REPLACE INTO lib_meetings(dir, sig, date, title, people) VALUES (?,?,?,?,?)').run(dir, sig, m.date, m.title, m.people.join(', ').toLowerCase());
    })();
  }
  private forget(dir: string): void {
    this.db!.transaction(() => { this.db!.prepare('DELETE FROM lib_passages WHERE dir = ?').run(dir); this.db!.prepare('DELETE FROM lib_meetings WHERE dir = ?').run(dir); })();
  }
  /** Embeds a few passages that have no vector yet, newest first. Returns how many. */
  async embedSome(embed: Embed, n = EMBED_STEP): Promise<number> {
    if (!this.db) return 0;
    const rows = this.db.prepare('SELECT id, text FROM lib_passages WHERE vec IS NULL ORDER BY date DESC, id DESC LIMIT ?').all(n) as { id: number; text: string }[];
    if (!rows.length) return 0;
    const vs = await embed(rows.map((r) => r.text.slice(0, 1000)), 'passage');
    if (!this.db) return 0;
    // a meeting read again while this step embedded has new rows: only the rows still waiting get a vector
    const upd = this.db.prepare('UPDATE lib_passages SET vec = ? WHERE id = ? AND vec IS NULL');
    this.db.transaction(() => rows.forEach((r, i) => { if (vs[i]) upd.run(packVec(vs[i]!), r.id); }))();
    this.counters.embedded += rows.length;
    return rows.length;
  }
  /** What the index holds, for tests and the log. */
  stats(): { meetings: number; passages: number; without_vector: number } {
    if (!this.db) return { meetings: 0, passages: 0, without_vector: 0 };
    const n = (sql: string) => (this.db!.prepare(sql).get() as { n: number }).n;
    return { meetings: n('SELECT COUNT(*) AS n FROM lib_meetings'), passages: n('SELECT COUNT(*) AS n FROM lib_passages'), without_vector: n('SELECT COUNT(*) AS n FROM lib_passages WHERE vec IS NULL') };
  }
  // ---- read path ----

  /** The passages for a question over every meeting but the excluded ones: words over the whole index, meaning over the vectors
   *  newest first until the deadline, and the meetings the index has not reached by their words; fused by rank, with small
   *  boosts for the sort of thing asked (a decision, a promise) and for recent meetings; filtered by the time and the person the
   *  question names. Returns as much text as `chars` allows, keeping a few of each sort. */
  async search(o: SearchOpts): Promise<LibraryResult> {
    this.counters.searches++;
    const t0 = Date.now(), deadline = t0 + (o.deadlineMs ?? 1500), stopped = () => Date.now() >= deadline || !!o.signal?.aborted;
    const rd = o.reading ?? null;
    const win = rd?.from && rd.to ? { from: rd.from, to: rd.to } : window(o.q, o.nowLocal, o.locales);
    // the person the question names: the reading's, or a known name in any of its forms ("Anna", "Annas", "Анной")
    const person = rd?.person ?? o.known.find((n) => namesIn(o.q, n)) ?? null;
    // meetings are narrowed by the name's letters but its last (every form of it starts so), at least three
    const pk = person ? (() => { const f = [...(wordsOf(person)[0] ?? '')]; return f.length >= 4 ? f.slice(0, f.length - 1).join('') : f.join(''); })() : null;
    const promiseQ = !!rd?.promises, mine = !!rd?.mine, decisionQ = !!rd?.decisions;
    const isMe = (who: string) => who.split(', ').some((w) => o.owner.some((x) => x.toLowerCase() === w.toLowerCase()) || isOwnerName(w) || w === 'You');
    const excluded = new Set(o.exclude ?? []);
    // the question's own words, and the reading's search words in each of the person's languages (with a key)
    const terms = [...new Set([...queryTerms(o.q), ...(rd?.terms ?? []).flatMap((t) => queryTerms(t))])];
    const pool = Math.max(POOL_MIN, Math.ceil((o.chars ?? 0) / 400));
    let complete = true;

    // which meetings count: the time window and the person narrow them
    const where: string[] = [], args: unknown[] = [];
    if (win) { where.push('p.date >= ? AND p.date <= ?'); args.push(win.from, win.to); }
    if (pk) { where.push(`p.dir IN (SELECT dir FROM lib_meetings WHERE people LIKE ? UNION SELECT dir FROM lib_passages WHERE kind IN ('summary','decision','promise','open') AND lower(text) LIKE ?)`); args.push(`%${pk}%`, `%${pk}%`); }
    if (excluded.size) { where.push(`p.dir NOT IN (${[...excluded].map(() => '?').join(',')})`); args.push(...excluded); }
    if (promiseQ) where.push(`p.kind IN ('promise','said','file')`);
    const filter = where.length ? `AND ${where.join(' AND ')}` : '';

    const cands = new Map<string, Cand>();
    const titles = new Map<string, string>();
    const add = (key: string, row: Omit<Cand, 'key' | 'ranks' | 'meeting'>, rank: number) => {
      const c = cands.get(key); if (c) { c.ranks.push(rank); return; }
      cands.set(key, { key, ...row, meeting: '', ranks: [rank] });
    };
    let indexedMeetings = new Set<string>(), searched = 0;
    if (this.db) {
      try {
        indexedMeetings = new Set((this.db.prepare('SELECT dir FROM lib_meetings').all() as { dir: string }[]).map((r) => r.dir));
        searched = (this.db.prepare(`SELECT COUNT(DISTINCT p.dir) AS n FROM lib_passages p WHERE 1 ${filter}`).get(...args) as { n: number }).n;
        const fields = 'p.id, p.kind, p.who, p.text, p.date, p.dir, p.file, p.locator';
        type Row = { id: number; kind: PassageKind; who: string; text: string; date: string; dir: string; file: string; locator: string };
        // words: the whole index, by BM25. A word in a large share of the passages ("the", "что", "und", "の") is left out of the
        // query: with OR between words it would bring back any passage at all (common words learnt from the person's own
        // meetings, in any language, never from a list)
        const rare = this.rareTerms(terms);
        if (rare.length) {
          const rows = this.db.prepare(`SELECT ${fields} FROM lib_fts f JOIN lib_passages p ON p.id = f.rowid WHERE lib_fts MATCH ? ${filter} ORDER BY f.rank LIMIT ${pool}`)
            .all(rare.map(ftsTerm).join(' OR '), ...args) as Row[];
          rows.forEach((r, i) => add(`i${r.id}`, r, i));
        }
        // a question the reading says asks for a sort of thing ("what did I promise Mark", "what did we decide in October") lists that
        // sort within its window and person, newest first, also when no word matches
        if (rd && (promiseQ || decisionQ) && (win || pk)) {
          const kinds = [...(promiseQ ? ['promise'] : []), ...(decisionQ ? ['decision'] : [])];
          const rows = this.db.prepare(`SELECT ${fields} FROM lib_passages p WHERE p.kind IN (${kinds.map(() => '?').join(',')}) ${filter} ORDER BY p.date DESC, p.id DESC LIMIT ${pool}`).all(...kinds, ...args) as Row[];
          rows.forEach((r, i) => add(`i${r.id}`, r, i));
        }
        // meaning: every vector, newest first, a page at a time, until the deadline
        if (o.queryVec) {
          const top: { s: number; r: Row }[] = []; let cursor: { date: string; id: number } | null = null;
          const page = this.db.prepare(`SELECT ${fields}, p.vec FROM lib_passages p WHERE p.vec IS NOT NULL ${filter} AND (? IS NULL OR p.date < ? OR (p.date = ? AND p.id < ?)) ORDER BY p.date DESC, p.id DESC LIMIT ${PAGE}`);
          for (;;) {
            if (stopped()) { complete = false; break; }
            const rows = page.all(...args, cursor?.date ?? null, cursor?.date ?? null, cursor?.date ?? null, cursor?.id ?? 0) as (Row & { vec: Buffer })[];
            for (const r of rows) { const s = dot(o.queryVec, r.vec); if (s === null || s < MEANING_FLOOR) continue; top.push({ s, r }); }
            if (top.length > pool * 2) { top.sort((a, b) => b.s - a.s); top.length = pool; }
            if (rows.length < PAGE) break;
            const last = rows.at(-1)!; cursor = { date: last.date, id: last.id };
            await tick();
          }
          top.sort((a, b) => b.s - a.s).slice(0, pool).forEach(({ r }, i) => { const { vec: _v, ...row } = r as Row & { vec?: Buffer }; add(`i${r.id}`, row, i); });
        }
        for (const r of this.db.prepare('SELECT dir, title FROM lib_meetings').all() as { dir: string; title: string }[]) titles.set(r.dir, r.title);
      } catch (e) {
        this.log({ event: 'library_search_failed', error: String((e as Error).message).slice(0, 160) });
        // a page damaged inside a file whose header is sound fails only now: this question reads every folder by its words (the index
        // knew them, so none would be read), and the next indexing step rebuilds the index
        if (this.damaged(e)) { indexedMeetings = new Set(); cands.clear(); this.rebuildNext = true; }
      }
    }
    // the meetings the index has not reached (a new install, a call just ended, the live call on Home): their folders, by words
    const waiting = unindexedDirs(this.meetings, indexedMeetings).filter((d) => !excluded.has(d));
    if (waiting.length > SCAN_MEETINGS) complete = false;
    const wanted = new Set(terms.map(stem)); const read: { c: Omit<Cand, 'key' | 'ranks' | 'meeting'>; key: string; have: Set<string> }[] = [];
    for (const dir of waiting.slice(0, SCAN_MEETINGS)) {
      if (stopped()) { complete = false; break; }
      const m = readMeeting(dir); titles.set(dir, m.title);
      if (win && (m.date < win.from || m.date > win.to)) continue;
      if (pk && !m.people.some((x) => x.toLowerCase().includes(pk)) && !m.passages.some((p) => p.kind !== 'said' && p.kind !== 'file' && p.text.toLowerCase().includes(pk))) continue;
      searched++;
      m.passages.forEach((p, i) => {
        if (promiseQ && !['promise', 'said', 'file'].includes(p.kind)) return;
        read.push({ key: `s${dir}#${i}`, have: stemsOf(p.text), c: { kind: p.kind, who: p.who, text: p.text, date: m.date, dir, file: p.file, locator: p.locator } });
      });
      await tick();
    }
    // a word found in most passages read tells little: common ones are left out, the rest count by their rarity among them
    const common = commonWords(read.map((x) => x.have)), weight = rarity(read.map((x) => x.have));
    const rareWanted = keepRare([...wanted].filter((w) => read.some((x) => x.have.has(w))), (w) => !common(w), (a, b) => weight(b) - weight(a), shortWord);
    const total = rareWanted.reduce((n, w) => n + weight(w), 0) || 1;
    const scanned = read.flatMap((x) => { let s = 0; for (const w of rareWanted) if (x.have.has(w)) s += weight(w); return s > 0 ? [{ ...x, s: s / total }] : []; });
    scanned.sort((a, b) => b.s - a.s || (a.c.date < b.c.date ? 1 : -1)).slice(0, pool).forEach((x, i) => add(x.key, x.c, i));

    // fuse and rank
    const today = o.nowLocal.slice(0, 10);
    const ageDays = (d: string) => (d && d < today ? (Date.parse(today) - Date.parse(d)) / 86_400_000 : 0);
    // the sort of thing the question asks for leads: worth more than a second list's rank (1 / (RRF_K + 1) ≈ 0.016)
    const boost = (c: Cand) => (decisionQ && c.kind === 'decision' ? KIND_BOOST : 0) + (promiseQ && c.kind === 'promise' ? KIND_BOOST : 0) + (c.kind === 'summary' ? -0.003 : 0);
    const score = (c: Cand) => c.ranks.reduce((s, r) => s + 1 / (RRF_K + r + 1), 0) + boost(c) + 0.004 * Math.max(0, 1 - ageDays(c.date) / 365);
    const ranked = [...cands.values()].filter((c) => !(promiseQ && mine && (c.kind === 'promise' || c.kind === 'said') && !isMe(c.who)))
      .map((c) => ({ c: { ...c, meeting: titles.get(c.dir) ?? '' }, s: score(c) })).sort((a, b) => b.s - a.s);

    // as much text as the budget allows, a few of each sort first; one file never fills the list
    const budget = o.chars ?? passageChars('sonnet', 'call'), seen = new Set<string>(), perFile = new Map<string, number>(), picked: typeof ranked = [];
    let used = 0;
    const take = (x: (typeof ranked)[number]) => {
      const k = x.c.text.trim().toLowerCase().slice(0, 200); if (seen.has(k)) return false;
      const fk = x.c.kind === 'file' ? `${x.c.dir}#${x.c.file}` : ''; if (fk && (perFile.get(fk) ?? 0) >= KEEP_EACH) return false;
      if (used + x.c.text.length > budget && picked.length) return false;
      seen.add(k); if (fk) perFile.set(fk, (perFile.get(fk) ?? 0) + 1); used += x.c.text.length; picked.push(x); return true;
    };
    for (const sort of [(x: (typeof ranked)[number]) => x.c.kind !== 'file', (x: (typeof ranked)[number]) => x.c.kind === 'file']) { let n = 0; for (const x of ranked) { if (n >= KEEP_EACH) break; if (sort(x) && take(x)) n++; } }
    for (const x of ranked) take(x);
    const passages: Passage[] = picked.sort((a, b) => b.s - a.s).map(({ c }, i) => ({ id: `P${i + 1}`, text: c.text, kind: c.kind, who: c.who, meeting: c.meeting, date: c.date, dir: c.dir,
      ...(c.kind === 'file' ? { file: c.file, locator: c.locator } : {}) }));
    const files_searched = new Set(ranked.filter((x) => x.c.kind === 'file').map((x) => x.c.dir)).size;
    if (!complete) this.log({ event: 'library_search_partial', ms: Date.now() - t0, waiting: waiting.length });
    return { passages, meetings_searched: searched, files_searched, window: win, person, complete };
  }
}

/** The engine keeps the index current between calls: a short step every so often, and right away when woken (a call ended,
 *  notes written). During a call it waits: reading folders and embedding stop the engine for a moment each, and a call has none to spare. */
export function startIndexer(lib: Library, o: { embed: Embed | null; busy: () => boolean; log?: (e: Record<string, unknown>) => void; idleMs?: number }): { wake: () => void; stop: () => void } {
  let timer: NodeJS.Timeout | null = null, running = false, stopped = false, folders = true;
  const later = (ms: number) => { if (stopped) return; if (timer) clearTimeout(timer); timer = setTimeout(() => { void step(); }, ms); timer.unref?.(); };
  const step = async () => {
    if (running || stopped) return; running = true;
    try {
      if (o.busy()) { later(30_000); return; }
      // the folders are looked at when woken or after a quiet while; in between, only the vectors still missing are made
      let more = false;
      if (folders) { const r = await lib.sync({ budgetMs: 150, stop: o.busy }); more = r.more; folders = r.more; }
      const n = !more && o.embed && !o.busy() ? await lib.embedSome(o.embed) : 0;
      if (more || n) later(50); else { folders = true; later(o.idleMs ?? 120_000); }
    } catch (e) { o.log?.({ event: 'library_step_failed', error: String((e as Error).message).slice(0, 160) }); folders = true; later(o.idleMs ?? 120_000); }
    finally { running = false; }
  };
  later(0);
  return { wake: () => { folders = true; later(0); }, stop: () => { stopped = true; if (timer) clearTimeout(timer); } };
}

/** The lines of the live call that share the question's words, best first (Ask with no model key). */
export function matchLines<T extends { who: string; text: string; t: number }>(q: string, lines: T[], n: number): T[] {
  const wanted = new Set(queryTerms(q).map(stem)); if (!wanted.size) return [];
  // a word said in most of the call tells little: each word counts by its rarity in the call
  const have = lines.map((l) => stemsOf(l.text)), weight = rarity(have), common = commonWords(have);
  const rareWanted = keepRare([...wanted].filter((w) => have.some((h) => h.has(w))), (w) => !common(w), (a, b) => weight(b) - weight(a), shortWord);
  return lines.map((l, i) => ({ l, hit: rareWanted.reduce((s, w) => s + (have[i]!.has(w) ? weight(w) : 0), 0) }))
    .filter((x) => x.hit > 0).sort((a, b) => b.hit - a.hit || b.l.t - a.l.t).slice(0, n).map((x) => x.l);
}
/** What Ask shows when no model can write the answer: the note that says which key is missing, then what was found, each with where. */
export function foundText(note: string, items: { where: string; text: string }[]): string {
  const clip = (t: string) => { const x = t.replace(/\s+/g, ' ').trim(); return x.length > 220 ? `${x.slice(0, 219)}…` : x; };
  if (!items.length) return `${note} Nothing in this call, its files or earlier meetings matches the question.`;
  return [`${note} What was found:`, ...items.map((x) => `• ${x.where}: "${clip(x.text)}"`)].join('\n');
}

export type LibraryAnswer = { answer: string; sources: string[]; passages: Passage[]; note: string; meetings_searched: number; files_searched: number };
/** Ask without a call, end to end (`copilot ask all`): the passages, then the answer through the seam. With no key, or when the
 *  model cannot answer, the passages still come back with a note that says why there is no written answer. */
export async function askLibrary(lib: Library, o: SearchOpts & { answer: (q: string, passages: Passage[]) => Promise<{ answer: string; sources: string[]; note?: string } | { failed: string }>; hasKey: boolean }): Promise<LibraryAnswer> {
  const found = await lib.search(o);
  const base = { passages: found.passages, meetings_searched: found.meetings_searched, files_searched: found.files_searched };
  if (!found.passages.length) return { answer: '', sources: [], note: 'Nothing in your meetings or files matches that.', ...base };
  if (!o.hasKey) return { answer: '', sources: [], note: `${offText('library_answer', { anthropic: false, elevenlabs: true, deepgram: true, soniox: true, pokee: false }).replace(/ Until then:.*$/, '')} Here is what was found.`, ...base };
  const a = await o.answer(o.q, found.passages);
  if ('failed' in a) return { answer: '', sources: [], note: `No written answer: ${a.failed}. Try again in a moment. Here is what was found.`, ...base };
  return { answer: a.answer, sources: a.sources, note: a.note ?? '', ...base };
}
