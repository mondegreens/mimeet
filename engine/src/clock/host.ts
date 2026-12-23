// Host clock in nanoseconds. process.hrtime.bigint() and Swift's mach_absolute_time read the same clock on Apple silicon
// (checked against capture's t_ns). Values stay below 2^53 for ~104 days of uptime, so Number is exact.
export const hostNs = (): number => Number(process.hrtime.bigint());
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
// UUIDv7 (RFC 9562 §5.7): 48-bit Unix ms, version 7, 74 random bits with the RFC variant.
export function uuidv7(nowMs: number = Date.now()): string {
  const b = new Uint8Array(16); globalThis.crypto.getRandomValues(b);
  let t = nowMs; for (let i = 5; i >= 0; i--) { b[i] = t % 256; t = Math.floor(t / 256); }
  b[6] = (b[6]! & 0x0f) | 0x70; b[8] = (b[8]! & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
