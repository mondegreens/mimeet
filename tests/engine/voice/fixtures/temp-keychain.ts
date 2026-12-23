import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { makeTempDir, removeDir } from './wait.ts';

const SERVICE = 'meeting-copilot';
const PASSWORD = 'temporary-test-keychain';

export type TempKeychain = { file: string; remove(): void };

export function createTempKeychain(items: Record<string, string>): TempKeychain {
  const dir = makeTempDir('voicekeychain');
  const file = path.join(dir, 'test.keychain-db');
  execFileSync('/usr/bin/security', ['create-keychain', '-p', PASSWORD, file], { stdio: 'ignore' });
  execFileSync('/usr/bin/security', ['unlock-keychain', '-p', PASSWORD, file], { stdio: 'ignore' });
  for (const [account, value] of Object.entries(items)) {
    execFileSync('/usr/bin/security', ['add-generic-password', '-s', SERVICE, '-a', account, '-w', value, '-A', file], { stdio: 'ignore' });
  }
  return { file, remove: () => { try { execFileSync('/usr/bin/security', ['delete-keychain', file], { stdio: 'ignore' }); } finally { removeDir(dir); } } };
}

export function withTestKeychain<T>(keychain: TempKeychain | null, run: () => Promise<T>): Promise<T> {
  const before = { keychain: process.env.MC_KEYCHAIN, test: process.env.COPILOT_TEST };
  if (keychain === null) delete process.env.MC_KEYCHAIN; else process.env.MC_KEYCHAIN = keychain.file;
  process.env.COPILOT_TEST = '1';
  const restore = (): void => {
    if (before.keychain === undefined) delete process.env.MC_KEYCHAIN; else process.env.MC_KEYCHAIN = before.keychain;
    if (before.test === undefined) delete process.env.COPILOT_TEST; else process.env.COPILOT_TEST = before.test;
  };
  return run().finally(restore);
}
