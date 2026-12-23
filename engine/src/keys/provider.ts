// Vendor keys for every process that needs them: the Keychain read is asynchronous and bounded, a key never appears in arguments,
// environment or logs, and importing this module starts nothing and reads nothing. The engine reads its snapshot once at start;
// the voice worker asks the running engine for that snapshot over its private socket and falls back to its own Keychain read,
// one vendor at a time, so a slow or missing key holds only the feature that needs it.
import { execFile } from 'node:child_process';

export const KEY_ACCOUNTS = ['anthropic', 'elevenlabs', 'deepgram', 'soniox', 'pokee'] as const;
export type KeyAccount = typeof KEY_ACCOUNTS[number];
export const VOICE_KEY_ACCOUNTS = ['elevenlabs', 'soniox', 'deepgram', 'anthropic'] as const;
export type VoiceKeyAccount = typeof VOICE_KEY_ACCOUNTS[number];
export type KeyReason = 'key_missing' | 'key_read_timeout';
export type KeyRead = { key: string | null; reason: KeyReason | null };

const KEYCHAIN_SERVICE = 'meeting-copilot';
/** The Keychain read bound: a locked Keychain or an access prompt must never hold a start. */
export const KEYCHAIN_TIMEOUT_MS = 5000;
/** How long the worker waits for the engine's snapshot before reading the Keychain itself. */
export const MAIN_KEYS_TIMEOUT_MS = 1000;
const KEYCHAIN_OUTPUT_BYTES = 65_536;

const isAccount = (name: string): name is KeyAccount => (KEY_ACCOUNTS as readonly string[]).includes(name);

/** Arguments of one vendor-scoped read, or null when nothing may be read. Under COPILOT_TEST only the keychain file the test names
 *  in MC_KEYCHAIN is read, so a test never reaches the person's own keys and never sends them to a service. */
export function keychainArgs(account: KeyAccount): string[] | null {
  const args = ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account, '-w'];
  if (process.env.COPILOT_TEST !== '1') return args;
  return process.env.MC_KEYCHAIN ? [...args, process.env.MC_KEYCHAIN] : null;
}

/** One vendor's key from the Keychain, never blocking the event loop: absent, refused or timed out is a reason, never a throw. */
export function readKeychainKey(account: KeyAccount, timeoutMs = KEYCHAIN_TIMEOUT_MS): Promise<KeyRead> {
  const args = keychainArgs(account);
  if (!args) return Promise.resolve({ key: null, reason: 'key_missing' });
  return new Promise((resolve) => {
    execFile('/usr/bin/security', args, { timeout: timeoutMs, maxBuffer: KEYCHAIN_OUTPUT_BYTES, encoding: 'utf8' }, (error, stdout) => {
      if (error) { resolve({ key: null, reason: error.killed ? 'key_read_timeout' : 'key_missing' }); return; }
      const key = stdout.trim();
      resolve(key ? { key, reason: null } : { key: null, reason: 'key_missing' });
    });
  });
}

/** The engine's keys, read once: what a feature asks before a request, and what the voice worker receives over its socket. */
export class KeySnapshot {
  private readonly reads: ReadonlyMap<KeyAccount, KeyRead>;
  private constructor(reads: Map<KeyAccount, KeyRead>) { this.reads = reads; }
  static async load(accounts: readonly KeyAccount[] = KEY_ACCOUNTS): Promise<KeySnapshot> {
    const reads = await Promise.all(accounts.map(async (account) => [account, await readKeychainKey(account)] as const));
    return new KeySnapshot(new Map(reads));
  }
  /** The key, or '' when it is missing. */
  get(account: KeyAccount): string { return this.reads.get(account)?.key ?? ''; }
  reason(account: KeyAccount): KeyReason | null { return this.reads.get(account)?.reason ?? 'key_missing'; }
  missing(): KeyAccount[] { return [...this.reads].filter(([, r]) => !r.key).map(([account]) => account); }
  /** The present keys among the vendors asked for; an unknown vendor name is ignored. */
  select(accounts: readonly string[]): Partial<Record<KeyAccount, string>> {
    const out: Partial<Record<KeyAccount, string>> = {};
    for (const account of accounts) if (isAccount(account)) { const key = this.get(account); if (key) out[account] = key; }
    return out;
  }
}

/** Asks the running engine for keys; rejects or returns fewer keys when the engine is not connected or does not answer in time. */
export type EngineKeySource = (accounts: readonly VoiceKeyAccount[], timeoutMs: number) => Promise<Partial<Record<VoiceKeyAccount, string>>>;

/** The engine's answer, or nothing once the bound passes, the request fails or the answer is not a key record: a source that never
 *  settles or answers badly cannot hold the lane. */
function withinBound(answer: Promise<Partial<Record<VoiceKeyAccount, string>>>, boundMs: number): Promise<Partial<Record<VoiceKeyAccount, string>>> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({}), boundMs);
    answer.then((keys) => { clearTimeout(timer); resolve(keys && typeof keys === 'object' ? keys : {}); }, () => { clearTimeout(timer); resolve({}); });
  });
}

/** The voice worker's keys: each vendor resolved once and on its own, first from the engine's snapshot, else from the Keychain. */
export class WorkerKeys {
  private readonly fromEngine: EngineKeySource;
  private readonly pending = new Map<VoiceKeyAccount, Promise<KeyRead>>();
  private readonly known = new Map<VoiceKeyAccount, KeyRead>();
  constructor(fromEngine: EngineKeySource) { this.fromEngine = fromEngine; }
  /** Starts resolving the vendors without a key and not being asked for, in one engine request; resolves when each of them has a
   *  key or a reason. A found key is kept for the call; a missing one is asked for again next time, because the worker may ask before
   *  the engine is connected, or before the person adds the key. */
  async resolve(accounts: readonly VoiceKeyAccount[]): Promise<void> {
    const joined = accounts.filter((a) => this.pending.has(a));
    this.ask(accounts.filter((a) => !this.pending.has(a) && !this.known.get(a)?.key));
    await Promise.all(accounts.map((a) => this.pending.get(a)));
    // a read this call joined was started earlier (perhaps before the engine connected): a key it did not find is asked for once more
    const again = joined.filter((a) => !this.known.get(a)?.key && !this.pending.has(a));
    this.ask(again);
    await Promise.all(again.map((a) => this.pending.get(a)));
  }
  private ask(accounts: readonly VoiceKeyAccount[]): void {
    if (!accounts.length) return;
    const engine = withinBound(this.fromEngine(accounts, MAIN_KEYS_TIMEOUT_MS), MAIN_KEYS_TIMEOUT_MS);
    for (const account of accounts) {
      const read = engine.then(async (keys) => {
        const found: KeyRead = keys[account] ? { key: keys[account]!, reason: null } : await readKeychainKey(account);
        this.known.set(account, found);
        return found;
      }).finally(() => { this.pending.delete(account); });
      this.pending.set(account, read);
    }
  }
  /** The resolved key, or '' while unresolved or missing; never waits. */
  get(account: VoiceKeyAccount): string { return this.known.get(account)?.key ?? ''; }
  reason(account: VoiceKeyAccount): KeyReason | null {
    const read = this.known.get(account);
    return read ? read.reason : null;
  }
  /** The resolved keys as one record, for the source path's synchronous lookups. */
  snapshot(): Partial<Record<VoiceKeyAccount, string>> {
    const out: Partial<Record<VoiceKeyAccount, string>> = {};
    for (const [account, read] of this.known) if (read.key) out[account] = read.key;
    return out;
  }
}
