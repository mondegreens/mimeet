import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import * as spoolModule from '../../../engine/src/voice/pcm-spool.ts';
import { refusalOfAsync, serialized } from './fixtures/bind.ts';
import { matchesPattern, patternBytes, PCM_48K_MONO, PCM_48K_STEREO_F32 } from './fixtures/audio.ts';
import { MemoryJournal } from './fixtures/journal-memory.ts';
import { tunablesWith } from './fixtures/tunables.ts';
import { makeTempDir, removeDir, waitFor } from './fixtures/wait.ts';
import { parentFor } from './fixtures/dialogue-rig.ts';

type Block = { parent_id: string; attempt: number; first_frame: number; frame_count: number; page_id: string; file: string; byte_offset: number; byte_count: number; written: boolean; format: unknown };
type Spool = {
  openParent(parent: unknown): string; append(key: string, pcm: Buffer): Promise<Block[]>; endParent(key: string): Promise<number>;
  release(key: string, through: number): unknown; discard(key: string, range: unknown): unknown; pin(key: string): unknown; unpin(key: string): unknown;
  checkpoint(): Promise<unknown>; freeBytes(): number; canOpen(format: unknown): boolean; parents(): unknown[]; restore(): Promise<unknown> | unknown; cleanupOrphans(live: unknown): Promise<unknown> | unknown; close(): Promise<unknown> | unknown;
};

const CALL = 'call-1';
const dirs: string[] = [];
const open: Spool[] = [];

type Options = { lane?: 'speak' | 'listen'; root?: string; journal?: MemoryJournal; tunables?: Record<string, unknown> };

async function openSpool(o: Options = {}): Promise<{ spool: Spool; root: string; journal: MemoryJournal; faults: string[]; durable: { parent_key: string; durable_through: number }[]; journalErrors: string[]; spaces: number[]; laneDir: () => string }> {
  const root = o.root ?? makeTempDir('voicespool');
  if (o.root === undefined) dirs.push(root);
  const journal = o.journal ?? new MemoryJournal();
  const faults: string[] = [];
  const durable: { parent_key: string; durable_through: number }[] = [];
  const journalErrors: string[] = [];
  const spaces: number[] = [];
  const LaneSpool = (spoolModule as Record<string, any>).LaneSpool as { open(options: Record<string, unknown>): Promise<Spool> | Spool };
  const spool = await Promise.resolve(LaneSpool.open({
    root, callId: CALL, lane: o.lane ?? 'speak', journal, tunables: tunablesWith({ 'spool.page_bytes': 65536, 'spool.checkpoint_ms': 600000, 'spool.checkpoint_bytes': 1 << 30, ...o.tunables }),
    onFault: (reason: unknown) => { faults.push(String(reason)); },
    onDurable: (acks: { parent_key: string; durable_through: number }[]) => { durable.push(...acks); },
    onJournalError: (reason: string) => { journalErrors.push(reason); },
    onSpace: () => { spaces.push(spool.freeBytes()); },
  }));
  open.push(spool);
  return { spool, root, journal, faults, durable, journalErrors, spaces, laneDir: () => laneDirOf(root) };
}

function laneDirOf(root: string): string {
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    if (fs.existsSync(path.join(dir, 'spool.json'))) return dir;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) stack.push(path.join(dir, entry.name));
  }
  throw new Error(`no spool directory under ${root}`);
}

const keyOf = (parentId: string, attempt = 0, lane = 'speak'): string => JSON.stringify([CALL, lane, parentId, attempt, 1]);

/** The parent's lease in the journal, as the worker writes it before the first input: what restore rebuilds parents from. */
function leased(journal: MemoryJournal, parentId: string): void {
  journal.seedEvent('speak', { key: `lease:${keyOf(parentId)}`, lane: 'speak', kind: 'output_lease', payload: parentFor(parentId, 0, { lane: 'speak', format: PCM_48K_MONO }) });
}

function begin(spool: Spool, parentId: string, o: { attempt?: number; lane?: string; format?: unknown } = {}): string {
  spool.openParent(parentFor(parentId, o.attempt ?? 0, { lane: o.lane ?? 'speak', format: o.format ?? PCM_48K_MONO }));
  return keyOf(parentId, o.attempt ?? 0, o.lane ?? 'speak');
}

async function feedFrames(spool: Spool, key: string, from: number, frames: number, bytesPerFrame = 2): Promise<Block[]> {
  return spool.append(key, patternBytes(from, frames, bytesPerFrame));
}

function durableOf(journal: MemoryJournal, key: string): number {
  const snapshot = journal.snapshotOf(`parent:${key}`)?.payload as { counters?: { durable_through?: number } } | undefined;
  return snapshot?.counters?.durable_through ?? 0;
}

const pageFilesOf = (blocks: Block[]): string[] => [...new Set(blocks.map((block) => block.file))];

afterEach(async () => {
  while (open.length > 0) await Promise.resolve(open.pop()!.close()).catch(() => undefined);
  while (dirs.length > 0) removeDir(dirs.pop()!);
});

describe('a parent spans as many pages as it needs', () => {
  it('stores 100 seconds of audio in pages with contiguous descriptors and no length limit', async () => {
    const { spool, laneDir } = await openSpool({ tunables: { 'spool.page_bytes': 262144 } });
    const key = begin(spool, 'long');
    const blocks: Block[] = [];
    const secondFrames = 48000;
    for (let second = 0; second < 100; second++) blocks.push(...await feedFrames(spool, key, second * secondFrames, secondFrames));
    let expected = 0;
    for (const block of blocks) {
      assert.equal(block.first_frame, expected);
      assert.equal(block.byte_count, block.frame_count * 2);
      assert.equal(block.written, true);
      assert.ok(block.byte_offset + block.byte_count <= 262144, 'a block never crosses a page');
      expected += block.frame_count;
    }
    assert.equal(expected, 100 * secondFrames);
    const pages = pageFilesOf(blocks);
    assert.ok(pages.length >= 36, `${pages.length} pages for 9.6 MB`);
    for (const page of pages) {
      assert.ok(page.startsWith(laneDir()), 'every page is inside the lane directory');
      assert.ok(fs.statSync(page).size <= 262144);
      assert.equal(fs.statSync(page).size % 2, 0);
    }
    assert.equal(await spool.endParent(key), 100 * secondFrames);
  });

  it('keeps each page to one parent and one attempt and the directory private', async () => {
    const { spool, laneDir } = await openSpool();
    const first = begin(spool, 'a', { attempt: 0 });
    const second = begin(spool, 'a', { attempt: 1 });
    const other = begin(spool, 'b');
    const blocks = [
      ...await feedFrames(spool, first, 0, 40000), ...await feedFrames(spool, second, 0, 20000), ...await feedFrames(spool, other, 0, 30000),
      ...await feedFrames(spool, first, 40000, 10000),
    ];
    const owners = new Map<string, Set<string>>();
    for (const block of blocks) owners.set(block.file, (owners.get(block.file) ?? new Set()).add(`${block.parent_id}:${block.attempt}`));
    for (const [file, parents] of owners) assert.equal(parents.size, 1, `${file} holds ${[...parents].join(', ')}`);
    assert.equal(new Set(blocks.map((block) => block.page_id)).size, owners.size);
    assert.equal(fs.statSync(laneDir()).mode & 0o777, 0o700);
    for (const file of owners.keys()) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(laneDir(), 'spool.json'), 'utf8')), { call_id: CALL, lane: 'speak' });
    for (const block of blocks.filter((candidate) => candidate.parent_id === 'a' && candidate.attempt === 0)) {
      const bytes = fs.readFileSync(block.file).subarray(block.byte_offset, block.byte_offset + block.byte_count);
      assert.ok(matchesPattern(bytes, block.first_frame, 2));
    }
  });
});

describe('a descriptor exists only after its bytes are written', () => {
  it('has every described byte readable the moment append returns, for a very large prefix', async () => {
    const { spool } = await openSpool({ tunables: { 'spool.page_bytes': 1048576 } });
    const key = begin(spool, 'big');
    const pcm = patternBytes(0, 1_000_000, 2);
    const blocks = await spool.append(key, pcm);
    const read = Buffer.concat(blocks.map((block) => fs.readFileSync(block.file).subarray(block.byte_offset, block.byte_offset + block.byte_count)));
    assert.equal(read.length, pcm.length);
    assert.ok(read.equals(pcm), 'the bytes on disk equal the bytes appended');
    assert.ok(blocks.every((block) => block.written === true));
  });

  it('serializes appends to one parent so descriptors follow call order', async () => {
    const { spool } = await openSpool();
    const key = begin(spool, 'order');
    const results = await Promise.all([feedFrames(spool, key, 0, 1000), feedFrames(spool, key, 1000, 1000), feedFrames(spool, key, 2000, 1000)]);
    const blocks = results.flat();
    let expected = 0;
    for (const block of blocks) { assert.equal(block.first_frame, expected); expected += block.frame_count; }
    assert.equal(expected, 3000);
  });

  it('does not make appended audio durable until a checkpoint', async () => {
    const { spool, journal } = await openSpool();
    const key = begin(spool, 'quiet');
    await feedFrames(spool, key, 0, 5000);
    assert.equal(durableOf(journal, key), 0);
    assert.deepEqual(journal.keysWithPrefix(`pcm:${key}`), []);
  });
});

describe('the durable watermark moves only when bytes and journal checkpoint reach durability', () => {
  it('writes the parent snapshot with its pages, then reports the frames as durable', async () => {
    const { spool, journal, durable } = await openSpool();
    const key = begin(spool, 'cp');
    await feedFrames(spool, key, 0, 5000);
    await spool.checkpoint();
    assert.equal(durableOf(journal, key), 5000);
    assert.equal((journal.snapshotOf(`parent:${key}`)!.payload as { pages: unknown[] }).pages.length, 1);
    assert.deepEqual(durable, [{ parent_key: key, durable_through: 5000 }]);
  });

  // catches: every checkpoint appends a journal event, so a long call of steady playback fills the lane's journal share
  it('keeps the journal from growing with checkpoints of one parent', async () => {
    const { spool, journal } = await openSpool();
    const key = begin(spool, 'steady');
    for (let at = 0; at < 40 * 4800; at += 4800) { await feedFrames(spool, key, at, 4800); await spool.checkpoint(); }
    assert.equal(durableOf(journal, key), 40 * 4800);
    assert.deepEqual(journal.keysWithPrefix(''), [], 'checkpoints wrote journal events');
  });

  it('leaves the watermark unchanged when the journal checkpoint does not complete', async () => {
    const { spool, journal } = await openSpool();
    const key = begin(spool, 'crash');
    await feedFrames(spool, key, 0, 5000);
    journal.injectPressure('speak', 'journal_timeout');
    await refusalOfAsync(async () => { await spool.checkpoint(); return true; });
    assert.equal(durableOf(journal, key), 0);
    journal.clearPressure('speak');
    await spool.checkpoint();
    assert.equal(durableOf(journal, key), 5000);
  });

  it('checkpoints by itself once the byte batch fills', async () => {
    const { spool, journal } = await openSpool({ tunables: { 'spool.checkpoint_bytes': 65536 } });
    const key = begin(spool, 'bytes');
    await feedFrames(spool, key, 0, 40000);
    await waitFor(() => durableOf(journal, key) > 0, 4000, 'a checkpoint after 64 KiB');
  });

  it('checkpoints by itself once the time batch elapses', async () => {
    const { spool, journal } = await openSpool({ tunables: { 'spool.checkpoint_ms': 40 } });
    const key = begin(spool, 'time');
    await feedFrames(spool, key, 0, 100);
    await waitFor(() => durableOf(journal, key) > 0, 4000, 'a checkpoint after the time bound');
  });

  it('restores the durable frames after a restart and nothing beyond them', async () => {
    const first = await openSpool();
    const key = begin(first.spool, 'restart');
    leased(first.journal, 'restart');
    await feedFrames(first.spool, key, 0, 5000);
    await first.spool.checkpoint();
    await feedFrames(first.spool, key, 5000, 3000);
    // the process ends here without a clean close (which would checkpoint): the second spool sees only what was made durable
    const second = await openSpool({ root: first.root, journal: first.journal });
    await second.spool.restore();
    const [restored] = second.spool.parents() as { written_through: number; durable_through: number }[];
    assert.equal(restored?.durable_through, 5000);
    assert.equal(restored?.written_through, 5000, 'frames that were never checkpointed are not claimed');
  });
});

describe('a page is retired only after capture released it and the watermark is durable', () => {
  async function filled(): Promise<{ spool: Spool; journal: MemoryJournal; key: string; blocks: Block[]; faults: string[] }> {
    const { spool, journal, faults } = await openSpool();
    const key = begin(spool, 'retire');
    const blocks = await feedFrames(spool, key, 0, 100000);
    await spool.endParent(key);
    await spool.checkpoint();
    return { spool, journal, key, blocks, faults };
  }

  it('keeps every page when generation is complete but capture has released nothing', async () => {
    const { blocks } = await filled();
    for (const file of pageFilesOf(blocks)) assert.ok(fs.existsSync(file), `${file} is still needed`);
  });

  it('removes a page after the released watermark passes its last frame and is durable', async () => {
    const { spool, journal, key, blocks } = await filled();
    const pages = pageFilesOf(blocks);
    await spool.release(key, 32768);
    await spool.checkpoint();
    assert.equal(fs.existsSync(pages[0]), false);
    for (const file of pages.slice(1)) assert.ok(fs.existsSync(file));
    await spool.checkpoint();
    assert.equal((journal.snapshotOf(`parent:${key}`)!.payload as { retired_through: number }).retired_through, 32768);
  });

  it('holds a page that a pin still names, then lets it go after the pin is dropped', async () => {
    const { spool, key, blocks } = await filled();
    const pages = pageFilesOf(blocks);
    await spool.pin(key);
    await spool.release(key, 100000);
    await spool.checkpoint();
    for (const file of pages) assert.ok(fs.existsSync(file), 'a pinned parent keeps its pages');
    await spool.unpin(key);
    await spool.checkpoint();
    for (const file of pages) assert.equal(fs.existsSync(file), false);
  });

  it('keeps a released page while the watermark is not durable', async () => {
    const { spool, journal, key, blocks } = await filled();
    await spool.release(key, 100000);
    journal.injectPressure('speak', 'journal_timeout');
    await refusalOfAsync(async () => { await spool.checkpoint(); return true; });
    for (const file of pageFilesOf(blocks)) assert.ok(fs.existsSync(file));
  });
});

describe('reservations come from the actual format', () => {
  const eight = PCM_48K_STEREO_F32;

  it('reports a full spool for that lane when frames of eight bytes exceed the disk share, while the other lane keeps writing', async () => {
    const tunables = { 'spool.disk_bytes_per_lane': 1000000 };
    const speak = await openSpool({ lane: 'speak', tunables });
    const listen = await openSpool({ lane: 'listen', tunables });
    const first = begin(speak.spool, 'a', { format: eight });
    await feedFrames(speak.spool, first, 0, 100000, 8);
    assert.equal(speak.faults.length, 0, `faults: ${speak.faults.join(', ')}`);
    const second = begin(speak.spool, 'b', { format: eight });
    await refusalOfAsync(async () => { await feedFrames(speak.spool, second, 0, 30000, 8); return true; });
    assert.ok(speak.faults.includes('spool_full'), `faults: ${speak.faults.join(', ')}`);
    const other = begin(listen.spool, 'c', { lane: 'listen', format: eight });
    await feedFrames(listen.spool, other, 0, 100000, 8);
    assert.deepEqual(listen.faults, []);
  });

  it('reports a parent larger than the whole lane share as exceeding its reservation', async () => {
    const { spool, faults } = await openSpool({ tunables: { 'spool.disk_bytes_per_lane': 1000000 } });
    const key = begin(spool, 'huge', { format: eight });
    await refusalOfAsync(async () => { await feedFrames(spool, key, 0, 130000, 8); return true; });
    assert.ok(faults.includes('generation_exceeds_reservation'), `faults: ${faults.join(', ')}`);
  });

  // a worker that restarts sweeps orphan pages while a phrase it already restored opens its first page: deleting that page
  // loses the phrase, because capture refuses a block whose file is gone
  it('keeps a page a parent opens while an orphan sweep runs', async () => {
    const { spool, root } = await openSpool();
    for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(root, `${randomUUID()}.pcm`), Buffer.alloc(16));
    const key = begin(spool, 'restored');
    // the page is being opened (on disk, not yet listed) when the sweep lists the folder
    const feeding = feedFrames(spool, key, 0, 4800);
    await waitFor(() => fs.readdirSync(root).length > 40, 2000, 'the new page on disk');
    const sweep = spool.cleanupOrphans([]);
    await feeding;
    await sweep;
    const pages = (spool.parents() as { pages: { file: string }[] }[]).flatMap((p) => p.pages.map((page) => page.file));
    assert.ok(pages.length > 0);
    for (const file of pages) assert.ok(fs.existsSync(file), `the sweep deleted ${path.basename(file)} of a live parent`);
  });

  // catches: the device queue is sized at 24 kHz whatever the format, so a 48 kHz parent is admitted with half the room it needs
  it('sizes the device queue at the parent\'s own rate', async () => {
    // two seconds at 48 kHz mono are 192000 bytes, at 24 kHz 96000; a 4 KiB page; 150000 bytes fit only the slower one
    const { spool } = await openSpool({ tunables: { 'spool.disk_bytes_per_lane': 150000, 'spool.page_bytes': 4096 } });
    assert.equal(spool.canOpen({ sample_rate: 24000, channels: 1, encoding: 's16le' }), true);
    assert.equal(spool.canOpen(PCM_48K_MONO), false);
  });

  // catches: a new parent is admitted without room for the device queue and a page, or refused again after its room came back
  it('admits a new parent only with room for the device queue and one page, and again once released pages retire', async () => {
    const { spool, spaces } = await openSpool({ tunables: { 'spool.disk_bytes_per_lane': 400000 } });
    assert.equal(spool.canOpen(PCM_48K_MONO), true, 'two seconds at 48 kHz mono and a page fit an empty share');
    assert.equal(spool.canOpen(eight), false, 'the same two seconds of eight-byte frames do not');
    const key = begin(spool, 'held');
    await feedFrames(spool, key, 0, 100000);
    await spool.endParent(key);
    await spool.checkpoint();
    assert.equal(spool.canOpen(PCM_48K_MONO), false, 'four pages of an unreleased parent leave no room');
    assert.deepEqual(spaces, []);
    await spool.release(key, 100000);
    await spool.checkpoint();
    assert.equal(spool.canOpen(PCM_48K_MONO), true);
    assert.equal(spaces.length, 1, 'the retired pages were not announced, so a waiting lane would never wake');
    assert.equal(spaces[0], 400000);
  });

  it('counts free bytes down as audio is stored', async () => {
    const { spool } = await openSpool({ tunables: { 'spool.disk_bytes_per_lane': 1000000 } });
    const before = spool.freeBytes();
    const key = begin(spool, 'free');
    await feedFrames(spool, key, 0, 10000);
    assert.ok(before - spool.freeBytes() >= 20000);
  });

  it('reports a write failure as a fault of that lane', { skip: process.getuid?.() === 0 }, async () => {
    const { spool, faults, laneDir } = await openSpool();
    const key = begin(spool, 'nowrite');
    fs.chmodSync(laneDir(), 0o500);
    try {
      await refusalOfAsync(async () => { await feedFrames(spool, key, 0, 1000); return true; });
    } finally { fs.chmodSync(laneDir(), 0o700); }
    assert.ok(faults.includes('spool_write_failed'), `faults: ${faults.join(', ')}`);
  });
});

describe('a missing or corrupt page is an explicit failure, never silence', () => {
  async function stored(): Promise<{ first: Awaited<ReturnType<typeof openSpool>>; key: string; blocks: Block[] }> {
    const first = await openSpool();
    const key = begin(first.spool, 'p');
    leased(first.journal, 'p');
    const blocks = await feedFrames(first.spool, key, 0, 60000);
    await first.spool.checkpoint();
    await first.spool.close();
    return { first, key, blocks };
  }

  it('reports a deleted page as unavailable', async () => {
    const { first, blocks } = await stored();
    fs.unlinkSync(blocks[0].file);
    const second = await openSpool({ root: first.root, journal: first.journal });
    await second.spool.restore();
    const outcome = serialized(second.spool.parents()) + second.faults.join();
    assert.match(outcome, /pcm_file_unavailable/);
    assert.ok(!fs.existsSync(blocks[0].file), 'no replacement file with zeros was created');
  });

  it('reports a truncated page as a short read', async () => {
    const { first, blocks } = await stored();
    fs.truncateSync(blocks[0].file, fs.statSync(blocks[0].file).size - 2);
    const second = await openSpool({ root: first.root, journal: first.journal });
    await second.spool.restore();
    const outcome = serialized(second.spool.parents()) + second.faults.join();
    assert.match(outcome, /pcm_file_short_read/);
  });

  it('accepts a missing page that lies below the released watermark', async () => {
    const first = await openSpool();
    const key = begin(first.spool, 'p');
    leased(first.journal, 'p');
    const blocks = await feedFrames(first.spool, key, 0, 60000);
    await first.spool.endParent(key);
    await first.spool.checkpoint();
    await first.spool.release(key, 32768);
    await first.spool.checkpoint();
    await first.spool.close();
    const second = await openSpool({ root: first.root, journal: first.journal });
    await second.spool.restore();
    const outcome = serialized(second.spool.parents()) + second.faults.join();
    assert.ok(!/pcm_file_unavailable|pcm_file_short_read/.test(outcome), outcome);
    assert.ok(!fs.existsSync(blocks[0].file));
  });
});

describe('orphan pages are counted until they are removed and never removed while in use', () => {
  it('removes a page nobody names and nobody holds, and gives its bytes back', async () => {
    const first = await openSpool({ tunables: { 'spool.disk_bytes_per_lane': 1000000 } });
    const orphan = path.join(first.laneDir(), 'orphan-page.pcm');
    fs.writeFileSync(orphan, Buffer.alloc(40000), { mode: 0o600 });
    await first.spool.close();
    const again = await openSpool({ root: first.root, journal: new MemoryJournal(), tunables: { 'spool.disk_bytes_per_lane': 1000000 } });
    await Promise.resolve(again.spool.restore());
    const counted = again.spool.freeBytes();
    assert.ok(counted <= 1000000 - 40000, `the orphan is counted: ${counted} free`);
    await Promise.resolve(again.spool.cleanupOrphans([orphan]));
    assert.ok(fs.existsSync(orphan), 'a page a live producer lists is kept');
    await Promise.resolve(again.spool.cleanupOrphans([]));
    assert.equal(fs.existsSync(orphan), false);
    assert.equal(again.spool.freeBytes(), 1000000);
  });

  it('keeps pages that a parent record names even with an empty live list', async () => {
    const { spool } = await openSpool();
    const key = begin(spool, 'named');
    const blocks = await feedFrames(spool, key, 0, 40000);
    await spool.checkpoint();
    await Promise.resolve(spool.cleanupOrphans([]));
    for (const file of pageFilesOf(blocks)) assert.ok(fs.existsSync(file));
  });
});

