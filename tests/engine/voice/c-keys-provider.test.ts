import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import * as keys from '../../../engine/src/keys/provider.ts';
import { construct, constant, exported, listOf, serialized } from './fixtures/bind.ts';
import { measureLag } from './fixtures/lag.ts';
import { createTempKeychain, withTestKeychain, type TempKeychain } from './fixtures/temp-keychain.ts';

const created: TempKeychain[] = [];
const SECRET = { elevenlabs: 'keychain-elevenlabs-secret', soniox: 'keychain-soniox-secret', anthropic: 'keychain-anthropic-secret' };

function keychain(items: Record<string, string> = SECRET): TempKeychain {
  const made = createTempKeychain(items);
  created.push(made);
  return made;
}

interface WorkerKeysLike { resolve(accounts: string[]): Promise<unknown>; get(account: string): string | undefined | null; reason(account: string): string | undefined | null }

function workerKeys(fromEngine: (vendors: string[]) => Promise<Record<string, string> | undefined>): WorkerKeysLike {
  return construct<WorkerKeysLike>(keys, 'WorkerKeys', fromEngine);
}

const present = (value: unknown): boolean => typeof value === 'string' && value.length > 0;
const reasonText = (value: unknown): string => serialized(value);

afterEach(() => { while (created.length > 0) created.pop()!.remove(); });

describe('vendor keys come first from the running engine and otherwise from a bounded asynchronous Keychain read', () => {
  it('lists the voice vendors among the known accounts', () => {
    const accounts = listOf(constant<unknown>(keys, 'KEY_ACCOUNTS'));
    for (const vendor of listOf(constant<unknown>(keys, 'VOICE_KEY_ACCOUNTS'))) assert.ok(accounts.includes(vendor), `${vendor} is a known account`);
  });

  it('uses the key the engine supplies and does not read the Keychain for it', async () => {
    const k = keychain();
    await withTestKeychain(k, async () => {
      const provider = workerKeys(async () => ({ elevenlabs: 'engine-elevenlabs-key', keys: { elevenlabs: 'engine-elevenlabs-key' } } as never));
      await provider.resolve(['elevenlabs']);
      assert.equal(provider.get('elevenlabs'), 'engine-elevenlabs-key');
    });
  });

  it('falls back to the Keychain within the bound when the engine never answers', async () => {
    const k = keychain();
    await withTestKeychain(k, async () => {
      const provider = workerKeys(() => new Promise<never>(() => undefined));
      const started = Date.now();
      await provider.resolve(['elevenlabs']);
      assert.ok(Date.now() - started < 4000, `resolved after ${Date.now() - started} ms`);
      assert.equal(provider.get('elevenlabs'), SECRET.elevenlabs);
    });
  });

  it('resolves each vendor on its own: one from the engine, one from the Keychain, one missing', async () => {
    const k = keychain({ soniox: SECRET.soniox });
    await withTestKeychain(k, async () => {
      const provider = workerKeys(async () => ({ elevenlabs: 'engine-elevenlabs-key', keys: { elevenlabs: 'engine-elevenlabs-key' } } as never));
      await provider.resolve(['elevenlabs', 'soniox', 'deepgram']);
      assert.equal(provider.get('elevenlabs'), 'engine-elevenlabs-key');
      assert.equal(provider.get('soniox'), SECRET.soniox);
      assert.ok(!present(provider.get('deepgram')));
      assert.match(reasonText(provider.reason('deepgram')), /key_missing/);
    });
  });

  // catches: a vendor found missing stays missing, so a worker that asked before the engine connected never translates on that call
  it('asks again for a key it found missing, and keeps a key it found', async () => {
    const k = keychain({});
    await withTestKeychain(k, async () => {
      let connected = false;
      const asked: string[][] = [];
      const provider = workerKeys(async (vendors) => {
        asked.push([...vendors]);
        if (!connected) throw new Error('engine not connected');
        return { elevenlabs: 'engine-elevenlabs-key', keys: { elevenlabs: 'engine-elevenlabs-key' } } as never;
      });
      await provider.resolve(['elevenlabs']);
      assert.ok(!present(provider.get('elevenlabs')));
      connected = true;
      await provider.resolve(['elevenlabs']);
      assert.equal(provider.get('elevenlabs'), 'engine-elevenlabs-key');
      await provider.resolve(['elevenlabs']);
      assert.deepEqual(asked, [['elevenlabs'], ['elevenlabs']], 'a found key is not asked for again');
    });
  });

  it('never makes get wait', () => {
    const provider = workerKeys(() => new Promise<never>(() => undefined));
    const started = process.hrtime.bigint();
    assert.ok(!present(provider.get('elevenlabs')));
    assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 20);
  });

  it('reports a read that exceeds its bound as a timeout and never throws', async () => {
    const k = keychain();
    await withTestKeychain(k, async () => {
      const outcome = await Promise.resolve(exported(keys, 'readKeychainKey')('elevenlabs', 1));
      assert.match(reasonText(outcome), /key_read_timeout/);
      assert.ok(!reasonText(outcome).includes(SECRET.elevenlabs));
    });
  });

  it('reports an empty or absent entry as missing', async () => {
    const k = keychain({ soniox: SECRET.soniox });
    await withTestKeychain(k, async () => {
      const outcome = await Promise.resolve(exported(keys, 'readKeychainKey')('deepgram', 5000));
      assert.match(reasonText(outcome), /key_missing/);
    });
  });

  it('keeps the event loop free while it reads the whole snapshot', async () => {
    const k = keychain();
    await withTestKeychain(k, async () => {
      const accounts = listOf(constant<unknown>(keys, 'VOICE_KEY_ACCOUNTS'));
      const { result, lag } = await measureLag(async () => (keys as Record<string, any>).KeySnapshot.load(accounts) as Promise<unknown>);
      assert.ok(result !== null);
      assert.ok(lag.maxGapMs < 50, `the event loop stalled for ${lag.maxGapMs.toFixed(1)} ms`);
    });
  });

  it('selects only present keys of known accounts', async () => {
    const k = keychain({ elevenlabs: SECRET.elevenlabs });
    await withTestKeychain(k, async () => {
      const snapshot = await ((keys as Record<string, any>).KeySnapshot.load(['elevenlabs', 'soniox']) as Promise<{ select(names: string[]): Record<string, string> }>);
      const selected = snapshot.select(['elevenlabs', 'soniox', 'not-an-account']);
      assert.deepEqual(Object.keys(selected), ['elevenlabs']);
      assert.equal(selected.elevenlabs, SECRET.elevenlabs);
    });
  });

  it('honours a temporary keychain only in test mode', async () => {
    const k = keychain({ 'zz-test-account': 'only-in-the-temporary-keychain' });
    const read = (): Promise<unknown> => Promise.resolve(exported(keys, 'readKeychainKey')('zz-test-account', 5000));
    const inTestMode = await withTestKeychain(k, read);
    assert.ok(reasonText(inTestMode).includes('only-in-the-temporary-keychain'));
    const before = { keychain: process.env.MC_KEYCHAIN, test: process.env.COPILOT_TEST };
    process.env.MC_KEYCHAIN = k.file;
    delete process.env.COPILOT_TEST;
    try {
      const outsideTestMode = await read();
      assert.ok(!reasonText(outsideTestMode).includes('only-in-the-temporary-keychain'));
    } finally {
      if (before.keychain === undefined) delete process.env.MC_KEYCHAIN; else process.env.MC_KEYCHAIN = before.keychain;
      if (before.test !== undefined) process.env.COPILOT_TEST = before.test;
    }
  });

  it('reads no keychain at all in test mode unless the test names one, so a test never reaches the person\'s own keys', async () => {
    const args = exported(keys, 'keychainArgs');
    await withTestKeychain(null, async () => {
      assert.equal(args('elevenlabs'), null);
      const provider = workerKeys(async () => undefined);
      await provider.resolve(['elevenlabs']);
      assert.ok(!present(provider.get('elevenlabs')));
      assert.equal(provider.reason('elevenlabs'), 'key_missing');
    });
    const k = keychain();
    await withTestKeychain(k, async () => { assert.equal((args('elevenlabs') as string[]).at(-1), k.file); });
  });

  it('never puts a key into the environment or the output of the process', async () => {
    const k = keychain();
    const written: string[] = [];
    const out = process.stdout.write.bind(process.stdout);
    const err = process.stderr.write.bind(process.stderr);
    process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => { written.push(String(chunk)); return (out as (...args: unknown[]) => boolean)(chunk, ...rest); }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => { written.push(String(chunk)); return (err as (...args: unknown[]) => boolean)(chunk, ...rest); }) as typeof process.stderr.write;
    try {
      await withTestKeychain(k, async () => {
        const provider = workerKeys(async () => undefined);
        await provider.resolve(['elevenlabs', 'soniox', 'anthropic']);
        assert.equal(provider.get('elevenlabs'), SECRET.elevenlabs);
      });
    } finally { process.stdout.write = out; process.stderr.write = err; }
    const everything = written.join('') + process.argv.join(' ') + Object.values(process.env).join(' ');
    for (const secret of Object.values(SECRET)) assert.ok(!everything.includes(secret), 'a key leaked into output, arguments or environment');
  });
});
