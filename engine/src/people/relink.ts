// In-call speaker re-link. Remote people get call-local keys (p1, p2, …); vendor labels are
// scoped to their speech session, so a label reset (new session, failover, rotation, local↔cloud switch) leaves the new
// labels unlinked. An unlinked label is "re-link pending": no people-layer or profile evidence is written for it until it
// is linked, in this order: (1) cosine similarity of its call-local voice embedding (CAM++, from copilot-localspeech) to a
// known person's, above τ with a margin over the next best;
// (2) a name: an introduction or form of address the identity tracker links to the label; (3) one click on the chip.
// Voice embeddings live only in memory for this call and are dropped at its end; never used across calls.
import { EventEmitter } from 'node:events';

export type Span = { session: string; label: string; epoch: number; first_sample: number; last_sample: number };
type Person = { key: string; emb: Float32Array | null; n: number; lastEmbedAt: number };
type Pending = { rawKey: string; tries: number; finals: number; inFlight: boolean; chipId: string | null };

const cos = (a: Float32Array, b: Float32Array) => { let d = 0, na = 0, nb = 0; for (let i = 0; i < a.length; i++) { d += a[i]! * b[i]!; na += a[i]! * a[i]!; nb += b[i]! * b[i]!; } return d / (Math.sqrt(na * nb) || 1); };

export class SpeakerLinker extends EventEmitter {
  private persons: Person[] = [];
  private map = new Map<string, string>();               // `${session}|${label}` → person key
  private pending = new Map<string, Pending>();
  private sessions = new Set<string>();
  counters = { resets: 0, persons: 0, auto: 0, by_name: 0, asked: 0, picked: 0, new_person: 0, failed: 0, embed_errors: 0 };
  private readonly o: { embed: (s: Span) => Promise<Float32Array | null>; tau?: number; margin?: number; maxTries?: number; minSamples?: number; refreshMs?: number; nameOf?: (key: string) => string | null };
  constructor(o: SpeakerLinker['o']) { super(); this.o = o; }
  private get tau() { return this.o.tau ?? 0.7; }

  /** The person key for this final's speaker, or a pending key; linked keys may carry people evidence, pending never. */
  resolve(s: Span): { key: string; linked: boolean } {
    const raw = `${s.session}|${s.label}`;
    if (!this.sessions.has(s.session)) { if (this.sessions.size) { this.counters.resets++; this.emit('reset', { session: s.session }); } this.sessions.add(s.session); }
    const known = this.map.get(raw);
    if (known) { this.refreshEmbedding(known, s); return { key: known, linked: true }; }
    if (this.sessions.size === 1 || !this.persons.length) {      // the first session: every label is a new person
      const key = this.newPerson(); this.map.set(raw, key); this.emit('mapped', { raw, key }); this.refreshEmbedding(key, s); return { key, linked: true };
    }
    let p = this.pending.get(raw); if (!p) { p = { rawKey: raw, tries: 0, finals: 0, inFlight: false, chipId: null }; this.pending.set(raw, p); }
    p.finals++;
    if (!p.inFlight && p.tries < (this.o.maxTries ?? 3) && s.last_sample + 1 - s.first_sample >= (this.o.minSamples ?? 24_000)) void this.tryVoice(p, s);
    else if (!p.inFlight && p.finals >= 4) this.ask(p);           // only short phrases: no voice to compare, ask
    return { key: `pending:${raw}`, linked: false };
  }

  /** (2) an identity event named this pending label: link it to the person with that name. */
  byName(pendingKey: string, name: string): boolean {
    const raw = pendingKey.replace(/^pending:/, ''); if (!this.pending.has(raw)) return false;
    const person = this.persons.find((x) => this.o.nameOf?.(x.key)?.toLowerCase() === name.toLowerCase());
    if (!person) return false;
    this.link(raw, person.key, 'name'); this.counters.by_name++; return true;
  }
  /** (3) the chip: a known name, or "Someone new". */
  pick(chipId: string, choice: string): boolean {
    const p = [...this.pending.values()].find((x) => x.chipId === chipId); if (!p) return false;
    const person = this.persons.find((x) => (this.o.nameOf?.(x.key) ?? x.key).toLowerCase() === choice.toLowerCase());
    if (person) { this.link(p.rawKey, person.key, 'click'); this.counters.picked++; }
    else { const key = this.newPerson(); this.link(p.rawKey, key, 'new'); this.counters.new_person++; }
    return true;
  }
  /** After an engine restart mid-call: the label→person map from the call's log (voice vectors are not kept: they rebuild). */
  restore(entries: { raw: string; key: string }[]): void {
    for (const e of entries) {
      this.map.set(e.raw, e.key); this.sessions.add(e.raw.slice(0, e.raw.lastIndexOf('|')));
      const n = Number(e.key.replace(/^p/, '')); while (this.persons.length < n) this.persons.push({ key: `p${this.persons.length + 1}`, emb: null, n: 0, lastEmbedAt: 0 });
    }
    this.counters.persons = this.persons.length;
  }
  /** At call end: chips nobody answered count as failed re-links; embeddings are dropped (call-local only). */
  end(): void { this.counters.failed += this.pending.size; this.pending.clear(); for (const p of this.persons) p.emb = null; }
  pendingCount(): number { return this.pending.size; }

  private newPerson(): string { const key = `p${this.persons.length + 1}`; this.persons.push({ key, emb: null, n: 0, lastEmbedAt: 0 }); this.counters.persons++; return key; }
  private link(raw: string, key: string, how: 'voice' | 'name' | 'click' | 'new'): void {
    const p = this.pending.get(raw); this.pending.delete(raw); this.map.set(raw, key); this.emit('mapped', { raw, key });
    this.emit('relinked', { from: `pending:${raw}`, to: key, how, chip_id: p?.chipId ?? null });
  }
  /** Linked speakers keep a running mean of their voice vectors (one span per refresh interval, ≤ 8 spans). */
  private refreshEmbedding(key: string, s: Span): void {
    const p = this.persons.find((x) => x.key === key); if (!p || p.n >= 8 || s.last_sample + 1 - s.first_sample < (this.o.minSamples ?? 24_000)) return;
    const now = Date.now(); if (now - p.lastEmbedAt < (this.o.refreshMs ?? 20_000)) return; p.lastEmbedAt = now;
    void this.o.embed(s).then((v) => { if (!v) { this.counters.embed_errors++; return; } p.emb = p.emb ? p.emb.map((x, i) => (x * p.n + v[i]!) / (p.n + 1)) : v; p.n++; });
  }
  private async tryVoice(p: Pending, s: Span): Promise<void> {
    p.inFlight = true; p.tries++;
    const v = await this.o.embed(s).catch(() => null); p.inFlight = false;
    if (!this.pending.has(p.rawKey)) return;                         // linked meanwhile (by name or click)
    if (!v) { this.counters.embed_errors++; } else {
      const scored = this.persons.filter((x) => x.emb).map((x) => ({ key: x.key, sim: cos(v, x.emb!) })).sort((a, b) => b.sim - a.sim);
      const best = scored[0], next = scored[1];
      if (best && best.sim >= this.tau && best.sim - (next?.sim ?? -1) >= (this.o.margin ?? 0.08)) { this.link(p.rawKey, best.key, 'voice'); this.counters.auto++; return; }
    }
    if (p.tries >= (this.o.maxTries ?? 3)) this.ask(p);
  }
  /** Ask once per pending label (the "Lori or John?" chip). */
  private ask(p: Pending): void {
    if (p.chipId) return;
    p.chipId = `relink-${this.counters.asked + 1}-${Date.now()}`; this.counters.asked++;
    const names = this.persons.map((x) => this.o.nameOf?.(x.key) ?? x.key);
    this.emit('chip', { id: p.chipId, kind: 'relink', text: `Who is speaking now? ${names.slice(0, 3).join(' or ')}`, choices: [...names.slice(0, 3), 'Someone new'] });
  }
}
