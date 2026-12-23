// Materials index and retrieval (index.sqlite): chunks of ~400 tokens with 60
// overlap split at headings and paragraphs; locators path#p<page> (PDF) or path:L<a>-<b>; FTS5 BM25 + e5 vectors, fused by
// RRF k = 60, top 5 → S1…S5. Re-indexing skips documents whose sha256 is unchanged. A `complete` marker closes a complete build.
import Database from 'better-sqlite3';
import crypto from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { cosine, type E5Embedder } from '../models/embedder.ts';
type Snippet = { id: string; doc: string; locator: string; text: string; client_tag?: string; owner?: 'owner' | 'them' };

const TEXT = new Set(['.md', '.txt', '.markdown', '.csv', '.json', '.yaml', '.yml', '.ts', '.js', '.py', '.sql', '.swift']);
const TEXTUTIL = new Set(['.docx', '.doc', '.rtf', '.html', '.htm', '.odt', '.rtfd', '.webarchive']);
type Piece = { text: string; locator: string };

/** Text of one file as pages (PDF) or lines (others). */
// Office Open XML without a library: the parts are read with macOS's unzip and their text taken from the XML.
// files go to other programs as absolute paths: a name that starts with "-" is never read as an option
/** A reader (pdftotext, textutil, unzip) that has not finished in a minute is stopped: a damaged file must not hold the engine. */
const READ_TIMEOUT_MS = 60_000;
const READ_LIMITS = { encoding: 'utf8', maxBuffer: 64 << 20, timeout: READ_TIMEOUT_MS } as const;
const PDFTOTEXT_ARGS = (file: string) => ['-layout', path.resolve(file), '-'];
const PDF_HELPER_ARGS = (file: string) => ['pdf-text', path.resolve(file)];
const TEXTUTIL_ARGS = (file: string) => ['-convert', 'txt', '-stdout', path.resolve(file)];
const NO_PDF_READER = 'no PDF reader: neither pdftotext nor the app\'s own reader was found';
const isMissing = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT';
/** A file over this size is not read: a 1 GB file added during a call took 3.2 GB of the engine's memory. */
export const MAX_FILE_BYTES = 100 * 1024 * 1024;
const unzipList = (file: string) => execFileSync('unzip', ['-Z1', path.resolve(file)], { encoding: 'utf8', maxBuffer: 16 << 20, timeout: READ_TIMEOUT_MS }).split('\n').filter(Boolean);
const unzipPart = (file: string, part: string) => execFileSync('unzip', ['-p', path.resolve(file), part], { encoding: 'utf8', maxBuffer: 64 << 20, timeout: READ_TIMEOUT_MS });
const xmlText = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
/** xlsx: one line per non-empty row, `Sheet!A1: value` cells (shared strings resolved). Locators are line numbers. */
function extractXlsx(file: string): string[] {
  const parts = unzipList(file);
  const shared = parts.includes('xl/sharedStrings.xml') ? [...unzipPart(file, 'xl/sharedStrings.xml').matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => xmlText([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join(''))) : [];
  const wb = parts.includes('xl/workbook.xml') ? [...unzipPart(file, 'xl/workbook.xml').matchAll(/<sheet [^>]*name="([^"]*)"/g)].map((m) => xmlText(m[1])) : [];
  const lines: string[] = [];
  parts.filter((p) => /^xl\/worksheets\/sheet\d+\.xml$/.test(p)).sort((a, b) => Number(a.match(/\d+/)![0]) - Number(b.match(/\d+/)![0])).forEach((p, i) => {
    const name = wb[i] ?? `Sheet${i + 1}`; lines.push(`# ${name}`);
    for (const row of unzipPart(file, p).matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells = [...row[1].matchAll(/<c r="([A-Z]+\d+)"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)].map((c) => {
        const v = c[3]?.match(/<v>([\s\S]*?)<\/v>/)?.[1] ?? c[3]?.match(/<t[^>]*>([\s\S]*?)<\/t>/)?.[1];
        if (v === undefined) return null;
        return `${c[1]}: ${/t="s"/.test(c[2]) ? shared[Number(v)] ?? '' : xmlText(v)}`;
      }).filter(Boolean);
      if (cells.length) lines.push(`${name}!${cells.join(' | ')}`);
    }
  });
  return lines;
}
/** pptx: one page per slide (slide order by number), paragraphs from <a:p>. */
function extractPptx(file: string): string[] {
  return unzipList(file).filter((p) => /^ppt\/slides\/slide\d+\.xml$/.test(p)).sort((a, b) => Number(a.match(/\d+/)![0]) - Number(b.match(/\d+/)![0]))
    .map((p) => [...unzipPart(file, p).matchAll(/<a:p>([\s\S]*?)<\/a:p>/g)].map((para) => xmlText([...para[1].matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)].map((t) => t[1]).join(''))).filter(Boolean).join('\n'));
}
/** One record of a .jsonl (the person's About me facts, answers, stories)
 *  as the words a search should find: a fact's text, an answer's question and spoken answer, a story's title and
 *  parts. A story's "danger" (what not to say) and ids are never indexed. A line that is not a JSON object gives ''. */
export function jsonlRecordText(line: string): string {
  let r: unknown; try { r = JSON.parse(line); } catch { return ''; }
  if (!r || typeof r !== 'object' || Array.isArray(r)) return '';
  const o = r as Record<string, unknown>; const s = (k: string) => (typeof o[k] === 'string' ? String(o[k]).trim() : '');
  if (s('text')) return s('text');
  if (s('question') || s('answer_spoken')) return [s('question'), s('answer_spoken') || s('lead')].filter(Boolean).join(' — ');
  if (s('title') || s('s')) return [s('title') && `${s('title')}.`, s('s'), s('t'), s('a'), s('r'), s('number')].filter(Boolean).join(' ');
  return Object.entries(o).filter(([k, v]) => typeof v === 'string' && !/^(id|danger|created_at|origin)$/.test(k)).map(([, v]) => String(v)).join(' ');
}
/** The bundled launcher that reads PDFs with macOS's PDFKit (`copilot pdf-text`): beside the app's Node, or this checkout's build. */
export function pdfHelper(): string | null {
  const c = [process.env.MC_PDFTEXT_BIN, path.join(path.dirname(process.execPath), 'copilot'), path.resolve(import.meta.dirname, '../../../swift/.build/release/copilot-launcher')].filter(Boolean) as string[];
  return c.find((p) => { try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; } }) ?? null;
}
/** A PDF's text, pages split by form feeds: pdftotext where it is installed (Homebrew's poppler,
 *  else macOS's own PDFKit through the launcher, so a Mac without Homebrew reads PDFs too. */
export function pdfText(file: string): string {
  try { return execFileSync('pdftotext', PDFTOTEXT_ARGS(file), { ...READ_LIMITS, stdio: ['ignore', 'pipe', 'pipe'] }); }
  catch (e) { if (!isMissing(e)) throw e; }
  const helper = pdfHelper(); if (!helper) throw new Error(NO_PDF_READER);
  return execFileSync(helper, PDF_HELPER_ARGS(file), { ...READ_LIMITS, stdio: ['ignore', 'pipe', 'pipe'] });
}
/** Text of a document; throws `unsupported_type` for a type it cannot read, so callers can list the file as skipped. */
/** The file's SHA-256, read in pieces (never the whole file in memory at once). */
function sha256Of(f: string): Promise<string> {
  return new Promise((res, rej) => { const h = crypto.createHash('sha256'); fs.createReadStream(f).on('data', (d) => h.update(d)).on('end', () => res(h.digest('hex'))).on('error', rej); });
}

export function extract(file: string): { pages?: string[]; lines?: string[]; records?: string[] } {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.pdf') return { pages: pdfText(file).split('\f') };
  if (ext === '.xlsx') return { lines: extractXlsx(file) };
  if (ext === '.pptx') return { pages: extractPptx(file) };
  if (TEXTUTIL.has(ext)) return { lines: execFileSync('textutil', TEXTUTIL_ARGS(file), READ_LIMITS).split('\n') };
  if (TEXT.has(ext)) return { lines: fs.readFileSync(file, 'utf8').split('\n') };
  if (ext === '.jsonl') return { records: fs.readFileSync(file, 'utf8').split('\n').map(jsonlRecordText) };
  throw new Error('unsupported_type');
}
const run = promisify(execFile);
async function pdfTextInBackground(file: string): Promise<string> {
  try { return (await run('pdftotext', PDFTOTEXT_ARGS(file), READ_LIMITS)).stdout; }
  catch (e) { if (!isMissing(e)) throw e; }
  const helper = pdfHelper(); if (!helper) throw new Error(NO_PDF_READER);
  return (await run(helper, PDF_HELPER_ARGS(file), READ_LIMITS)).stdout;
}
/** `extract` for a file added while a call runs: the outside readers take most of the time (a 300-page PDF: 0.2 to 0.4 s), and the
 *  transcript goes on while they work. */
async function extractInBackground(file: string): Promise<ReturnType<typeof extract>> {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.pdf') return { pages: (await pdfTextInBackground(file)).split('\f') };
  if (TEXTUTIL.has(ext)) return { lines: (await run('textutil', TEXTUTIL_ARGS(file), READ_LIMITS)).stdout.split('\n') };
  return extract(file);
}
const tokens = (s: string) => Math.ceil(s.split(/\s+/).filter(Boolean).length * 1.3);

/** Paragraph-aware chunking: paragraphs (blank-line or heading separated) are packed up to ~400 tokens; 60-token overlap. */
export function chunk(rel: string, ex: { pages?: string[]; lines?: string[]; records?: string[] }, max = 400, overlap = 60): Piece[] {
  const out: Piece[] = [];
  // a .jsonl: one record, one chunk, located by its line (a search then returns the one fact that answers, not ten around it)
  if (ex.records) { ex.records.forEach((t, i) => { if (t) out.push({ text: t, locator: `${rel}:L${i + 1}` }); }); return out; }
  type Para = { text: string; a: number; b: number };
  const pack = (paras: Para[], kind: 'page' | 'line') => {
    let cur: Para[] = []; let carried = 0;               // the first `carried` paragraphs of cur are overlap from the previous chunk
    const flush = () => {
      if (cur.length <= carried) return;                  // nothing new since the last chunk
      const a = cur[0].a, b = cur.at(-1)!.b;
      out.push({ text: cur.map((p) => p.text).join('\n\n'), locator: kind === 'page' ? `${rel}#p${a}${a !== b ? `-${b}` : ''}` : `${rel}:L${a}-${b}` });
      const tail: Para[] = []; let t = 0;                 // carry the last paragraphs, up to ~60 tokens, into the next chunk
      for (let i = cur.length - 1; i >= 0 && t + tokens(cur[i].text) <= overlap; i--) { tail.unshift(cur[i]); t += tokens(cur[i].text); }
      cur = tail; carried = tail.length;
    };
    for (const p of paras) {
      const isHeading = /^#{1,6}\s/.test(p.text);
      // a heading starts a new chunk (no overlap across sections); consecutive headings stay together with their text
      if (isHeading && cur.slice(carried).some((x) => !/^#{1,6}\s/.test(x.text))) { flush(); cur = []; carried = 0; }
      else if (isHeading && carried) { cur = cur.slice(carried); carried = 0; }
      else if (tokens([...cur, p].map((x) => x.text).join(' ')) > max) flush();
      cur.push(p);
    }
    flush();
  };
  if (ex.pages) {
    const paras = ex.pages.flatMap((pg, i) => pg.split(/\n\s*\n/).map((t) => t.trim()).filter(Boolean).map((t) => ({ text: t.replace(/[ \t]+/g, ' '), a: i + 1, b: i + 1 })));
    pack(paras, 'page');
  } else if (ex.lines) {
    const paras: Para[] = []; let buf: string[] = []; let start = 1;
    ex.lines.forEach((l, i) => {
      const heading = /^#{1,6}\s/.test(l);
      if ((!l.trim() || heading) && buf.length) { paras.push({ text: buf.join('\n'), a: start, b: i }); buf = []; }
      if (l.trim()) { if (!buf.length) start = i + 1; buf.push(l); if (heading) { paras.push({ text: l, a: i + 1, b: i + 1 }); buf = []; } }
    });
    if (buf.length) paras.push({ text: buf.join('\n'), a: start, b: ex.lines.length });
    pack(paras, 'line');
  }
  return out;
}

/** Every file's text whole, in the order the files were added, rebuilt from an index's chunks: the overlap carried from one chunk
 *  to the next is whole paragraphs joined by a blank line (chunk()), so the longest paragraph-aligned prefix of a chunk that ends
 *  the text so far is dropped. */
export function fullTextsOf(db: Database.Database): { doc: string; text: string }[] {
  const rows = db.prepare('SELECT d.path AS doc, c.text AS text FROM chunks c JOIN docs d ON d.id = c.doc_id ORDER BY d.id, c.ord').all() as { doc: string; text: string }[];
  const out: { doc: string; text: string }[] = [];
  for (const r of rows) {
    const last = out.at(-1);
    if (!last || last.doc !== r.doc) { out.push({ doc: r.doc, text: r.text }); continue; }
    const cuts: number[] = []; for (let i = r.text.indexOf('\n\n'); i >= 0; i = r.text.indexOf('\n\n', i + 2)) cuts.push(i);
    const cut = [...cuts].reverse().find((i) => last.text.endsWith(r.text.slice(0, i)));
    last.text += cut === undefined ? `\n\n${r.text}` : r.text.slice(cut);
  }
  return out;
}

export class MaterialsIndex {
  readonly db: Database.Database; readonly root: string; readonly emb?: E5Embedder;
  private vecs: { id: number; v: Float32Array }[] = [];
  counters = { docs: 0, chunks: 0, embedded: 0, skipped_unchanged: 0, searches: 0 };
  constructor(dbFile: string, root: string, emb?: E5Embedder) {
    this.root = root; this.emb = emb;
    this.db = new Database(dbFile); this.db.pragma('journal_mode = WAL');
    this.db.exec(`CREATE TABLE IF NOT EXISTS docs(id INTEGER PRIMARY KEY, path TEXT UNIQUE, sha256 TEXT, mtime INTEGER);
      CREATE TABLE IF NOT EXISTS chunks(id INTEGER PRIMARY KEY, doc_id INTEGER, ord INTEGER, text TEXT, locator TEXT);
      CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(text, content='chunks', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
      CREATE TABLE IF NOT EXISTS vecs(chunk_id INTEGER PRIMARY KEY, vec BLOB);
      CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);`);
  }
  get complete(): boolean { return !!this.db.prepare("SELECT v FROM meta WHERE k='complete'").get(); }

  /** Indexes the files; a file it cannot read is listed in `skipped` with the reason, never dropped silently. */
  async build(files: string[]): Promise<{ skipped: { file: string; reason: string }[] }> {
    this.db.prepare("DELETE FROM meta WHERE k='complete'").run();
    const skipped: { file: string; reason: string }[] = [];
    for (const f of files) {
      // a file outside the root is stored by its full path
      const r0 = path.relative(this.root, f); const rel = r0.startsWith('..') ? f : r0;
      let sha: string, mtime: number;          // an unreadable file (permissions, vanished, a folder) is listed as skipped; the build goes on
      try {
        const st = fs.statSync(f);
        if (st.size > MAX_FILE_BYTES) { skipped.push({ file: f, reason: `larger than ${MAX_FILE_BYTES / 1024 / 1024} MB` }); continue; }
        sha = await sha256Of(f); mtime = st.mtimeMs;
      } catch (e) { skipped.push({ file: f, reason: String((e as Error).message).split('\n')[0].slice(0, 120) }); continue; }
      const stored = () => this.db.prepare('SELECT id, sha256 FROM docs WHERE path = ?').get(rel) as { id: number; sha256: string } | undefined;
      if (stored()?.sha256 === sha) { this.counters.skipped_unchanged++; continue; }
      let ex: { pages?: string[]; lines?: string[]; records?: string[] };          // read before touching the old rows: an unreadable file keeps its old chunks
      try { ex = await extractInBackground(f); } catch (e) { skipped.push({ file: f, reason: String((e as Error).message).split('\n')[0].slice(0, 120) }); continue; }
      const old = stored();                        // asked again: the same file added twice may have been stored while this one was read
      if (old?.sha256 === sha) { this.counters.skipped_unchanged++; continue; }
      if (old) { for (const c of this.db.prepare('SELECT id, text FROM chunks WHERE doc_id = ?').all(old.id) as { id: number; text: string }[]) { this.db.prepare("INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES('delete', ?, ?)").run(c.id, c.text); this.db.prepare('DELETE FROM vecs WHERE chunk_id = ?').run(c.id); } this.db.prepare('DELETE FROM chunks WHERE doc_id = ?').run(old.id); this.db.prepare('DELETE FROM docs WHERE id = ?').run(old.id); }
      const pieces = chunk(rel, ex);
      const docId = Number(this.db.prepare('INSERT INTO docs(path, sha256, mtime) VALUES (?,?,?)').run(rel, sha, mtime).lastInsertRowid);
      this.counters.docs++;
      const ids: number[] = [];
      for (const [i, p] of pieces.entries()) {
        const id = Number(this.db.prepare('INSERT INTO chunks(doc_id, ord, text, locator) VALUES (?,?,?,?)').run(docId, i, p.text, p.locator).lastInsertRowid);
        this.db.prepare('INSERT INTO chunks_fts(rowid, text) VALUES (?,?)').run(id, p.text); ids.push(id); this.counters.chunks++;
      }
      if (this.emb?.ready) for (let i = 0; i < pieces.length; i += 16) {
        const vs = await this.emb.embed(pieces.slice(i, i + 16).map((p) => p.text), 'passage');
        vs.forEach((v, k) => { this.db.prepare('INSERT INTO vecs(chunk_id, vec) VALUES (?,?)').run(ids[i + k], Buffer.from(v.buffer)); this.counters.embedded++; });
      }
    }
    this.db.prepare("INSERT OR REPLACE INTO meta(k, v) VALUES ('complete', ?)").run(new Date().toISOString());
    this.load();
    return { skipped };
  }
  /** Removes a file's rows (an index built before the file was excluded keeps them otherwise); true when there were any. */
  forget(file: string): boolean { const r0 = path.relative(this.root, file); const rel = r0.startsWith('..') ? file : r0; return this.forgetWhere((p) => p === rel) > 0; }
  /** Keeps exactly these files: every other document leaves the index (a source removed from a meeting, or material the meeting
   *  must not see, never lingers from an earlier build). Returns how many left. */
  prune(files: string[]): number { const keep = new Set(files.map((f) => { const r0 = path.relative(this.root, f); return r0.startsWith('..') ? f : r0; })); return this.forgetWhere((p) => !keep.has(p)); }
  /** Removes every document whose stored path matches; returns how many. */
  forgetWhere(match: (storedPath: string) => boolean): number {
    const docs = (this.db.prepare('SELECT id, path FROM docs').all() as { id: number; path: string }[]).filter((d) => match(d.path));
    for (const d of docs) {
      for (const c of this.db.prepare('SELECT id, text FROM chunks WHERE doc_id = ?').all(d.id) as { id: number; text: string }[]) { this.db.prepare("INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES('delete', ?, ?)").run(c.id, c.text); this.db.prepare('DELETE FROM vecs WHERE chunk_id = ?').run(c.id); }
      this.db.prepare('DELETE FROM chunks WHERE doc_id = ?').run(d.id); this.db.prepare('DELETE FROM docs WHERE id = ?').run(d.id);
    }
    if (docs.length) this.load();
    return docs.length;
  }
  /** Every file's text whole, in the order the files were added, rebuilt from its chunks (the overlap carried from one chunk to
   *  the next is dropped): what a reader gets when the meeting's files fit its budget. */
  fullTexts(): { doc: string; text: string }[] { return fullTextsOf(this.db); }
  /** The names of the files in the index, in the order they were added. */
  docNames(): string[] { return (this.db.prepare('SELECT path FROM docs ORDER BY id').all() as { path: string }[]).map((d) => path.basename(d.path)); }
  load(): void {
    this.vecs =(this.db.prepare('SELECT chunk_id, vec FROM vecs').all() as { chunk_id: number; vec: Buffer }[])
      .map((r) => ({ id: r.chunk_id, v: new Float32Array(r.vec.buffer.slice(r.vec.byteOffset, r.vec.byteOffset + r.vec.byteLength)) }));
  }
  async search(q: string, k = 5): Promise<Snippet[]> {
    this.counters.searches++;
    const terms = q.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [];
    const bm = terms.length ? this.db.prepare('SELECT rowid AS id FROM chunks_fts WHERE chunks_fts MATCH ? ORDER BY bm25(chunks_fts) LIMIT 20').all(terms.map((t) => `"${t}"`).join(' OR ')) as { id: number }[] : [];
    const rank = new Map<number, number>();
    bm.forEach((r, i) => rank.set(r.id, (rank.get(r.id) ?? 0) + 1 / (60 + i + 1)));
    if (this.emb?.ready && this.vecs.length) {
      const [qv] = await this.emb.embed([q], 'query');
      this.vecs.map((x) => ({ id: x.id, s: cosine(qv, x.v) })).sort((a, b) => b.s - a.s).slice(0, 20)
        .forEach((r, i) => rank.set(r.id, (rank.get(r.id) ?? 0) + 1 / (60 + i + 1)));
    }
    // the same text twice (an answers file keeps a phrasing per practice, and copies of one answer would fill the top 3) is
    // one snippet: the slots go to different facts
    const seen = new Set<string>(); const out: Snippet[] = [];
    for (const [id] of [...rank.entries()].sort((a, b) => b[1] - a[1])) {
      if (out.length >= k) break;
      const c = this.db.prepare('SELECT c.text, c.locator, d.path FROM chunks c JOIN docs d ON d.id = c.doc_id WHERE c.id = ?').get(id) as { text: string; locator: string; path: string };
      const key = c.text.trim().toLowerCase(); if (seen.has(key)) continue; seen.add(key);
      out.push({ id: `S${out.length + 1}`, doc: c.path, locator: c.locator, text: c.text });
    }
    return out;
  }
}
