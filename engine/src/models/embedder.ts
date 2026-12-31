// multilingual-e5-base (int8 ONNX, Xenova@1ec9243, sha256 in its SHA256SUMS; chosen over e5-small: RU→EN paraphrase
// matching 37/40 vs 30/40 with 0 vs 1–4 unrelated matches; 678 MB vs 313 MB footprint) on onnxruntime-node, CPU (
// "query: " / "passage: " prefixes, mean pooling, L2 norm, 384 dims). The XLM-R Unigram tokenizer is implemented here from
// tokenizer.json (NFKC + whitespace collapse, Metaspace "▁" with a leading prefix, Viterbi over piece scores, <s> … </s>).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
const require = createRequire(import.meta.url);
type Ort = typeof import('onnxruntime-node');

export const E5_DIR = path.join(process.env.MC_HOME ?? path.join(os.homedir(), 'Library/Application Support/MeetingCopilot'),
  'models', 'multilingual-e5-base@1ec9243030a27d1a115d5c340572074c125b58b2');

export class UnigramTokenizer {
  // Compact vocab: all pieces in one string + offsets, an open-addressing hash table of piece indexes (FNV-1a), scores in a
  // Float32Array. A JS Map of the 250,002 XLM-R pieces cost ~110 MB of heap; this layout costs ~10 MB.
  private all = ''; private off: Int32Array; private len: Uint8Array; private score: Float32Array; private table: Int32Array; private mask: number;
  private maxLen = 0;
  readonly unkId: number; readonly bos = 0; readonly eos = 2;
  /** vocab.bin layout: u32 n, i32 unk_id, then n × (f32 score, u8 len), then the UTF-16LE text of all pieces. */
  static buildBin(tokenizerJson: string, out: string): void {
    const t = JSON.parse(fs.readFileSync(tokenizerJson, 'utf8'));
    const vocab: [string, number][] = t.model.vocab; const n = vocab.length;
    const head = Buffer.alloc(8 + n * 5); head.writeUInt32LE(n, 0); head.writeInt32LE(t.model.unk_id ?? 3, 4);
    vocab.forEach(([p, sc], i) => { head.writeFloatLE(sc, 8 + i * 5); head.writeUInt8(Math.min(255, p.length), 12 + i * 5); });
    fs.writeFileSync(out + '.tmp', Buffer.concat([head, Buffer.from(vocab.map((v) => v[0]).join(''), 'utf16le')]));
    fs.renameSync(out + '.tmp', out);
  }
  constructor(tokenizerJson: string) {
    const bin = path.join(path.dirname(tokenizerJson), 'vocab.bin');
    // Built once in a short child process, so this process never holds the 17 MB JSON's objects (V8 keeps the pages).
    if (!fs.existsSync(bin)) execFileSync(process.execPath, ['--experimental-strip-types', '-e',
      `import(${JSON.stringify(import.meta.filename)}).then((m) => m.UnigramTokenizer.buildBin(${JSON.stringify(tokenizerJson)}, ${JSON.stringify(bin)}))`], { stdio: 'ignore', env: { ...process.env, MC_NO_MAIN: '1' } });
    const b = fs.readFileSync(bin);
    const n = b.readUInt32LE(0); const unk = b.readInt32LE(4);
    this.off = new Int32Array(n); this.len = new Uint8Array(n); this.score = new Float32Array(n);
    let o = 0;
    for (let i = 0; i < n; i++) { this.score[i] = b.readFloatLE(8 + i * 5); const l = b.readUInt8(12 + i * 5); this.len[i] = l; this.off[i] = o; o += l; if (l > this.maxLen) this.maxLen = l; }
    this.all = b.toString('utf16le', 8 + n * 5);
    let size = 1; while (size < n * 2) size <<= 1;
    this.table = new Int32Array(size).fill(-1); this.mask = size - 1;
    for (let i = 0; i < n; i++) { let h = this.hash(this.all, this.off[i], this.len[i]) & this.mask; while (this.table[h] >= 0) h = (h + 1) & this.mask; this.table[h] = i; }
    this.unkId = unk;
    this.maxLen = Math.min(this.maxLen, 48);
  }
  private hash(s: string, o: number, l: number): number { let h = 0x811c9dc5; for (let i = 0; i < l; i++) { h ^= s.charCodeAt(o + i); h = Math.imul(h, 0x01000193); } return h >>> 0; }
  private find(s: string, o: number, l: number): number {
    let h = this.hash(s, o, l) & this.mask;
    for (let id = this.table[h]; id >= 0; h = (h + 1) & this.mask, id = this.table[h]) {
      if (this.len[id] !== l) continue;
      let eq = true; const po = this.off[id];
      for (let i = 0; i < l; i++) if (this.all.charCodeAt(po + i) !== s.charCodeAt(o + i)) { eq = false; break; }
      if (eq) return id;
    }
    return -1;
  }
  /** The log-probability of the text's best split into pieces. */
  scoreOf(text: string): number { return this.encode(text).slice(1, -1).reduce((sum, id) => sum + this.score[id], 0); }
  encode(text: string, maxTokens = 512): number[] {
    const norm = '▁' + text.normalize('NFKC').replace(/\s+/g, ' ').trim().replace(/ /g, '▁');
    const n = norm.length;
    const best = new Float64Array(n + 1).fill(-Infinity); const back = new Int32Array(n + 1); const bid = new Int32Array(n + 1);
    best[0] = 0;
    for (let i = 0; i < n; i++) {
      if (best[i] === -Infinity) continue;
      let matched = false;
      for (let L = 1; L <= this.maxLen && i + L <= n; L++) {
        const id = this.find(norm, i, L);
        if (id < 0) continue;
        matched = true;
        const sc = best[i] + this.score[id];
        if (sc > best[i + L]) { best[i + L] = sc; back[i + L] = i; bid[i + L] = id; }
      }
      if (!matched && best[i] - 10 > best[i + 1]) { best[i + 1] = best[i] - 10; back[i + 1] = i; bid[i + 1] = this.unkId; }
    }
    const ids: number[] = [];
    for (let j = n; j > 0; j = back[j]) ids.push(bid[j]);
    ids.reverse();
    return [this.bos, ...ids.slice(0, maxTokens - 2), this.eos];
  }
}

export class E5Embedder {
  private ort?: Ort; private session?: import('onnxruntime-node').InferenceSession; private tok?: UnigramTokenizer;
  readonly dir: string; dims = 768; counters = { calls: 0, ms: 0 };
  constructor(dir = E5_DIR) { this.dir = dir; }
  async load(): Promise<void> {
    this.ort = require('onnxruntime-node') as Ort;
    this.tok = new UnigramTokenizer(path.join(this.dir, 'tokenizer.json'));
    this.session = await this.ort.InferenceSession.create(path.join(this.dir, 'model_int8.onnx'), { executionProviders: ['cpu'], intraOpNumThreads: 2 });
  }
  get ready(): boolean { return !!this.session; }
  /** How usual a word is, as the log-probability the tokenizer's vocabulary gives it (learnt from text in about 100 languages):
   *  about -7 for "the", -9 for "как", below -13 for "fee" or "discount". */
  wordScore(word: string): number { return this.tok!.scoreOf(word); }
  /** kind 'query' for questions (symmetric matching uses "query: " on both sides, per the e5 card), 'passage' for documents. */
  async embed(texts: string[], kind: 'query' | 'passage' = 'query'): Promise<Float32Array[]> {
    const t0 = performance.now();
    const ort = this.ort!, s = this.session!;
    const enc = texts.map((t) => this.tok!.encode(`${kind}: ${t}`));
    const L = Math.max(...enc.map((e) => e.length)), B = enc.length;
    const ids = new BigInt64Array(B * L), mask = new BigInt64Array(B * L);
    enc.forEach((e, b) => e.forEach((id, i) => { ids[b * L + i] = BigInt(id); mask[b * L + i] = 1n; }));
    const feeds: Record<string, import('onnxruntime-node').Tensor> = { input_ids: new ort.Tensor('int64', ids, [B, L]), attention_mask: new ort.Tensor('int64', mask, [B, L]) };
    if (s.inputNames.includes('token_type_ids')) feeds.token_type_ids = new ort.Tensor('int64', new BigInt64Array(B * L), [B, L]);
    const out = await s.run(feeds);
    const h = out[s.outputNames[0]]; const D = h.dims[2] as number; const data = h.data as Float32Array;
    const res = enc.map((e, b) => {
      const v = new Float32Array(D);
      for (let i = 0; i < e.length; i++) for (let d = 0; d < D; d++) v[d] += data[(b * L + i) * D + d];
      let nrm = 0; for (let d = 0; d < D; d++) { v[d] /= e.length; nrm += v[d] * v[d]; }
      nrm = Math.sqrt(nrm); for (let d = 0; d < D; d++) v[d] /= nrm;
      return v;
    });
    this.counters.calls++; this.counters.ms += performance.now() - t0;
    return res;
  }
}
export const cosine = (a: Float32Array, b: Float32Array) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
