// Phrases shaped as the recognizer really sends them, and what became of each: heard (read from the sound given to capture), told to
// main as not heard, or neither.
import { dispositions, SAMPLE_RATE, withWorker, type LaneName, type WorkerRig, type WorkerRigOptions } from './worker-rig.ts';
import { sourceEventOf } from '../../../../engine/src/voice/source-outbox.ts';
import type { AnthropicCall, AnthropicReply } from '../mock-vendors/anthropic.ts';
import { parseParentKey } from './fake-capture.ts';
import { waitFor } from './wait.ts';

export const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
export const BOTH = { speak: 'en', listen: 'ru' };
export const HEARING = { speak: null, listen: 'ru' };
export type Said = Awaited<ReturnType<WorkerRig['say']>>;
/** The sample of the sound that is captured now, as the rig's source counts. */
export const sampleNow = (): number => Math.round(Number(process.hrtime.bigint() - 1_000_000_000n) / 1e9 * SAMPLE_RATE);
/** `from`: the sample its first word begins at; without it the phrases follow each other long before anything sounded. */
export type Late = { from?: number; ms?: number; language?: string; words?: boolean; cause?: string };

/** A small seeded generator, so a failing mix of delays is the same on every run. */
export function random(seed: number): () => number {
  let x = seed;
  return () => { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; return x / 2 ** 32; };
}

const clocks = new WeakMap<WorkerRig, number>();
/** One phrase as the recognizer sends it: its text now, its words and language `ms` later (never with `words: false`). */
export async function phrase(rig: WorkerRig, lane: LaneName, text: string, late: Late = {}): Promise<Said> {
  const words = text.split(' '), step = SAMPLE_RATE / 4, from = late.from ?? clocks.get(rig) ?? 10 * SAMPLE_RATE;
  clocks.set(rig, from + (words.length + 1) * step);
  const said = await rig.say(lane, text, { language: null, timing: { state: 'pending' }, ...(late.cause ? { cause: late.cause } : {}) });
  if (late.words === false) return said;
  const language = late.language ?? (lane === 'speak' ? 'ru' : 'en');
  const send = () => rig.worker.metadata(lane, { final: said.key, revision: 1, kind: 'timestamps', received_host_ns: String(process.hrtime.bigint()), language: { bcp47: language, vendor_code: language },
    words: words.map((word, i) => ({ text: word, start_frame: from + i * step, end_frame: from + (i + 1) * step - 1, type: 'word', speaker_id: 'speaker_0', logprob: null })) }, said.final, said.cursor);
  if (late.ms) setTimeout(() => { void send(); }, late.ms); else await send();
  return said;
}
/** The text of every phrase whose sound reached capture and was not stopped before any of it played, in the order capture plays them. */
export function heard(rig: WorkerRig, lane: LaneName): string[] {
  const texts = new Map(rig.dialogue.allContexts().map((context) => [context.id.split(':')[0]!, context.texts.join('')]));
  const ids: string[] = [];
  const silent = new Set([...rig.capture.silent].map((key) => { const { parentId, attempt } = parseParentKey(key); return `${parentId}:${attempt}`; }));
  for (const block of rig.capture.blocks()) {
    if (block.lane === lane && !silent.has(`${block.parent_id}:${block.attempt}`) && !ids.includes(block.parent_id)) ids.push(block.parent_id);
  }
  return ids.map((id) => texts.get(id) ?? '?');
}
export const echo = (call: AnthropicCall): AnthropicReply => ({ kind: 'translated', target_text: `to ${call.source}` });
export const saidCount = (rig: WorkerRig, count: number, ms = 8000): Promise<void> => waitFor(() => dispositions(rig, 'said').length >= count, ms, `${count} phrases said`);
/** What main is told of the phrases that were not heard whole. */
export const toldUnsaid = (rig: WorkerRig): { admission_id: string; reason: string; final_ids: string[] }[] => rig.journal.eventsOfKind('disposition')
  .map((event) => sourceEventOf(event as never)).filter((event) => event?.kind === 'unsaid') as never;
export const replay = (rig: WorkerRig, lane: LaneName, id: string): Promise<void> => rig.worker.replayRequest({ type: 'replay_request', lane, interval_id: id, command_generation: 1 });
export const run = (options: WorkerRigOptions, body: (rig: WorkerRig) => Promise<void>) => () => withWorker(options, body);
