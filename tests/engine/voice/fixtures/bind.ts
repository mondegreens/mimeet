import { field, reasonOf } from './wait.ts';

type AnyFn = (...args: unknown[]) => unknown;

export function exported(module: object, name: string): AnyFn {
  const value = (module as Record<string, unknown>)[name];
  if (typeof value !== 'function') throw new Error(`the module does not export ${name}`);
  return value as AnyFn;
}

export function construct<T>(module: object, name: string, ...args: unknown[]): T {
  const Constructor = exported(module, name) as unknown as new (...rest: unknown[]) => T;
  return new Constructor(...args);
}

export function constant<T>(module: object, name: string): T {
  const value = (module as Record<string, unknown>)[name];
  if (value === undefined) throw new Error(`the module does not export ${name}`);
  return value as T;
}

export function listOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (value !== null && typeof value === 'object') return Object.keys(value as object);
  return [];
}

export async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('the call was expected to reject and resolved');
}

export function refusalOf(call: () => unknown): string | null {
  let result: unknown;
  try {
    result = call();
  } catch (error) {
    return reasonOf(error);
  }
  if (result === false) return 'refused';
  const ok = field(result, 'ok');
  if (ok === false) return String(field(result, 'reason') ?? field(result, 'error') ?? 'refused');
  return null;
}

export async function refusalOfAsync(call: () => Promise<unknown>): Promise<string | null> {
  let result: unknown;
  try {
    result = await call();
  } catch (error) {
    return reasonOf(error);
  }
  if (result === false) return 'refused';
  const ok = field(result, 'ok');
  if (ok === false) return String(field(result, 'reason') ?? field(result, 'error') ?? 'refused');
  return null;
}

export function applyTunables(base: unknown, overrides: Record<string, unknown>): Record<string, unknown> {
  const copy = JSON.parse(JSON.stringify(base ?? {})) as Record<string, unknown>;
  for (const [dotted, value] of Object.entries(overrides)) {
    const [group, ...rest] = dotted.split('.');
    const name = rest.join('.');
    const container = copy[group];
    if (name.length > 0 && container !== null && typeof container === 'object') (container as Record<string, unknown>)[name] = value;
    else copy[dotted] = value;
  }
  return copy;
}

export function nestedConfig(overrides: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [dotted, value] of Object.entries(overrides)) {
    const parts = dotted.split('.');
    let node = out;
    for (const part of parts.slice(0, -1)) {
      node[part] = (node[part] as Record<string, unknown> | undefined) ?? {};
      node = node[part] as Record<string, unknown>;
    }
    node[parts[parts.length - 1]] = value;
  }
  return out;
}

export function serialized(value: unknown): string {
  return JSON.stringify(value, (_key, item) => (typeof item === 'bigint' ? item.toString() : item)) ?? '';
}
