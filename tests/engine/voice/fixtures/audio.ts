export function frameByte(frameIndex: number, byteIndex: number): number {
  return (frameIndex * 7 + byteIndex * 13 + 5) & 0xff;
}

export function patternBytes(firstFrame: number, frames: number, bytesPerFrame: number): Buffer {
  const out = Buffer.alloc(frames * bytesPerFrame);
  for (let frame = 0; frame < frames; frame++) {
    for (let b = 0; b < bytesPerFrame; b++) out[frame * bytesPerFrame + b] = frameByte(firstFrame + frame, b);
  }
  return out;
}

export function matchesPattern(bytes: Buffer, firstFrame: number, bytesPerFrame: number): boolean {
  if (bytes.length % bytesPerFrame !== 0) return false;
  const frames = bytes.length / bytesPerFrame;
  for (let frame = 0; frame < frames; frame++) {
    for (let b = 0; b < bytesPerFrame; b++) if (bytes[frame * bytesPerFrame + b] !== frameByte(firstFrame + frame, b)) return false;
  }
  return true;
}

export function fragments(bytes: Buffer, sizes: number[]): Buffer[] {
  const out: Buffer[] = [];
  let at = 0;
  let i = 0;
  while (at < bytes.length) {
    const size = Math.max(1, sizes[i % sizes.length]);
    out.push(bytes.subarray(at, Math.min(bytes.length, at + size)));
    at += size;
    i += 1;
  }
  return out;
}

export const ODD_FRAGMENT_SIZES = [1, 3, 7, 4093, 5, 11, 4001, 2, 9];

export function bytesPerFrameOf(format: { channels: number; encoding: 's16le' | 'f32le' }): number {
  return format.channels * (format.encoding === 'f32le' ? 4 : 2);
}

export const PCM_48K_MONO = { sample_rate: 48000, channels: 1, encoding: 's16le' as const };
export const PCM_48K_STEREO_F32 = { sample_rate: 48000, channels: 2, encoding: 'f32le' as const };
