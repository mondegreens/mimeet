// Who is talking on the other side, for the window's per-person rows (a waveform per person). Local only:
// copilot-localspeech's voice detector (Silero, `vad`) cuts the call's sound into runs of speech, and its voice prints (CAM++,
// `embed`, the model the transcript's speaker re-link uses) say whose voice each 1.5 s of a run is. Nothing is billed.
// Why not the diarizer: it can hear two similar voices as one;
// the voice prints kept all three apart (13 of 13 turns nearest their own voice), with a thin margin (0.61 same voice at
// worst, 0.59 other voice at best, 0.37 other voice on average). So a print far from everyone (< 0.45) is a new person at
// once; one in the grey zone (0.45–0.6) waits until a second unmatched print agrees with it, and then both runs get the person.
// The first 1.5 s of a run has no verdict yet: the window shows it as "not sure who yet", then moves it to the person.
// A run shorter than 1.5 s ("Right.") gets a person only if one is already speaking in it; otherwise it stays unattributed.
// One voice can still split into two persons: it is not merged by itself, because two different
// voices' centroids came as close as 0.598. The person merges it: giving a second voice a name another voice has
// makes them one person (`alias`), and every row and line follows.
// The speech service's speaker labels decide when it gives them (without a headset the prints alone can
// make several rows per person): every print it calls the same person joins that person's row
// (`labelled`); a print it calls two people is never used to merge them. Without labels the prints alone decide.
import { IdentityTracker } from './identity.ts';

export type Embed = (epoch: number, first: number, last: number) => Promise<Float32Array | null>;
/** What a call keeps of a voice (voices.json): its number and those of the voices joined to it, the name the call gave it, and the speech
 *  service's labels that stand for it. */
export type KeptVoice = { voice: number; joined: number[]; given: string | null; labels: string[] };
/** A voice's print, held in memory by local speech while the call lasts. */
export type VoicePrint = { voice: number; n: number; print: number[] };
export type VoiceSpan = { p: number; a: number; b: number };   // person p spoke from ring sample a to b
type Run = { epoch: number; start: number; ws: number; p: number | null; end?: number };
const WIN = 24_000;                                               // 1.5 s at 16 kHz: the voice-print model's minimum

export const cosine = (x: Float32Array, y: Float32Array): number => {
  let d = 0, a = 0, b = 0; for (let i = 0; i < x.length; i++) { d += x[i] * y[i]; a += x[i] * x[i]; b += y[i] * y[i]; }
  return a && b ? d / Math.sqrt(a * b) : 0;
};

export class VoiceRows {
  /** Same voice at ≥ this cosine (the measured gap lies between 0.59 and 0.61). */
  threshold = 0.6;
  /** Below this a print is nobody known: a new person without waiting for a second print. */
  clearlyNew = 0.45;
  persons: { id: number; c: Float32Array; n: number }[] = [];
  spans: VoiceSpan[] = [];
  /** A voice becomes a row only once it is somebody: it owns a line of the transcript, or 4 s of speech,
   *  so laughs, "uh-huh" over the person's speech and an echo do not each make a row. */
  private voiced = new Set<number>(); private speechSamples = new Map<number, number>();
  static readonly ROW_SPEECH_SAMPLES = 4 * 16_000;
  /** A person merged into another by the person (same name picked): old id → the id that stays. */
  alias = new Map<number, number>();
  counters = { prints: 0, failed: 0, new_persons: 0, unsure: 0, joined: 0 };
  /** The speech service's linked speaker label (p1, p2…) → the person whose row stands for it. */
  private byLabel = new Map<string, number>();
  /** Voices the call knew before this engine started: they have a number and perhaps a name, but no print. */
  private readonly earlier = new Set<number>();
  private run: Run | null = null; private ended: { epoch: number; sample: number } | null = null;
  private pending: { v: Float32Array; a: number; b: number }[] = [];   // grey-zone prints, with the audio they would name
  private busy = false;
  private ident: IdentityTracker;
  private embed: Embed;
  constructor(embed: Embed, expectedNames: string[]) { this.embed = embed; this.ident = new IdentityTracker(expectedNames); }

  /** Remote voice detector events: a run of speech starts or ends at a ring sample. */
  vad(kind: string, epoch: number, sample: number): void {
    if (kind === 'start') {
      // said again with each heartbeat of local speech while they speak: the run already open, or one that has ended, is not opened again
      if (this.run?.epoch === epoch && this.run.start === sample || this.ended?.epoch === epoch && sample < this.ended.sample) return;
      this.run = { epoch, start: sample, ws: sample, p: null }; return;
    }
    this.ended = { epoch, sample };
    const r = this.run; this.run = null; if (!r) return;
    r.end = sample;                                                // a print still on its way extends to here (classify)
    if (r.p !== null && sample > r.ws) this.mark(r.p, r.ws, sample);
  }
  /** Called a few times a second with how far the call's sound has been read: takes a print of each full 1.5 s of a run. */
  tick(position: number): void {
    const r = this.run; if (!r || this.busy || position - r.ws < WIN + 1600) return;
    const a = r.ws, b = r.ws + WIN - 1; r.ws += WIN; this.busy = true;
    void this.classify(r, a, b).finally(() => { this.busy = false; });
  }
  private async classify(r: Run, a: number, b: number): Promise<void> {
    const v = await this.embed(r.epoch, a, b).catch(() => null);
    if (!v) { this.counters.failed++; return; }
    this.counters.prints++;
    const best = this.persons.map((x) => ({ x, c: cosine(x.c, v) })).sort((m, n) => n.c - m.c)[0];
    let p: number | null = null;
    const from = r.p === null ? r.start : a;                     // the run's first print names the run from its start
    if (best && best.c >= this.threshold) {
      p = best.x.id; const k = Math.min(best.x.n, 19);            // a running mean that keeps adapting (the last ~20 prints)
      for (let i = 0; i < v.length; i++) best.x.c[i] = (best.x.c[i] * k + v[i]) / (k + 1);
      best.x.n++;
    } else if (this.persons.length < 8 && (!best || best.c < this.clearlyNew)) {
      p = this.newPerson(v, v);
    } else {
      const twin = this.pending.find((x) => cosine(x.v, v) >= this.threshold);
      if (twin && this.persons.length < 8) {
        p = this.newPerson(twin.v, v); this.pending = this.pending.filter((x) => x !== twin); this.mark(p, twin.a, twin.b);
      } else { this.pending.push({ v, a: from, b: r.end ?? b + 1 }); if (this.pending.length > 4) this.pending.shift(); this.counters.unsure++; }
    }
    if (p === null) return;
    // the run's first window had no verdict: it belongs to whoever this print says (a change of voice inside a run starts at a)
    this.mark(p, from, b + 1);
    if (r.end !== undefined && r.end > b + 1 && r.p === null) this.mark(p, b + 1, r.end);
    r.p = p;
  }
  private newPerson(x: Float32Array, y: Float32Array): number {
    const c = new Float32Array(x.length); for (let i = 0; i < x.length; i++) c[i] = (x[i] + y[i]) / 2;
    // a number is never given twice, not even one whose voice was joined to another: the lines written with it would change their speaker
    const id = Math.max(0, ...this.persons.map((x) => x.id), ...this.alias.keys(), ...this.earlier) + 1; this.persons.push({ id, c, n: x === y ? 1 : 2 }); this.counters.new_persons++; return id;
  }
  private mark(p: number, a: number, b: number): void {
    const covered = this.spans.filter((x) => x.p === p).reduce((n, x) => n + Math.max(0, Math.min(b, x.b) - Math.max(a, x.a)), 0);
    this.speechSamples.set(p, (this.speechSamples.get(p) ?? 0) + Math.max(0, b - a - covered));
    // the same person with at most 1 s between: one span (a backfilled earlier run can arrive after later ones)
    const near = this.spans.find((x) => x.p === p && a <= x.b + 16_000 && b >= x.a - 16_000);
    if (near) { near.a = Math.min(near.a, a); near.b = Math.max(near.b, b); }
    else { this.spans.push({ p, a, b }); this.spans.sort((x, y) => x.a - y.a); }
    if (this.spans.length > 400) this.spans.splice(0, this.spans.length - 400);
  }
  /** The person who holds most of [a, b], or null. */
  personOf(a: number, b: number): number | null {
    const n = new Map<number, number>();
    for (const s of this.spans) { const o = Math.min(b, s.b) - Math.max(a, s.a); if (o > 0) n.set(s.p, (n.get(s.p) ?? 0) + o); }
    return [...n].sort((x, y) => y[1] - x[1])[0]?.[0] ?? null;
  }
  /** Every final in order, the person's too ("Thanks, Anna" names the next voice). Remote finals arrive after the prints of their audio. */
  onFinal(channel: string, a: number, b: number, text: string, segId: string): void {
    const p = channel === 'mic' ? null : this.personOf(a, b);
    const label = channel === 'mic' ? 'owner' : p === null ? null : `voice${p}`;
    if (p !== null) this.voiced.add(this.resolve(p));
    if (label) this.ident.onFinal(label, text, segId);
  }
  click(p: number, name: string): void {
    const n = name.trim(); p = this.resolve(p); if (!n || !(this.earlier.has(p) || this.persons.some((x) => x.id === p))) return;
    const same = [...this.ident.labelToName].find(([l, v]) => l !== `voice${p}` && l.startsWith('voice') && v.name.toLowerCase() === n.toLowerCase());
    if (!same) { this.ident.click(`voice${p}`, n); return; }
    // the same name on a second voice: one person split in two; p joins q (spans, voice print, any name p had goes)
    this.join(p, Number(same[0].slice(5)), false);
  }
  /** A remote final with the speech service's linked label and the print covering its audio (null: none yet). Returns the person
   * the line shows: the label's person; a print first seen on this label becomes it, a later different print joins it, a print
   * that already stands for another label joins nobody (the line then shows the label's person, or none while it has none). */
  labelled(label: string, p: number | null): number | null {
    const out = this.labelledRaw(label, p); if (out !== null) this.voiced.add(this.resolve(out)); return out;
  }
  private labelledRaw(label: string, p: number | null): number | null {
    const have = this.byLabel.get(label), q = have === undefined ? null : this.resolve(have);
    if (p === null || !this.persons.some((x) => x.id === this.resolve(p))) return q;
    const r = this.resolve(p);
    const owner = [...this.byLabel].find(([l, v]) => l !== label && this.resolve(v) === r);
    if (q === null) { if (owner) return null; this.byLabel.set(label, r); return r; }
    if (r !== q && !owner) { this.join(r, q, true); this.counters.joined++; }
    return q;
  }
  /** A label that waited to be known is this person: its lines move to the person's row. */
  relabelled(from: string, to: string): void {
    const waiting = this.byLabel.get(from), known = this.byLabel.get(to); this.byLabel.delete(from);
    if (waiting === undefined) return;
    const p = this.resolve(waiting);
    if (known === undefined) { this.byLabel.set(to, p); return; }
    if (p !== this.resolve(known) && ![...this.byLabel].some(([l, v]) => l !== to && this.resolve(v) === p)) { this.join(p, this.resolve(known), true); this.counters.joined++; }
  }
  /** p joins q: spans, voice print and aliases follow. keepName: p's name moves to q when q has none. */
  private join(p: number, q: number, keepName: boolean): void {
    if (p === q) return;
    const a = this.persons.find((x) => x.id === p); let b = this.persons.find((x) => x.id === q);
    // a voice known from before the engine started is heard again: it takes the print
    if (a && !b && this.earlier.has(q)) { b = { id: q, c: new Float32Array(a.c.length), n: 0 }; this.persons.push(b); }
    if (!a || !b) return;
    for (let i = 0; i < b.c.length; i++) b.c[i] = ((b.c[i] ?? 0) * b.n + (a.c[i] ?? 0) * a.n) / (a.n + b.n);
    b.n += a.n; this.persons = this.persons.filter((x) => x.id !== p);
    if (this.voiced.delete(p)) this.voiced.add(q); this.speechSamples.set(q, (this.speechSamples.get(q) ?? 0) + (this.speechSamples.get(p) ?? 0)); this.speechSamples.delete(p);
    for (const sp of this.spans) if (sp.p === p) sp.p = q;
    for (const [k, v] of this.alias) if (v === p) this.alias.set(k, q);
    this.alias.set(p, q);
    const pn = this.ident.labelToName.get(`voice${p}`);
    if (keepName && pn && !this.ident.labelToName.has(`voice${q}`)) this.ident.labelToName.set(`voice${q}`, pn);
    this.ident.labelToName.delete(`voice${p}`);
  }
  /** Every voice of the call so far, for voices.json. */
  kept(): KeptVoice[] {
    const names = this.names(), ids = new Set([...this.earlier, ...this.persons.map((x) => x.id)]);
    return [...ids].filter((id) => this.resolve(id) === id).sort((a, b) => a - b)
      .map((id) => ({ voice: id, joined: [...this.alias.keys()].filter((k) => this.resolve(k) === id), given: names[String(id)] ?? null, labels: [...this.byLabel].filter(([, v]) => this.resolve(v) === id).map(([label]) => label) }));
  }
  /** An engine started in the middle of a call goes on from the voices the call had: their numbers and names stay theirs. */
  restore(kept: KeptVoice[]): void {
    for (const { voice, joined, given, labels } of kept) {
      this.earlier.add(voice);
      for (const other of joined) this.alias.set(other, voice);
      if (given) this.ident.click(`voice${voice}`, given);
      for (const label of labels) this.byLabel.set(label, voice);
    }
  }
  /** The prints an engine started again in the middle of the call needs to know the voices by. */
  prints(): VoicePrint[] { return this.persons.map((x) => ({ voice: x.id, n: x.n, print: [...x.c].map((v) => Math.round(v * 1e4) / 1e4) })); }
  /** The voices known before the restart are known again; one already heard anew under another number joins its old one. */
  remember(prints: VoicePrint[]): void {
    const heard = [...this.persons];
    for (const { voice, n, print } of prints) if (!this.persons.some((x) => x.id === voice)) { this.earlier.add(voice); this.persons.push({ id: voice, c: Float32Array.from(print), n }); }
    this.persons.sort((x, y) => x.id - y.id);
    for (const x of heard) {
      const known = prints.map((k) => ({ id: k.voice, c: cosine(Float32Array.from(k.print), x.c) })).sort((m, n) => n.c - m.c)[0];
      if (known && known.id !== x.id && known.c >= this.threshold) this.join(x.id, known.id, true);
    }
  }
  resolve(p: number): number { return this.alias.get(p) ?? p; }
  names(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [l, v] of this.ident.labelToName) if (l.startsWith('voice')) out[l.slice(5)] = v.name;
    return out;
  }
  /** What the window needs: the spans that reach into the last `back` samples, the persons in order, their names. */
  view(position: number, back = 10 * 16_000): { spans: VoiceSpan[]; persons: number[]; names: Record<string, string>; aliases: Record<string, number> } {
    const shown = (id: number) => this.voiced.has(id) || (this.speechSamples.get(id) ?? 0) >= VoiceRows.ROW_SPEECH_SAMPLES || this.ident.labelToName.has(`voice${id}`);
    const persons = this.persons.map((x) => x.id).filter(shown); const set = new Set(persons);
    return { spans: this.spans.filter((s) => s.b >= position - back && set.has(s.p)), persons, names: this.names(), aliases: Object.fromEntries(this.alias) };
  }
}
