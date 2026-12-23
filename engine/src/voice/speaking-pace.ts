// How fast a side's voice speaks its translations. A translation is often longer than what was said, and a voice that needs more
// time than the person falls further behind with every phrase. So the voice keeps the person's own pace: it is sped up by as much
// as its phrases have lately run longer than theirs, and never past a pace that still sounds like ordinary speech. What waits in
// the queue plays no part in it. The pace is the person's, so it stays when translation is turned off and on or changes language:
// begun anew each time, the first phrases after a switch would be slow and everything said after them would wait.

/** How much of the evidence stays when a new phrase is added. */
const KEPT = 0.8;
/** Less speech than this says nothing about a pace. */
const ENOUGH_MS = 3000;
/** Steps the ear does not notice between two phrases. */
const STEP = 0.05;

export class SpeakingPace {
  private readonly max: () => number;
  private saidMs = 0;
  private voicedMs = 0;
  constructor(max: () => number) { this.max = max; }
  /** One phrase whose sound is complete: how long the person spoke and how long the voice does. */
  note(saidMs: number, voicedMs: number): void {
    if (!(saidMs > 0) || !(voicedMs > 0)) return;
    this.saidMs = this.saidMs * KEPT + saidMs;
    this.voicedMs = this.voicedMs * KEPT + voicedMs;
  }
  /** The speed for the next phrase. */
  speed(): number {
    if (this.saidMs < ENOUGH_MS) return 1;
    const steps = Math.round((Math.min(this.max(), Math.max(1, this.voicedMs / this.saidMs)) - 1) / STEP);
    return Number((1 + steps * STEP).toFixed(2));
  }
}
