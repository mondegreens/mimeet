import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const POLL_MS = 2;

export async function waitFor(check: () => boolean, boundMs: number, label: string): Promise<void> {
  const deadline = Date.now() + boundMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out after ${boundMs} ms waiting for ${label}`);
    await new Promise<void>((resolve) => setTimeout(resolve, POLL_MS));
  }
}

export async function waitForValue<T>(get: () => T | undefined, boundMs: number, label: string): Promise<T> {
  let found: T | undefined;
  await waitFor(() => { found = get(); return found !== undefined; }, boundMs, label);
  return found as T;
}

export function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
}

export function removeDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

export type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (error: Error) => void };

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

export function field(value: unknown, ...keys: string[]): unknown {
  let current: unknown = value;
  for (const key of keys) {
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

export function textOf(value: unknown): string {
  const direct = field(value, 'text') ?? field(value, 'immutable_text');
  return typeof direct === 'string' ? direct : '';
}

export type TapeEntry = { name: string; payload: unknown; order: number };
type Subscribable = { on(name: string, listener: (payload: never) => void): unknown };

export class EventTape {
  readonly entries: TapeEntry[] = [];
  private counter = 0;

  attach(emitter: unknown, names: readonly string[]): void {
    for (const name of names) {
      (emitter as Subscribable).on(name, (payload: unknown) => {
        this.entries.push({ name, payload, order: this.counter++ });
      });
    }
  }

  named(name: string): unknown[] {
    return this.entries.filter((entry) => entry.name === name).map((entry) => entry.payload);
  }

  count(name: string): number {
    return this.named(name).length;
  }

  async waitForCount(name: string, count: number, boundMs: number): Promise<void> {
    await waitFor(() => this.count(name) >= count, boundMs, `${count} x ${name}`);
  }

  async waitForMatch(name: string, match: (payload: unknown) => boolean, boundMs: number): Promise<unknown> {
    const found = await waitForValue(() => this.named(name).find(match), boundMs, `a matching ${name}`);
    return found;
  }

  orderOf(name: string, match: (payload: unknown) => boolean): number {
    const entry = this.entries.find((candidate) => candidate.name === name && match(candidate.payload));
    return entry === undefined ? -1 : entry.order;
  }
}

export async function quietFor(ms: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

export function reasonOf(error: unknown): string {
  if (error === null || typeof error !== 'object') return String(error);
  const record = error as Record<string, unknown>;
  const direct = record.reason ?? record.code;
  if (typeof direct === 'string') return direct;
  return error instanceof Error ? error.message : JSON.stringify(error);
}
