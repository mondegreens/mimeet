// Which cards the window shows. A warning or an answer is never held back; steer and coaching show at most once per 3 minutes
// each, and what was held back is counted per class. A card moves to "for later" after 2 s of the person's own speech, 5 of
// their words, or words that repeat its lead; a deeper card has its own place and never does. An unpinned answer stays until a
// newer one replaces it or 5 minutes pass, a tip stays 60 s, any other card 20 s.
import { EventEmitter } from 'node:events';
import { contentWords } from '../text/words.ts';

export type CardClass = 'must_warn' | 'answer' | 'steer' | 'coaching' | 'deeper';
export type BoardCard = { hint_id: string; cls: CardClass; lead: string; shownAt: number; pinned: boolean; ownerMs: number; ownerWords: number; state: 'shown' | 'for_later' | 'faded' };
const norm = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2);
// words that carry the topic, in any language: short function words ("the", "und", "что") are left out by length, not by a list
const content = (s: string) => norm(s).filter((w) => [...w].length >= 5);

export class CardBoard extends EventEmitter {
  cards = new Map<string, BoardCard>();
  private lastShown: Partial<Record<CardClass, number>> = {};
  suppressed: Record<CardClass, number> = { must_warn: 0, answer: 0, steer: 0, coaching: 0, deeper: 0 };
  counters = { shown: 0, collapsed: 0, faded: 0 };

  show(hint_id: string, cls: CardClass, lead: string, nowMs = Date.now()): boolean {
    if ((cls === 'steer' || cls === 'coaching') && this.lastShown[cls] !== undefined && nowMs - this.lastShown[cls]! < 180_000) {
      this.suppressed[cls]++; this.emit('suppressed', { hint_id, cls }); return false;
    }
    this.lastShown[cls] = nowMs;
    if (cls === 'answer') for (const c of this.cards.values()) if (c.cls === 'answer' && c.state === 'shown' && !c.pinned && c.hint_id !== hint_id) { c.state = 'faded'; this.counters.faded++; this.emit('card', { hint_id: c.hint_id, cls: c.cls, state: 'faded', reason: 'replaced' }); }
    this.cards.set(hint_id, { hint_id, cls, lead, shownAt: nowMs, pinned: false, ownerMs: 0, ownerWords: 0, state: 'shown' });
    this.counters.shown++; this.emit('card', { hint_id, cls, state: 'shown' });
    return true;
  }
  setLead(hint_id: string, lead: string): void { const c = this.cards.get(hint_id); if (c) c.lead = lead; }
  has(hint_id: string): boolean { return this.cards.has(hint_id); }
  /** A card that is gone (withdrawn, failed, dismissed, nothing to answer): never faded or set aside later. */
  drop(hint_id: string): void { this.cards.delete(hint_id); }
  pin(hint_id: string, on = true): void { const c = this.cards.get(hint_id); if (c) c.pinned = on; }

  /** A final on the mic channel, with its speech duration and when that speech started (wall ms). Stale rule:
   *  a must-warn card is never collapsed by the person talking (it must stay until the person dismisses it or it fades); speech that started
   *  before a card was shown does not count for that card; the overlap test uses content words, two of them (or most of a
   *  short lead), never "the" or "you". */
  /** `hold`: a card the person is answering point by point (the points form) stays while it has points the person has not made yet. */
  onOwnerFinal(text: string, speechMs: number, nowMs = Date.now(), speechStartMs = nowMs - speechMs, hold: (hintId: string) => boolean = () => false): void {
    const words = new Set(content(text));
    for (const c of this.cards.values()) {
      if (c.state !== 'shown' || c.cls === 'deeper' || c.cls === 'must_warn') continue;
      if (speechStartMs < c.shownAt || hold(c.hint_id)) continue;
      c.ownerMs += speechMs; c.ownerWords += contentWords(text);
      const lw = content(c.lead); const shared = lw.filter((w) => words.has(w)).length;
      const overlap = shared >= 2 || (lw.length > 0 && lw.length <= 2 && shared === lw.length);
      if (c.ownerMs >= 2000 || c.ownerWords >= 5 || overlap) {
        c.state = 'for_later'; this.counters.collapsed++;
        this.emit('card', { hint_id: c.hint_id, cls: c.cls, state: 'for_later', reason: overlap ? 'lead_overlap' : c.ownerMs >= 2000 ? 'owner_2s' : 'owner_5_words', at: nowMs });
      }
    }
  }
  tick(nowMs = Date.now()): void {
    const life = (c: BoardCard) => c.cls === 'answer' ? 300_000 : c.cls === 'steer' || c.cls === 'coaching' ? 60_000 : 20_000;
    for (const c of this.cards.values()) if (c.state === 'shown' && !c.pinned && nowMs - c.shownAt >= life(c)) {
      c.state = 'faded'; this.counters.faded++; this.emit('card', { hint_id: c.hint_id, cls: c.cls, state: 'faded' });
    }
  }
}
