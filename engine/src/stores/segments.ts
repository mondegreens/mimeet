// Main's in-memory record of a call's transcript evidence. Each recognizer record is kept immutable under its exact identity; which
// records are the canonical transcript is a separate selection, made by the worker's single source owner (admitted lines). Records
// never overwrite or erase each other, so a repeated "yes" with its own identity is two lines, and a later fragment from another
// route never removes an earlier record. Metadata revisions update timing, language and speaker, never the text.
import type { Segment } from '../speech/types.ts';

/** Lines kept in memory per call; older ones stay durable in the transcript file. */
const MAX_RECORDS = 20_000;
const MAX_CONFLICTS = 256;
type MetadataPatch = Pick<Partial<Segment>, 'words' | 'lang' | 'speaker' | 'overlap' | 'first_sample' | 'last_sample' | 'source_timing' | 'master_range' | 'raw_range'>;

export class SegmentStore {
  private readonly evidence = new Map<string, Segment>();
  private readonly metadata = new Map<string, MetadataPatch>();
  private readonly canonical = new Set<string>();
  readonly conflicts: { key: string; immutable_text: string; other_text: string }[] = [];
  counters = { writes: 0, duplicates: 0, conflicts: 0, metadata_updates: 0 };
  /** The record's identity: the worker's durable id; legacy practice lines use the provider index or arrival order in their session. */
  key(s: Segment): string {
    if (s.source_event_id) return s.source_event_id;
    if (s.vendor_segment_index !== undefined) return `${s.channel}|${s.epoch}|${s.session}|i${s.vendor_segment_index}`;
    if (s.arrival_ordinal !== undefined) return `${s.channel}|${s.epoch}|${s.session}|#${s.arrival_ordinal}`;
    return `${s.channel}|${s.epoch}|${s.session}|${s.first_sample}|${s.last_sample}`;
  }
  /** Keeps a new final; the same identity again is a duplicate, and different text under it is retained conflict evidence. */
  put(s: Segment): boolean {
    if (!s.final) return false;
    const k = this.key(s), existing = this.evidence.get(k);
    if (existing) {
      if (existing.text !== s.text) {
        this.counters.conflicts++; this.conflicts.push({ key: k, immutable_text: existing.text, other_text: s.text });
        if (this.conflicts.length > MAX_CONFLICTS) this.conflicts.shift();
      } else this.counters.duplicates++;
      return false;
    }
    this.evidence.set(k, structuredClone(s)); this.counters.writes++;
    if (s.admitted !== false) this.canonical.add(k);
    while (this.evidence.size > MAX_RECORDS) {
      const oldest = this.evidence.keys().next().value!;
      this.evidence.delete(oldest); this.metadata.delete(oldest); this.canonical.delete(oldest);
    }
    return true;
  }
  private view(k: string): Segment | undefined {
    const e = this.evidence.get(k); if (!e) return undefined;
    return { ...structuredClone(e), ...structuredClone(this.metadata.get(k) ?? {}) };
  }
  /** Records of a channel in sample order, canonical ones only unless `withEvidence`. */
  list(channel?: string, withEvidence = false): Segment[] {
    return [...this.evidence.keys()].filter((k) => withEvidence || this.canonical.has(k)).map((k) => this.view(k)!)
      .filter((s) => !channel || s.channel === channel).sort((a, b) => a.first_sample - b.first_sample);
  }
  get(key: string): Segment | undefined { return this.view(key); }
  isCanonical(key: string): boolean { return this.canonical.has(key); }
  updateMetadata(key: string, patch: MetadataPatch): boolean {
    if (!this.evidence.has(key)) return false;
    this.metadata.set(key, { ...this.metadata.get(key), ...structuredClone(patch) }); this.counters.metadata_updates++;
    return true;
  }
}
