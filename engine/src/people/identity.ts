// Identity: priors attach to a speaker label only after an identity event — an introduction ("I'm Lori",
// "это Лори"), a form of address answered by that label ("Thanks, Lori" → the next speaker), or the person's click. Until then the
// card carries the "X or Y?" chip. Never by voice across calls (v1).
export type IdentityEvent = { label: string; name: string; kind: 'introduction' | 'address' | 'click'; seg_id: string };
// In any language: a name counts only when it is one the brief expects, found in any of its forms. Whether a line
// gives its speaker's own name or speaks to someone is read from the punctuation the speech services write, not from any language's
// words: a name standing alone between the sentence's edge or a comma and a comma or the sentence's end is someone spoken to
// ("Thanks, John, can you…", "John, can you…", "…, John?"); a name inside a new voice's first lines otherwise is its own ("This is
// Lori from finance", "Lori here", "Я Лори", "ローリです").
import { OWNER_NAMES } from '../owner.ts';
import { nameForm, NO_SPACES } from '../text/locale.ts';
/** A new voice's first lines that can give its name: later, a name in its line is someone it talks about. */
const INTRO_LINES = 2;
/** Unlabelled lines whose introduction waits for its label: a late label comes within a few lines. */
const HEARD_KEEP = 64;
const SEG = new Intl.Segmenter(undefined, { granularity: 'word' });
type Mention = { name: string; spokenTo: boolean };
/** The expected names a line holds, each with whether it stands alone as someone spoken to. */
const COMMA = /^[,，、]$/u, STOP = /^[.!?。！？…]+$/u;
function mentions(text: string, first: Map<string, string>): Mention[] {
  const t = text.normalize('NFC'), segs = [...SEG.segment(t)].filter((x) => x.segment.trim());
  const out: Mention[] = [];
  // a name in a script written without spaces is found as written (the word breaker splits a name it does not know), and the signs
  // beside it decide
  for (const [k, v] of first) {
    if (!NO_SPACES.test(k)) continue;
    for (let i = t.toLocaleLowerCase().indexOf(k); i >= 0; i = t.toLocaleLowerCase().indexOf(k, i + 1)) {
      const prev = t.slice(0, i).trimEnd().slice(-1), next = t.slice(i + k.length).trimStart().slice(0, 1);
      const edgeBefore = !prev || STOP.test(prev) || COMMA.test(prev), edgeAfter = !next || STOP.test(next) || COMMA.test(next);
      out.push({ name: v, spokenTo: edgeBefore && edgeAfter && (COMMA.test(prev) || COMMA.test(next)) });
    }
  }
  segs.forEach((x, i) => {
    if (!x.isWordLike) return;
    const w = x.segment.toLocaleLowerCase(); let name: string | null = null;
    for (const [k, v] of first) if (!NO_SPACES.test(k) && nameForm(w, k)) { name = v; break; }
    if (!name) return;
    const prev = segs[i - 1]?.segment ?? '', next = segs[i + 1]?.segment ?? '';
    const edgeBefore = !prev || /^[.!?。！？…]+$/u.test(prev) || /^[,，、]$/u.test(prev), edgeAfter = !next || /^[,，、.!?。！？…]+$/u.test(next);
    // alone between edges, with a comma on at least one side (a one-word line "Lori." is an answer, not an address)
    out.push({ name, spokenTo: edgeBefore && edgeAfter && (/^[,，、]$/u.test(prev) || /^[,，、]$/u.test(next)) });
  });
  return out;
}

export class IdentityTracker {
  /** expected first names, lower case → as written ("anna" → "Anna") */
  private display = new Map<string, string>();
  private pendingAddress: { name: string; seg_id: string } | null = null;
  private linesOf = new Map<string, number>();
  /** A self-introduction heard on a line whose speaker was not known yet, by line id, until the line's label arrives. */
  private heardOnUnlabelled = new Map<string, string>();
  labelToName = new Map<string, { name: string; kind: IdentityEvent['kind'] }>();
  events: IdentityEvent[] = [];
  // the brief names people in full ("Anna Petrova") while people say first names ("I'm Anna", "Thanks, Anna"): both count, and
  // the chip speaks first names (full names alone would recognise nobody)
  constructor(expectedNames: string[]) {
    for (const n of expectedNames) { const first = n.trim().split(/\s+/)[0] ?? ''; if (first && !this.display.has(first.toLowerCase())) this.display.set(first.toLowerCase(), first); }
  }

  /** Each final in order: speaker label (vendor/diarizer), text, seg id. the person's own lines come with label "owner". */
  onFinal(label: string, text: string, seg_id: string): IdentityEvent | null {
    let ev: IdentityEvent | null = null;
    const ms = this.display.size ? mentions(text, this.display) : [];
    if (label !== 'owner' && label !== 'remote') {
      const n = (this.linesOf.get(label) ?? 0) + 1; this.linesOf.set(label, n);
      const own = ms.find((m) => !m.spokenTo);
      if (own && n <= INTRO_LINES) ev = { label, name: own.name, kind: 'introduction', seg_id };
      if (!ev && this.pendingAddress && this.pendingAddress.seg_id !== seg_id) ev = { label, name: this.pendingAddress.name, kind: 'address', seg_id };
    }
    if (label === 'remote') {
      // the other side's speaker is often named only later (with the timestamps): keep what this line says about who speaks
      const own = ms.find((m) => !m.spokenTo);
      if (own) { this.heardOnUnlabelled.set(seg_id, own.name); if (this.heardOnUnlabelled.size > HEARD_KEEP) this.heardOnUnlabelled.delete(this.heardOnUnlabelled.keys().next().value!); }
    }
    this.pendingAddress = null;
    const to = ms.find((m) => m.spokenTo && !OWNER_NAMES.includes(m.name.toLowerCase()));
    if (to) this.pendingAddress = { name: to.name, seg_id };
    if (ev && !this.labelToName.has(label) && ![...this.labelToName.values()].some((v) => v.name === ev!.name)) { this.labelToName.set(label, { name: ev.name, kind: ev.kind }); this.events.push(ev); return ev; }
    return null;
  }
  /** A line's speaker label that arrives after the line: it counts as that speaker's line, and a self-introduction heard on it
   *  names the speaker, by the same rules as a label that came with the line. */
  onLabel(label: string, seg_id: string): IdentityEvent | null {
    if (label === 'owner' || label === 'remote') return null;
    const n = (this.linesOf.get(label) ?? 0) + 1; this.linesOf.set(label, n);
    const name = this.heardOnUnlabelled.get(seg_id); this.heardOnUnlabelled.delete(seg_id);
    if (!name || n > INTRO_LINES || this.labelToName.has(label) || [...this.labelToName.values()].some((v) => v.name === name)) return null;
    const ev: IdentityEvent = { label, name, kind: 'introduction', seg_id };
    this.labelToName.set(label, { name, kind: 'introduction' }); this.events.push(ev);
    return ev;
  }
  /** A voice nobody has named yet, still within its first lines (where a self-introduction is), for a reading by the model. */
  unnamedNew(label: string): boolean { return label !== 'owner' && label !== 'remote' && !this.labelToName.has(label) && (this.linesOf.get(label) ?? 0) <= INTRO_LINES; }
  /** A name the model read in a voice's own first lines (people/introduction.ts): the same rules as one heard here, one name per voice. */
  fromModel(label: string, name: string, seg_id: string): IdentityEvent | null {
    if (this.labelToName.has(label) || [...this.labelToName.values()].some((v) => v.name.toLowerCase() === name.toLowerCase())) return null;
    const ev: IdentityEvent = { label, name, kind: 'introduction', seg_id };
    this.labelToName.set(label, { name, kind: 'introduction' }); this.events.push(ev); return ev;
  }
  click(label: string, name: string): void { this.labelToName.set(label, { name, kind: 'click' }); this.events.push({ label, name, kind: 'click', seg_id: '' }); }
  /** Chip text for an unlinked label ("Lori or John?"). */
  chip(label: string): string | null {
    if (this.labelToName.has(label)) return null;
    const taken = new Set([...this.labelToName.values()].map((v) => v.name.toLowerCase()));
    const left = [...this.display.keys()].filter((n) => !taken.has(n)).map((n) => this.display.get(n) ?? cap(n));
    return left.length >= 2 ? `${left[0]} or ${left[1]}?` : left.length === 1 ? `${left[0]}?` : null;
  }
}
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
