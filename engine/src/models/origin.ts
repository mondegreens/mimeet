// Where a model request came from: the line that caused it (seg_id), the card it serves (hint_id),
// the practice turn. Set once where a line enters the engine (main.ts onFinal) and carried by async context to every request it
// causes, so a chain can be rebuilt from the trace without guessing by timing. A request's own SpendTag fields win over the context.
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type Origin = { seg_id?: string; hint_id?: string; turn?: number; src?: string };
export const originStore = new AsyncLocalStorage<Origin>();
/** Runs `fn` with `o` added to the current origin (fields of `o` replace the outer ones). */
export function withOrigin<T>(o: Origin, fn: () => T): T { return originStore.run({ ...(originStore.getStore() ?? {}), ...o }, fn); }
export function currentOrigin(): Origin { return originStore.getStore() ?? {}; }

/** The model trace file: $MC/run/model-trace.jsonl; tests with MC_ANTHROPIC_URL write it only when MC_TRACE_FILE is set. */
export function traceFile(): string {
  return process.env.MC_TRACE_FILE ?? (process.env.MC_ANTHROPIC_URL ? '' : path.join(process.env.MC_HOME ?? path.join(os.homedir(), 'Library/Application Support/MeetingCopilot'), 'run', 'model-trace.jsonl'));
}
/** The trace keeps at most about twice this many bytes: past it the file becomes `.1` (the older `.1` goes) and a new one starts. */
const TRACE_MAX_BYTES = 10 * 1024 * 1024;
/** Appends one row to the trace, rotating it past TRACE_MAX_BYTES. The trace never breaks a call: any error is dropped. */
export function appendTrace(file: string, row: unknown): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try { if (fs.statSync(file).size > TRACE_MAX_BYTES) fs.renameSync(file, `${file}.1`); } catch { /* no trace yet */ }
    fs.appendFileSync(file, JSON.stringify(row) + '\n');
  } catch { /* the trace never breaks a call */ }
}
