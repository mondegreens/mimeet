// The lane's outbound recognizer audio, kept exactly as sent: capture masks command audio before it writes the processed ring, so
// these bytes are already masked, and a reconnect or a new session resends them unchanged instead of rebuilding audio from a ring.
import type { WireChunk } from '../../voice/source-events.ts';

export class WireReplay {
  private readonly chunks: WireChunk[] = [];
  private readonly retentionFrames: number;
  constructor(retentionMs: number, sampleRate: number) { this.retentionFrames = Math.round(retentionMs * sampleRate / 1000); }
  add(chunk: WireChunk): void {
    const last = this.chunks.at(-1);
    if (last && (chunk.capture_epoch !== last.capture_epoch || chunk.range.first !== last.range.end_exclusive)) this.chunks.length = 0;
    this.chunks.push(chunk);
    const newest = chunk.range.end_exclusive;
    while (this.chunks.length > 1 && newest - this.chunks[0]!.range.end_exclusive >= this.retentionFrames) this.chunks.shift();
  }
  /** The first sample still retained, or null when nothing is. */
  get oldest(): number | null { return this.chunks[0]?.range.first ?? null; }
  get newest(): number | null { return this.chunks.at(-1)?.range.end_exclusive ?? null; }
  /** Every retained chunk that holds audio from `sample` on, the chunk containing it included, in order. */
  from(sample: number): WireChunk[] { return this.chunks.filter((c) => c.range.end_exclusive > sample); }
  clear(): void { this.chunks.length = 0; }
}
