// Applying an acknowledged source cut to a final. A word belongs to the side of the cut its end falls on, so the word that
// straddles the cut is kept once, in the first unit after it, and words that ended before the cut were heard in original and are
// not voiced. Offsets come from the exact, ordered provider words inside the immutable text, never from a time midpoint.
import type { MetadataWord, SourceCut, SourceFinal } from './interfaces.ts';

export type CutResult =
  /** timing is still pending: the final waits for its metadata while its source stays retained */
  | { kind: 'pending' }
  /** no timing will come: translated whole, its part before the cut reported as possibly heard in original */
  | { kind: 'whole_unknown_timing'; possibly_heard: boolean }
  /** wholly before the cut */
  | { kind: 'excluded' }
  /** wholly after the cut */
  | { kind: 'whole' }
  /** the part from the first word ending after the cut: text span in UTF-16 offsets of the immutable text */
  | { kind: 'part'; text: string; span: { first: number; end_exclusive: number }; words: MetadataWord[] };

export function cutFinal(final: SourceFinal, words: MetadataWord[] | null, cut: SourceCut): CutResult {
  const ref = final.source_ref;
  if (ref.source_kind !== cut.source_kind) throw new Error('cut_source_kind_mismatch');
  if (ref.capture_epoch < cut.capture_epoch) return { kind: 'excluded' };
  if (ref.capture_epoch > cut.capture_epoch) return { kind: 'whole' };
  const spoken = (words ?? []).filter((w) => w.type === 'word');
  // the words of a later metadata revision resolve a final whose own record still says pending
  if (!spoken.length) {
    if (final.timing.state === 'pending') return { kind: 'pending' };
    return { kind: 'whole_unknown_timing', possibly_heard: final.timing.state !== 'known' || final.timing.range.first < cut.cut_sample };
  }
  const span = { first: Math.min(...spoken.map((w) => w.start_frame)), end_exclusive: Math.max(...spoken.map((w) => w.end_frame)) };
  if (span.end_exclusive <= cut.cut_sample) return { kind: 'excluded' };
  if (span.first >= cut.cut_sample) return { kind: 'whole' };
  const spans = alignWords(final.immutable_text, spoken);
  const keep = spans.findIndex((s) => s.word.end_frame > cut.cut_sample);
  if (keep < 0) return { kind: 'excluded' };
  if (keep === 0) return { kind: 'whole' };
  const first = spans[keep - 1]!.end;
  const begin = first + (final.immutable_text.slice(first).length - final.immutable_text.slice(first).trimStart().length);
  return { kind: 'part', text: final.immutable_text.slice(begin), span: { first: begin, end_exclusive: final.immutable_text.length },
    words: spoken.slice(keep) };
}

/** Each spoken word's UTF-16 span inside the immutable text, found in order. A word missing from the text cannot be aligned. */
export function alignWords(text: string, words: MetadataWord[]): { word: MetadataWord; first: number; end: number }[] {
  let offset = 0;
  return words.map((word) => {
    const needle = word.text.trim();
    const first = needle ? text.indexOf(needle, offset) : -1;
    if (first < 0) throw new Error('source_literal_alignment_unavailable');
    offset = first + needle.length;
    return { word, first, end: offset };
  });
}
