// PDFs without Homebrew, on this Mac, no network: a two-page PDF made here is indexed the way a
// meeting's files are (stores/materials.ts), once with no pdftotext on PATH (a Mac with no Homebrew: macOS's own PDFKit through the
// launcher, `copilot pdf-text`) and once with Homebrew installed (pdftotext first, unchanged). Needs swift/.build/release.
// Success criteria, set before the run:
//  F1  no pdftotext: the PDF is indexed, not skipped; page two's text is found, its locator covering page 2 (#p2 or #p1-2)
//  F2  with pdftotext (where installed): the same text and locator (the person's indexes do not change)
//  F3  a file that is not a PDF inside is skipped with a reason, never a crash
// Usage: node --experimental-strip-types tests/engine/pdf.ts <out.json>
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MATERIALS = path.resolve(import.meta.dirname, '../../engine/src/stores/materials.ts');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-pdf-'));

/** A minimal two-page PDF (Helvetica text), its cross-reference table computed byte by byte. */
function makePdf(pages: string[]): Buffer {
  const objs: string[] = [];
  const kids = pages.map((_, i) => `${3 + i * 2} 0 R`).join(' ');
  objs.push('<< /Type /Catalog /Pages 2 0 R >>');
  objs.push(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);
  const font = 3 + pages.length * 2;
  pages.forEach((t, i) => {
    const stream = `BT /F1 18 Tf 72 720 Td (${t.replace(/[()\\]/g, '\\$&')}) Tj ET`;
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${4 + i * 2} 0 R >>`);
    objs.push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
  });
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  let out = '%PDF-1.4\n'; const offs: number[] = [];
  objs.forEach((o, i) => { offs.push(Buffer.byteLength(out)); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out);
}

/** Index these files in a fresh process with this PATH; returns the chunks and the skipped files. */
function index(files: string[], PATH: string): { chunks: { text: string; locator: string }[]; skipped: { file: string; reason: string }[] } {
  const db = path.join(fs.mkdtempSync(path.join(dir, 'ix-')), 'index.sqlite');
  const code = `const { MaterialsIndex } = await import(${JSON.stringify(MATERIALS)}); const m = new MaterialsIndex(${JSON.stringify(db)}, ${JSON.stringify(dir)});
    const r = await m.build(${JSON.stringify(files)}); const chunks = m.db.prepare('SELECT text, locator FROM chunks').all(); m.db.close();
    process.stdout.write(JSON.stringify({ chunks, skipped: r.skipped }));`;
  return JSON.parse(execFileSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', code], { env: { ...process.env, PATH }, encoding: 'utf8' }));
}

const results: { id: string; status: 'PASS' | 'FAIL'; what: string; detail: unknown }[] = [];
const check = (id: string, what: string, ok: boolean, detail: unknown) => { results.push({ id, status: ok ? 'PASS' : 'FAIL', what, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${what} ${JSON.stringify(detail)}`); };
try {
  const pdf = path.join(dir, 'terms.pdf'); fs.writeFileSync(pdf, makePdf(['Discount terms', 'The volume discount is twelve percent']));
  const bad = path.join(dir, 'broken.pdf'); fs.writeFileSync(bad, 'this is not a PDF at all');
  const bare = '/usr/bin:/bin:/usr/sbin:/sbin';   // no Homebrew: no pdftotext
  const hasPoppler = (() => { try { execFileSync('pdftotext', ['-v'], { stdio: 'ignore' }); return true; } catch { return false; } })();
  const page2 = (l: string | undefined) => !!l && /#p(2|1-2)$/.test(l);
  const a = index([pdf], bare); const p2 = a.chunks.find((c) => /twelve percent/.test(c.text));
  check('F1', 'no pdftotext: indexed, page two found with its page', a.skipped.length === 0 && !!p2 && page2(p2.locator), { skipped: a.skipped, found: p2 ?? null, chunks: a.chunks.length });
  if (hasPoppler) {
    const b = index([pdf], process.env.PATH ?? ''); const q2 = b.chunks.find((c) => /twelve percent/.test(c.text));
    check('F2', 'with pdftotext: page two found with its page, as before', b.skipped.length === 0 && !!q2 && page2(q2.locator), { found: q2 ?? null });
  } else console.log('skipped F2: pdftotext is not installed here');
  const c = index([bad], bare);
  check('F3', 'not a PDF inside: skipped with a reason', c.chunks.length === 0 && c.skipped.length === 1 && !!c.skipped[0]!.reason, c.skipped);
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
const all_pass = results.length > 0 && results.every((r) => r.status === 'PASS');
const out = process.argv[2]; if (out) fs.writeFileSync(out, JSON.stringify({ suite: 'pdf', all_pass, results }, null, 1));
process.exit(all_pass ? 0 : 1);
