// Remote alternate transcript formats: a provider may send the same stable final as committed and diarized
// records with shifted bounds. Keep that narrow duplicate guard without collapsing distinct finals from one session.
import { norm } from './echo.ts';

type Seg = { session_id?: string; session?: string; vendor_event_kind?: 'committed' | 'diarized'; vendor_segment_index?: number;
  first_sample: number; last_sample: number; text: string };
/** Same bounded matcher for the known committed/diarized alternate; same-kind finals are distinct transcript records. */
export function isTwin(a: Seg, b: Seg): boolean {
  if ((a.session_id ?? a.session) !== (b.session_id ?? b.session)) return false;
  if (a.vendor_event_kind && b.vendor_event_kind) {
    if (a.vendor_event_kind === b.vendor_event_kind) return false;
    const knownAlternate = (a.vendor_event_kind === 'committed' && b.vendor_event_kind === 'diarized') ||
      (a.vendor_event_kind === 'diarized' && b.vendor_event_kind === 'committed');
    if (!knownAlternate) return false;
    const ai = a.vendor_segment_index, bi = b.vendor_segment_index;
    if (ai !== undefined && bi !== undefined && ai !== bi) return false;
  }
  const lo = Math.max(a.first_sample, b.first_sample), hi = Math.min(a.last_sample, b.last_sample);
  const shorter = Math.min(a.last_sample - a.first_sample, b.last_sample - b.first_sample);
  if (hi <= lo || (hi - lo) < 0.5 * Math.max(shorter, 1)) return false;
  const wa = a.text.split(/\s+/).map(norm).filter(Boolean), wb = b.text.split(/\s+/).map(norm).filter(Boolean);
  const [s, l] = wa.length <= wb.length ? [wa, new Set(wb)] : [wb, new Set(wa)];
  if (!s.length) return true;
  return s.filter((w) => l.has(w)).length / s.length >= 0.6;
}
