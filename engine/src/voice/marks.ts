// What the window shows on a line whose spoken translation the listener did not hear whole, or that may differ from what was said.
// Kept for the call, so a window opened or reconnected in the middle shows the same marks.
import { journalKeys, type DispositionState, type FinalKey, type VoiceLane } from './interfaces.ts';

export type VoiceMarkKind = 'not_heard' | 'cut_short' | 'maybe_heard' | 'numbers' | 'names';
/** `mark` null takes the mark away. `admission_id` is what Play Again names; null when there is nothing to play again. */
export type VoiceMark = { lane: VoiceLane; admission_id: string | null; seg_ids: string[]; mark: VoiceMarkKind | null; reason: string; at: number };

const MARK_OF: Partial<Record<DispositionState, VoiceMarkKind>> = { unsaid: 'not_heard', faulted: 'not_heard', partial: 'cut_short', uncertain: 'maybe_heard' };
/** marks of each kind kept, the newest */
const KEPT = 200;

/** Two things can be wrong with one line at once: it was not heard, and its translation may be wrong. The window shows one mark per
 *  line, the first of the two; when the phrase is played again the other one is told again, because the doubt still stands. */
export class VoiceMarks {
  private readonly unheard = new Map<string, VoiceMark>();
  private readonly doubts = new Map<string, VoiceMark>();
  private readonly now: () => number;
  constructor(now: () => number = Date.now) { this.now = now; }
  unsaid(e: { lane: VoiceLane; admission_id: string; final_ids: readonly FinalKey[]; reason: string; state: DispositionState }): VoiceMark {
    return this.keep(this.unheard, e.admission_id, { lane: e.lane, admission_id: e.admission_id, seg_ids: e.final_ids.map(journalKeys.final), mark: MARK_OF[e.state] ?? 'not_heard', reason: e.reason, at: this.now() });
  }
  /** What to show for a doubtful translation: null when it is already shown, or when its line says it was not heard. */
  doubt(e: { lane: VoiceLane; final_ids: readonly FinalKey[]; doubt: 'numbers' | 'names' }): VoiceMark | null {
    const seg_ids = e.final_ids.map(journalKeys.final), key = `${e.lane}|${seg_ids.join()}`;
    const known = this.doubts.get(key)?.mark === e.doubt;
    const mark = this.keep(this.doubts, key, { lane: e.lane, admission_id: null, seg_ids, mark: e.doubt, reason: `translation_doubt_${e.doubt}`, at: this.now() });
    return known || [...this.unheard.values()].some((other) => sameLine(mark, other)) ? null : mark;
  }
  /** A phrase is being played again: its mark goes, and a doubt about its words shows; if it fails again, it is marked again. */
  replayed(e: { lane: VoiceLane; admission_id: string }): VoiceMark[] {
    const old = this.unheard.get(e.admission_id);
    if (!old) return [];
    this.unheard.delete(e.admission_id);
    return [{ ...old, mark: null }, ...[...this.doubts.values()].filter((doubt) => sameLine(doubt, old))];
  }
  /** In the order a window applies them: the last one named for a line is the one it shows. */
  all(): VoiceMark[] { return [...this.doubts.values(), ...this.unheard.values()]; }
  clear(): void { this.unheard.clear(); this.doubts.clear(); }
  private keep(marks: Map<string, VoiceMark>, key: string, mark: VoiceMark): VoiceMark {
    marks.delete(key); marks.set(key, mark);
    if (marks.size > KEPT) marks.delete(marks.keys().next().value!);
    return mark;
  }
}
const sameLine = (a: VoiceMark, b: VoiceMark): boolean => a.lane === b.lane && a.seg_ids.some((id) => b.seg_ids.includes(id));
