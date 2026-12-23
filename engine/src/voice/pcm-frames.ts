// Network messages need not end on a PCM frame. Every complete-frame prefix is playable at once; only the incomplete last frame
// (at most one frame minus a byte) waits for the next message.
import { InterfaceError, bytesPerFrame, type PCMFormat } from './interfaces.ts';

export class PCMFrames {
  readonly format: PCMFormat;
  readonly bytesPerFrame: number;
  private residual: Buffer = Buffer.alloc(0);
  /** frames returned so far */
  frames = 0;
  constructor(format: PCMFormat) { this.format = { ...format }; this.bytesPerFrame = bytesPerFrame(format); }
  get residualBytes(): number { return this.residual.length; }
  /** The complete frames this message finishes, in order, contiguous from frame 0. */
  push(bytes: Buffer): { first_frame: number; pcm: Buffer }[] {
    const joined = this.residual.length ? Buffer.concat([this.residual, bytes]) : bytes;
    const complete = joined.length - (joined.length % this.bytesPerFrame);
    this.residual = Buffer.from(joined.subarray(complete));
    if (!complete) return [];
    const first_frame = this.frames;
    this.frames += complete / this.bytesPerFrame;
    return [{ first_frame, pcm: Buffer.from(joined.subarray(0, complete)) }];
  }
  /** End of the stream: a partial frame left over means the provider broke the format. */
  finish(): void { if (this.residual.length) throw new InterfaceError('synthesis_protocol_error', 'incomplete final frame'); }
}
