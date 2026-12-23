import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import * as spend from '../../../engine/src/models/spend.ts';
import { exported, refusalOf, serialized } from './fixtures/bind.ts';
import { makeTempDir, removeDir } from './fixtures/wait.ts';

const REPO = path.resolve(import.meta.dirname, '../../..');
const dirs: string[] = [];
const OVERRIDE_NAMES = ['MC_PRICES', 'MC_PRICES_FILE', 'PRICES_FILE', 'COPILOT_PRICES', 'COPILOT_PRICES_FILE', 'PRICES', 'MC_PRICES_PATH'];

function tree(layout: 'source' | 'bundle' | 'both' | 'none'): { dir: string; sourcePrices: string; bundlePrices: string } {
  const root = makeTempDir('voiceprices');
  dirs.push(root);
  const base = path.join(root, 'a', 'b', 'c');
  const sourceModules = path.join(base, 'engine', 'src', 'models');
  const bundleModules = path.join(base, 'bundle', 'engine');
  fs.mkdirSync(sourceModules, { recursive: true });
  fs.mkdirSync(bundleModules, { recursive: true });
  const sourcePrices = path.join(base, 'config', 'prices.json');
  const bundlePrices = path.join(base, 'bundle', 'config', 'prices.json');
  const write = (file: string, marker: string): void => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify({ marker })); };
  if (layout === 'source' || layout === 'both') write(sourcePrices, 'source');
  if (layout === 'bundle' || layout === 'both') write(bundlePrices, 'bundle');
  return { dir: layout === 'bundle' ? bundleModules : sourceModules, sourcePrices, bundlePrices };
}

function resolved(dir?: string): string {
  return fs.realpathSync(String(dir === undefined ? exported(spend, 'pricesFile')() : exported(spend, 'pricesFile')(dir)));
}

afterEach(() => { while (dirs.length > 0) removeDir(dirs.pop()!); for (const name of OVERRIDE_NAMES) delete process.env[name]; delete process.env.COPILOT_TEST; });

describe('the price file resolves from the source tree and from the bundle', () => {
  it('finds config/prices.json three folders above the source module folder', () => {
    const t = tree('source');
    assert.equal(resolved(t.dir), fs.realpathSync(t.sourcePrices));
  });

  it('finds config/prices.json beside the bundled engine folder', () => {
    const t = tree('bundle');
    assert.equal(resolved(t.dir), fs.realpathSync(t.bundlePrices));
  });

  it('lists the source candidate before the bundle candidate and takes the first that exists', () => {
    const t = tree('both');
    const candidates = (exported(spend, 'priceFileCandidates')(t.dir) as string[]).map((candidate) => path.resolve(candidate));
    assert.equal(candidates.length >= 2, true);
    assert.equal(candidates[0], path.resolve(t.sourcePrices));
    assert.equal(resolved(t.dir), fs.realpathSync(t.sourcePrices));
  });

  it('throws prices_file_missing when neither location holds the file', () => {
    const t = tree('none');
    assert.match(String(refusalOf(() => exported(spend, 'pricesFile')(t.dir))), /prices_file_missing/);
  });
});

describe('the default path is the one production reads, and no setting redirects it', () => {
  it('resolves the repository price file when called with no folder', () => {
    assert.equal(resolved(), fs.realpathSync(path.join(REPO, 'config/prices.json')));
  });

  it('is not moved by any environment variable, including in test mode', () => {
    const decoy = path.join(makeTempDir('voicedecoy'), 'prices.json');
    dirs.push(path.dirname(decoy));
    fs.writeFileSync(decoy, JSON.stringify({ decoy: true }));
    process.env.COPILOT_TEST = '1';
    for (const name of OVERRIDE_NAMES) process.env[name] = decoy;
    assert.equal(resolved(), fs.realpathSync(path.join(REPO, 'config/prices.json')));
    const t = tree('source');
    assert.equal(resolved(t.dir), fs.realpathSync(t.sourcePrices));
  });

  it('is a real price file with a dated voice usage section and versioned rates', () => {
    const file = JSON.parse(fs.readFileSync(resolved(), 'utf8')) as { voice_usage?: { version?: string; rates?: Record<string, unknown>[] } };
    assert.ok(typeof file.voice_usage?.version === 'string' && file.voice_usage.version.length > 0);
    assert.ok((file.voice_usage?.rates ?? []).length > 0);
    for (const rate of file.voice_usage!.rates!) for (const field of ['provider', 'model', 'kinds', 'unit', 'usd', 'per', 'checked']) assert.ok(field in rate, `a rate lacks ${field}: ${serialized(rate)}`);
  });

  it('ships the price file into the application bundle', () => {
    const script = fs.readFileSync(path.join(REPO, 'install/build-app.sh'), 'utf8');
    assert.match(script, /prices\.json|\bconfig\b/);
  });
});
