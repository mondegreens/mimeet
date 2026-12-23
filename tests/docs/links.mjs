// A reader of the README or a guide follows a link that leads nowhere: every relative link must name a file that exists and every
// #anchor a heading of its page (GitHub's slugs); with --external, every web link must answer (HEAD, then GET when refused;
// links that only work once the repository is public, and sites that refuse scripts, are listed apart, not failed).
// A heading, a list or bold text right under a picture shows its raw marks on GitHub: such a line needs an empty line above it.
// LICENSE is written by the public export, so a link to it is fine here. Usage: node tests/docs/links.mjs [--external]
import fs from 'node:fs'; import path from 'node:path';
const files = ['README.md','PRIVACY.md','SECURITY.md','CONTRIBUTING.md','CODE_OF_CONDUCT.md','CHANGELOG.md','ARCHITECTURE.md','THIRD-PARTY-NOTICES.md', ...fs.readdirSync('docs/guide').filter(f=>f.endsWith('.md')).map(f=>'docs/guide/'+f)];
const slug = (h) => h.trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu,'').replace(/\s/g,'-');
const anchorsOf = (f) => new Set(fs.readFileSync(f,'utf8').split('\n').filter(l=>/^#{1,6} /.test(l)).map(l=>slug(l.replace(/^#+ /,''))));
/** A line that ends a picture, paragraph or table written in HTML: GitHub reads on as HTML until an empty line. */
const CLOSES_HTML = /<\/(p|picture|table|div|details)>\s*$/;
const bad = [], ext = new Map();
for (const f of files) {
  const t = fs.readFileSync(f,'utf8');
  const lines = t.split('\n');
  lines.forEach((line, i) => {
    if (i && CLOSES_HTML.test(lines[i - 1]) && line.trim() && !/^\s*</.test(line)) bad.push(`${f}:${i + 1}: no empty line after the HTML above, so this is not read as Markdown: ${line.slice(0, 50)}`);
  });
  const links = [...t.matchAll(/\]\(([^)\s]+)\)|href="([^"]+)"|srcset="([^"]+)"|src="([^"]+)"/g)].map(m=>m[1]||m[2]||m[3]||m[4]);
  for (const l of links) {
    if (/^https?:/.test(l)) { if (!ext.has(l)) ext.set(l, f); continue; }
    if (l.startsWith('mailto:')) continue;
    const [p, a] = l.split('#'); const target = p ? path.normalize(path.join(path.dirname(f), p)) : f;
    if (p && !fs.existsSync(target) && target !== 'LICENSE') { bad.push(`${f}: missing file ${l}`); continue; }
    if (a && target.endsWith('.md') && !anchorsOf(target).has(a)) bad.push(`${f}: missing anchor ${l}`);
  }
}
let okExt = 0; const refused = [];
if (process.argv.includes('--external')) await Promise.all([...ext].map(async ([u, f]) => {
  if (/img\.shields\.io|github\.com\/mondegreens|releases\/latest|security\/advisories/.test(u)) { okExt++; return; }   // live only after the release
  try {
    let r = await fetch(u, { method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(15000), headers: { 'user-agent': 'Mozilla/5.0 link-check' } });
    if ([403, 405, 404].includes(r.status)) r = await fetch(u, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(15000), headers: { 'user-agent': 'Mozilla/5.0 link-check' } });
    if (r.status === 403) refused.push(u); else if (r.status >= 400) bad.push(`${f}: HTTP ${r.status} ${u}`); else okExt++;
  } catch (e) { bad.push(`${f}: no answer ${u} (${String(e.cause?.code ?? e.name)})`); }
}));
console.log(`links: ${files.length} files, ${ext.size} web links${process.argv.includes('--external') ? ` (${okExt} answer, ${refused.length} refuse scripts: ${refused.join(' ')})` : ' (not checked: --external)'}, ${bad.length} broken`);
for (const b of bad) console.log('  ' + b);
// the runner passes a result file as the first argument that is not a flag
const out = process.argv.slice(2).find((a) => !a.startsWith('--'));
if (out) fs.writeFileSync(out, JSON.stringify({ suite: 'docs-links', all: bad.length === 0, files: files.length, broken: bad }, null, 1));

process.exit(bad.length ? 1 : 0);
