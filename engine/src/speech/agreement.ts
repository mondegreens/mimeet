// The local shadow ASR's word agreement with the cloud vendor carrying the call, counted every call, so the
// local fallback is known to work before it is needed. Local and vendor finals share the ring's sample timeline; each
// used vendor final is compared with the local finals that overlap it (word-level edit distance).
export const words = (t: string) => t.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];
export function wordAgreement(x: string[], y: string[]): number {
  if (!x.length && !y.length) return 1;
  const d = Array.from({ length: y.length + 1 }, (_, j) => j);
  for (let i = 1; i <= x.length; i++) { let prev = d[0]!; d[0] = i; for (let j = 1; j <= y.length; j++) { const t = d[j]!; d[j] = Math.min(d[j]! + 1, d[j - 1]! + 1, prev + (x[i - 1] === y[j - 1] ? 0 : 1)); prev = t; } }
  return 1 - d[y.length]! / Math.max(x.length, y.length);
}
type Stat = { pairs: number; sum: number; last: number | null; no_local: number };
export class AgreementMeter {
  private local: Record<string, { a: number; b: number; text: string }[]> = { remote: [], mic: [] };
  readonly stat: Record<string, Stat> = { remote: { pairs: 0, sum: 0, last: null, no_local: 0 }, mic: { pairs: 0, sum: 0, last: null, no_local: 0 } };
  addLocal(channel: string, a: number, b: number, text: string): void { const arr = this.local[channel]; if (!arr) return; arr.push({ a, b, text }); if (arr.length > 200) arr.shift(); }
  /** One used vendor final; returns the agreement, or null when no local final overlaps it. */
  compare(channel: string, first: number, last: number, text: string): number | null {
    const st = this.stat[channel]; if (!st) return null;
    const loc = (this.local[channel] ?? []).filter((l) => l.b >= first && l.a <= last);
    if (!loc.length) { st.no_local++; return null; }
    const v = wordAgreement(words(text), words(loc.map((l) => l.text).join(' '))); st.pairs++; st.sum += v; st.last = +v.toFixed(3); return v;
  }
  summary(): Record<string, Stat & { mean: number | null }> { return Object.fromEntries(Object.entries(this.stat).map(([k, v]) => [k, { ...v, mean: v.pairs ? +(v.sum / v.pairs).toFixed(3) : null }])); }
}
