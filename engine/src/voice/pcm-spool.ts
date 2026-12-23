// One lane's PCM spool. Synthesized PCM is written to immutable page files at the parent's own format, and a block descriptor exists
// only once its bytes are written, so capture never reads past what is on disk. Durability is separate and batched: pages are
// fsynced and then checkpointed in the journal, and only then does the durable watermark move. A page leaves the disk only when
// capture no longer needs it, that release is itself durable and nothing pins it; retiring a page never re-opens synthesis.
import fs from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  InterfaceError, bytesPerFrame, parentKey, snapshotKeys,
  type JournalPort, type PCMBlock, type PCMFormat, type Parent, type ParentInventory, type ParentKey, type SampleRange,
  type VoiceLane, type VoiceTunables,
} from './interfaces.ts';

type Page = { page_id: string; file: string; first_frame: number; capacity_frames: number; frames: number; durable_frames: number;
  handle: FileHandle | null; retired: boolean };
/** What `parent:<ParentKey>` keeps: enough to rebuild the parent's pages and watermarks after a worker restart. */
export type ParentSnapshot = {
  parent: Parent;
  pages: { page_id: string; file: string; first_frame: number; frame_count: number; byte_count: number }[];
  counters: { written_through: number; durable_through: number };
  released_through: number; discarded: SampleRange | null; retired_through: number;
  final_frame_count: number | null;
};
export type SpoolParent = {
  key: ParentKey; parent: Parent; bytesPerFrame: number; pages: Page[];
  written_through: number; durable_through: number; released_through: number; discarded: SampleRange | null; retired_through: number;
  final_frame_count: number | null; snapshot_revision: number; pins: number; dirty: boolean;
  /** the released end the last durable `parent:` snapshot recorded: the only release retirement acts on */
  persisted_release: number;
  last_block_first: number | null;
  /** a page this parent needs is missing or shorter than recorded: its audio cannot be played from the spool */
  file_failure: 'pcm_file_unavailable' | 'pcm_file_short_read' | null;
  writes: Promise<void>;
};
export type SpoolOptions = {
  root: string; callId: string; lane: VoiceLane; journal: JournalPort; tunables: VoiceTunables;
  /** a lane fault of this spool: spool_full, spool_write_failed, generation_exceeds_reservation */
  onFault: (reason: string, key: ParentKey | null) => void;
  /** a checkpoint made these parents durable through these frames */
  onDurable: (acks: { parent_key: ParentKey; durable_through: number }[]) => void;
  /** the journal refused a checkpoint (pressure): the watermark stays and the lane is told */
  onJournalError: (reason: string) => void;
  /** retired pages or removed orphans gave disk bytes back: a parent that waited for room may open now */
  onSpace: () => void;
};
const PAGE_NAME = /^[A-Za-z0-9-]+\.pcm$/;
const MARKER = 'spool.json';
const REPLAY_PAGE = 64;

const reasonOf = (e: unknown): string => e instanceof InterfaceError ? e.reason : String((e as Error)?.message ?? e).split(':')[0]!;

export class LaneSpool {
  readonly o: SpoolOptions;
  private readonly t: VoiceTunables['spool'];
  private readonly entries = new Map<ParentKey, SpoolParent>();
  /** Page files opened but not yet listed under their parent. */
  private readonly creating = new Set<string>();
  private orphanBytes = 0;
  private unchecked = 0;
  private timer: NodeJS.Timeout | undefined;
  private checkpointing: Promise<void> | null = null;
  private closed = false;
  private constructor(o: SpoolOptions) { this.o = o; this.t = o.tunables.spool; }

  /** Opens (or creates) the lane directory with its identity marker; a directory of another call or lane is refused. */
  static async open(o: SpoolOptions): Promise<LaneSpool> {
    if (!path.isAbsolute(o.root) || !o.callId) throw new InterfaceError('pcm_file_unavailable', 'spool root');
    await fs.mkdir(o.root, { recursive: true, mode: 0o700 });
    const stat = await fs.lstat(o.root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new InterfaceError('pcm_file_unavailable', 'spool root is not a directory');
    const identity = JSON.stringify({ call_id: o.callId, lane: o.lane });
    const marker = path.join(o.root, MARKER);
    let saved: string | null = null;
    try { saved = await fs.readFile(marker, 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    if (saved === null) {
      const h = await fs.open(marker, 'wx', 0o600);
      try { await h.writeFile(identity); await h.sync(); } finally { await h.close(); }
    } else if (saved !== identity) throw new InterfaceError('stale_call', 'spool belongs to another call or lane');
    const spool = new LaneSpool(o);
    spool.timer = setInterval(() => { void spool.checkpoint(); }, spool.t.checkpoint_ms);
    spool.timer.unref();
    return spool;
  }

  get(key: ParentKey): SpoolParent | undefined { return this.entries.get(key); }
  parents(): SpoolParent[] { return [...this.entries.values()]; }
  private pageCapacityFrames(bpf: number): number { return Math.max(1, Math.floor(this.t.page_bytes / bpf)); }
  private diskUsed(): number {
    let bytes = this.orphanBytes;
    for (const p of this.entries.values()) for (const page of p.pages) if (!page.retired) bytes += page.capacity_frames * p.bytesPerFrame;
    return bytes;
  }
  freeBytes(): number { return this.t.disk_bytes_per_lane - this.diskUsed(); }
  /** Room for a new parent at this format: the device queue's worth plus one page. */
  canOpen(format: PCMFormat): boolean {
    const bpf = bytesPerFrame(format);
    return this.freeBytes() >= Math.ceil(this.t.device_queue_ms * format.sample_rate / 1000) * bpf + this.pageCapacityFrames(bpf) * bpf;
  }

  /** Registers a leased parent of this lane and returns its key; its pages are created as its PCM arrives. */
  openParent(parent: Parent): ParentKey { return this.register(parent).key; }
  private register(parent: Parent): SpoolParent {
    if (parent.lane !== this.o.lane) throw new InterfaceError('pcm_conflict', 'parent of another lane');
    const key = parentKey(this.o.callId, parent.lane, parent.parent_id, parent.attempt, parent.output_epoch);
    if (this.entries.has(key)) throw new InterfaceError('pcm_conflict', 'parent already open');
    const entry: SpoolParent = { key, parent, bytesPerFrame: bytesPerFrame(parent.format), pages: [], written_through: 0, durable_through: 0,
      released_through: 0, discarded: null, retired_through: 0, final_frame_count: null, snapshot_revision: 0, pins: 0,
      dirty: true, persisted_release: 0, last_block_first: null, file_failure: null, writes: Promise.resolve() };
    this.entries.set(key, entry);
    return entry;
  }

  /** Writes whole frames at the end of the parent and returns their descriptors once the bytes are on disk. */
  append(key: ParentKey, pcm: Buffer): Promise<PCMBlock[]> {
    const p = this.entries.get(key);
    if (!p) return Promise.reject(new InterfaceError('pcm_conflict', 'unknown parent'));
    if (p.final_frame_count !== null) return Promise.reject(new InterfaceError('pcm_conflict', 'parent ended'));
    if (pcm.length % p.bytesPerFrame) return Promise.reject(new InterfaceError('synthesis_protocol_error', 'partial frame'));
    if (pcm.length > this.t.memory_bytes_per_lane) { this.o.onFault('spool_full', key); return Promise.reject(new InterfaceError('spool_full')); }
    const run = p.writes.then(() => this.write(p, pcm));
    p.writes = run.then(() => undefined, () => undefined);
    return run;
  }
  private async write(p: SpoolParent, pcm: Buffer): Promise<PCMBlock[]> {
    const blocks: PCMBlock[] = [];
    let offset = 0;
    while (offset < pcm.length) {
      const page = await this.writablePage(p);
      const room = (page.capacity_frames - page.frames) * p.bytesPerFrame;
      const chunk = pcm.subarray(offset, offset + Math.min(room, pcm.length - offset));
      const position = page.frames * p.bytesPerFrame;
      try {
        let done = 0;
        while (done < chunk.length) {
          const { bytesWritten } = await page.handle!.write(chunk, done, chunk.length - done, position + done);
          if (bytesWritten <= 0) throw new Error('short write');
          done += bytesWritten;
        }
      } catch (e) {
        const reason = (e as NodeJS.ErrnoException).code === 'ENOSPC' ? 'spool_full' : 'spool_write_failed';
        this.o.onFault(reason, p.key);
        throw new InterfaceError(reason, String((e as Error).message));
      }
      const frames = chunk.length / p.bytesPerFrame, first = page.first_frame + page.frames;
      blocks.push({ call_id: this.o.callId, lane: this.o.lane, parent_id: p.parent.parent_id, attempt: p.parent.attempt,
        output_epoch: p.parent.output_epoch, target_generation: p.parent.target_generation, first_frame: first, frame_count: frames,
        page_id: page.page_id, file: page.file, byte_offset: position, byte_count: chunk.length, format: { ...p.parent.format },
        predecessor_first_frame: p.last_block_first, written: true });
      page.frames += frames; p.written_through += frames; p.last_block_first = first; p.dirty = true;
      this.unchecked += chunk.length; offset += chunk.length;
    }
    if (this.unchecked >= this.t.checkpoint_bytes) void this.checkpoint();
    return blocks;
  }
  private async writablePage(p: SpoolParent): Promise<Page> {
    const last = p.pages.at(-1);
    if (last && !last.retired && last.handle && last.frames < last.capacity_frames) return last;
    if (last?.handle) { await last.handle.close(); last.handle = null; }
    const capacity = this.pageCapacityFrames(p.bytesPerFrame), bytes = capacity * p.bytesPerFrame;
    const own = p.pages.filter((x) => !x.retired).length * bytes;
    if (own + bytes > this.t.disk_bytes_per_lane) { this.o.onFault('generation_exceeds_reservation', p.key); throw new InterfaceError('generation_exceeds_reservation'); }
    if (this.diskUsed() + bytes > this.t.disk_bytes_per_lane) { this.o.onFault('spool_full', p.key); throw new InterfaceError('spool_full'); }
    const page_id = randomUUID(), file = path.join(this.o.root, `${page_id}.pcm`);
    let handle: FileHandle;
    // the file exists before the page is listed: an orphan sweep running meanwhile must see it as this spool's
    this.creating.add(file);
    try { handle = await fs.open(file, 'wx', 0o600); }
    catch (e) { this.creating.delete(file); this.o.onFault('spool_write_failed', p.key); throw new InterfaceError('spool_write_failed', String((e as Error).message)); }
    const page: Page = { page_id, file, first_frame: p.written_through, capacity_frames: capacity, frames: 0, durable_frames: 0, handle, retired: false };
    p.pages.push(page);
    this.creating.delete(file);
    return page;
  }

  /** The parent's generation ended (complete or failed): no more PCM; returns the final frame count. */
  async endParent(key: ParentKey): Promise<number> {
    const p = this.entries.get(key);
    if (!p) throw new InterfaceError('pcm_conflict', 'unknown parent');
    await p.writes;
    p.final_frame_count ??= p.written_through; p.dirty = true;
    return p.final_frame_count;
  }
  /** Capture no longer needs frames below `through` (rendered, or released by a fence). */
  release(key: ParentKey, through: number): void {
    const p = this.entries.get(key);
    if (!p || through <= p.released_through) return;
    p.released_through = Math.min(through, p.written_through); p.dirty = true;
  }
  /** Frames fenced and never rendered: capture will not read them. */
  discard(key: ParentKey, range: SampleRange): void {
    const p = this.entries.get(key);
    if (!p) return;
    p.discarded = range; p.dirty = true;
  }
  pin(key: ParentKey): void { const p = this.entries.get(key); if (p) p.pins++; }
  /** Dropping the last pin lets the next checkpoint retire what release already allowed. */
  unpin(key: ParentKey): void { const p = this.entries.get(key); if (p && p.pins > 0) { p.pins--; if (!p.pins) p.dirty = true; } }
  /** The frame below which capture needs nothing more of this parent. */
  private releasedEnd(p: SpoolParent): number { return Math.max(p.released_through, p.discarded && p.discarded.first <= p.released_through ? p.discarded.end_exclusive : 0); }

  private snapshotOf(p: SpoolParent): ParentSnapshot {
    return {
      parent: p.parent,
      pages: p.pages.filter((x) => !x.retired).map((x) => ({ page_id: x.page_id, file: x.file, first_frame: x.first_frame, frame_count: x.frames,
        byte_count: x.frames * p.bytesPerFrame })),
      counters: { written_through: p.written_through, durable_through: p.durable_through },
      released_through: p.released_through, discarded: p.discarded, retired_through: p.retired_through, final_frame_count: p.final_frame_count,
    };
  }

  /** fsync, then the parent snapshot in the journal; only then the durable watermark moves. Then pages whose release is durable are retired. */
  checkpoint(): Promise<void> {
    if (this.checkpointing || this.closed) return this.checkpointing ?? Promise.resolve();
    this.checkpointing = this.runCheckpoint().finally(() => { this.checkpointing = null; });
    return this.checkpointing;
  }
  private async runCheckpoint(): Promise<void> {
    const dirty = [...this.entries.values()].filter((p) => p.dirty);
    if (!dirty.length) return;
    this.unchecked = 0;
    const acks: { parent_key: ParentKey; durable_through: number }[] = [];
    let freed = false;
    for (const p of dirty) {
      const through = p.written_through;
      try {
        for (const page of p.pages) if (!page.retired && page.handle && page.frames > page.durable_frames) await page.handle.sync();
      } catch (e) { this.o.onFault('spool_write_failed', p.key); this.o.onJournalError(reasonOf(e)); continue; }
      p.dirty = false;
      const releasedEnd = this.releasedEnd(p);
      try {
        const snap = { ...this.snapshotOf(p), counters: { written_through: through, durable_through: through } };
        p.snapshot_revision = await this.o.journal.snapshot(snapshotKeys.parent(p.key), this.o.lane, p.snapshot_revision, snap);
        p.persisted_release = releasedEnd;
      } catch (e) { p.dirty = true; this.o.onJournalError(reasonOf(e)); continue; }
      for (const page of p.pages) if (page.first_frame + page.frames <= through) page.durable_frames = page.frames;
      if (through > p.durable_through) { p.durable_through = through; acks.push({ parent_key: p.key, durable_through: through }); }
      if (await this.retire(p)) freed = true;
    }
    if (acks.length) this.o.onDurable(acks);
    if (freed) this.o.onSpace();
  }
  /** Unlinks pages below the durable released watermark that no pin holds; the next checkpoint persists `retired_through`.
   *  Returns whether any page was unlinked. */
  private async retire(p: SpoolParent): Promise<boolean> {
    if (p.pins > 0) return false;
    const end = p.persisted_release;
    let unlinked = false;
    for (const page of p.pages) {
      if (page.retired || page.first_frame + page.frames > end || page.frames === 0) continue;
      if (page.handle) { await page.handle.close(); page.handle = null; }
      try { await fs.unlink(page.file); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') { this.o.onFault('spool_write_failed', p.key); return unlinked; } }
      page.retired = true; p.retired_through = page.first_frame + page.frames; p.dirty = true; unlinked = true;
    }
    if (p.final_frame_count !== null && p.retired_through >= p.final_frame_count && p.pages.every((x) => x.retired)) {
      await this.o.journal.snapshot(snapshotKeys.parent(p.key), this.o.lane, p.snapshot_revision, this.snapshotOf(p))
        .then((r) => { p.snapshot_revision = r; this.entries.delete(p.key); }, (e) => this.o.onJournalError(reasonOf(e)));
    }
    return unlinked;
  }

  /** Rebuilds this lane's parents from their leases and last checkpoints. A page a parent still needs that is missing or short is
   *  reported on the parent, never replaced with silence. */
  async restore(): Promise<void> {
    let after = 0;
    for (;;) {
      const page = await this.o.journal.replay(after, REPLAY_PAGE, ['output_lease']);
      if (!page.length) break;
      after = page.at(-1)!.cursor;
      for (const event of page) {
        if (event.lane !== this.o.lane || !event.key.startsWith('lease:')) continue;
        const parent = event.payload as Parent;
        const key = event.key.slice('lease:'.length);
        if (this.entries.has(key)) continue;
        const snap = await this.o.journal.readSnapshot(snapshotKeys.parent(key));
        const entry = this.register(parent);
        entry.dirty = false;
        if (!snap) continue;
        const s = snap.payload as ParentSnapshot;
        entry.snapshot_revision = snap.revision;
        entry.written_through = s.counters.written_through; entry.durable_through = s.counters.durable_through;
        entry.released_through = s.released_through; entry.discarded = s.discarded; entry.retired_through = s.retired_through;
        entry.final_frame_count = s.final_frame_count; entry.persisted_release = this.releasedEnd(entry);
        const capacity = this.pageCapacityFrames(entry.bytesPerFrame);
        for (const pg of s.pages) {
          if (path.dirname(pg.file) !== this.o.root || !PAGE_NAME.test(path.basename(pg.file))) { entry.file_failure = 'pcm_file_unavailable'; continue; }
          const needed = pg.first_frame + pg.frame_count > this.releasedEnd(entry);
          let size = -1;
          try { const st = await fs.lstat(pg.file); if (st.isFile() && !st.isSymbolicLink()) size = st.size; } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
          if (size < 0 || size < pg.byte_count) {
            if (needed) entry.file_failure = size < 0 ? 'pcm_file_unavailable' : 'pcm_file_short_read';
            continue;
          }
          entry.pages.push({ page_id: pg.page_id, file: pg.file, first_frame: pg.first_frame, capacity_frames: capacity, frames: pg.frame_count,
            durable_frames: pg.frame_count, handle: null, retired: false });
        }
      }
    }
    await this.countOrphans();
  }
  /** Page files no restored parent names: their bytes count against the lane until cleanupOrphans removes them. */
  private async countOrphans(): Promise<void> {
    const known = new Set<string>();
    for (const p of this.entries.values()) for (const page of p.pages) known.add(page.file);
    this.orphanBytes = 0;
    for (const name of await fs.readdir(this.o.root)) {
      const file = path.join(this.o.root, name);
      if (!PAGE_NAME.test(name) || known.has(file)) continue;
      try { this.orphanBytes += (await fs.lstat(file)).size; } catch { /* removed meanwhile: nothing to count */ }
    }
  }

  /** Adds the pages capture holds that the last checkpoint did not name (written and published before the worker stopped). */
  reconcile(inventory: ParentInventory[]): void {
    for (const item of inventory) {
      const p = this.entries.get(item.parent_key);
      if (!p) continue;
      const capacity = this.pageCapacityFrames(p.bytesPerFrame);
      for (const pg of item.pages) {
        if (p.pages.some((x) => x.page_id === pg.page_id)) continue;
        if (path.dirname(pg.file) !== this.o.root || !PAGE_NAME.test(path.basename(pg.file)) || pg.byte_count % p.bytesPerFrame) continue;
        const frames = pg.byte_count / p.bytesPerFrame;
        p.pages.push({ page_id: pg.page_id, file: pg.file, first_frame: pg.first_frame, capacity_frames: capacity, frames, durable_frames: 0, handle: null, retired: false });
        p.written_through = Math.max(p.written_through, pg.first_frame + frames); p.dirty = true;
      }
      p.pages.sort((a, b) => a.first_frame - b.first_frame);
      this.release(item.parent_key, item.counters.rendered_through);
    }
  }

  /** Removes page files that no parent names and no live capture inventory lists; their bytes count until they are gone. */
  async cleanupOrphans(live: Iterable<string>): Promise<number> {
    const held = new Set(live);
    // asked again for each file after every await: a parent may open a page while the sweep runs
    const own = (file: string): boolean => this.creating.has(file) || [...this.entries.values()].some((p) => p.pages.some((page) => page.file === file));
    let removed = 0;
    this.orphanBytes = 0;
    for (const name of await fs.readdir(this.o.root)) {
      if (!PAGE_NAME.test(name)) continue;
      const file = path.join(this.o.root, name);
      if (held.has(file) || own(file)) continue;
      let size = 0;
      try { size = (await fs.lstat(file)).size; } catch { continue; }
      if (own(file)) continue;
      this.orphanBytes += size;
      try { await fs.unlink(file); this.orphanBytes -= size; removed++; } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') this.o.onFault('spool_write_failed', null); }
    }
    if (removed > 0) this.o.onSpace();
    return removed;
  }

  /** Capture holds nothing of this parent (absent from its complete inventory, or a fenced parent capture finished): every page
   *  becomes releasable, and the next checkpoint records that before any page is unlinked. */
  abandon(key: ParentKey): void {
    const p = this.entries.get(key);
    if (!p) return;
    p.final_frame_count ??= p.written_through;
    p.released_through = p.written_through; p.dirty = true;
  }

  async close(): Promise<void> {
    clearInterval(this.timer);
    await this.checkpoint();
    this.closed = true;
    for (const p of this.entries.values()) for (const page of p.pages) if (page.handle) { await page.handle.close().catch(() => undefined); page.handle = null; }
  }
}
