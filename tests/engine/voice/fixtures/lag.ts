export type LagReport = { maxGapMs: number; ticks: number; elapsedMs: number };

export async function measureLag<T>(run: () => Promise<T>, tickMs = 5): Promise<{ result: T; lag: LagReport }> {
  let last = process.hrtime.bigint();
  let maxGap = 0;
  let ticks = 0;
  const started = last;
  const timer = setInterval(() => {
    const now = process.hrtime.bigint();
    maxGap = Math.max(maxGap, Number(now - last) / 1e6);
    last = now;
    ticks += 1;
  }, tickMs);
  try {
    const result = await run();
    const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
    return { result, lag: { maxGapMs: maxGap, ticks, elapsedMs: elapsed } };
  } finally { clearInterval(timer); }
}
