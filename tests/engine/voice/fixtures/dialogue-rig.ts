import * as dialogueModule from '../../../../engine/src/voice/dialogue.ts';
import * as httpModule from '../../../../engine/src/voice/dialogue-http.ts';
import { construct } from './bind.ts';
import { tunablesWith } from './tunables.ts';
import { EventTape, waitFor, waitForValue } from './wait.ts';
import { DialogueServer, type ContextRecord, type DialogueMockOptions } from '../mock-vendors/dialogue.ts';
import { DialogueHttpMock, type DialogueHttpOptions } from '../mock-vendors/dialogue-http.ts';
import { PCM_48K_MONO } from './audio.ts';

export const VOICE = 'voice-a';
export const KEY = 'test-elevenlabs-key';

export type DialogueContextLike = { append(text: string): unknown; flush(): unknown; end(): unknown; cancel(): unknown; on(name: string, listener: (payload: never) => void): unknown };
export type DialogueSocketLike = { open(parentId: string, firstText: string): DialogueContextLike; readonly contextCount: number; close(): unknown; on(name: string, listener: (payload: never) => void): unknown };
export type HttpDialogueLike = { synthesize(sealed: string, signal: AbortSignal): Promise<{ frames: number; failed: string | null; cancelled: boolean }>; on?(name: string, listener: (payload: never) => void): unknown };

export function parentFor(id: string, attempt = 0, changes: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    parent_id: id, lane: 'speak', attempt, output_epoch: 1, target_generation: 1, output_lease: `lease-${id}-${attempt}`,
    synthesis: { endpoint: 'dialogue_ws', model: 'eleven_v4_turbo', voice_id: VOICE, context_id: null },
    ordered_range_ids: [], input: 'open', generation: 'active', format: PCM_48K_MONO, ...changes,
  };
}

export type DialogueFixture = { server: DialogueServer; socket: DialogueSocketLike; faults: string[]; close(): Promise<void> };

export async function startDialogue(options: { mock?: DialogueMockOptions; tunables?: Record<string, unknown>; socket?: Record<string, unknown> } = {}): Promise<DialogueFixture> {
  const server = new DialogueServer(options.mock);
  await server.listen();
  const build = (): DialogueSocketLike => construct<DialogueSocketLike>(dialogueModule, 'DialogueSocket', {
    key: KEY, model: 'eleven_v4_turbo', voiceId: VOICE, outputFormat: 'pcm_48000', format: PCM_48K_MONO, languageCode: 'en', url: server.endpoint,
    tunables: tunablesWith(options.tunables ?? {}), locators: [], ...options.socket,
  });
  let socket: DialogueSocketLike;
  try { socket = build(); } catch (e) { await server.close(); throw e; }
  const faults: string[] = [];
  socket.on('fault', ((reason: unknown) => { faults.push(String(reason)); }) as (payload: never) => void);
  return { server, socket, faults, close: async () => { await Promise.resolve(socket.close()).catch(() => undefined); await server.close(); } };
}

export type ContextProbe = { tape: EventTape; pcm(): Buffer; frames(): number; done(boundMs?: number): Promise<Record<string, unknown>> };

export function probe(context: DialogueContextLike): ContextProbe {
  const tape = new EventTape();
  tape.attach(context, ['pcm', 'done']);
  const chunks = (): { first_frame: number; pcm: Buffer }[] => tape.named('pcm') as { first_frame: number; pcm: Buffer }[];
  return {
    tape,
    frames: () => chunks().reduce((sum, chunk) => sum + chunk.pcm.length / 2, 0),
    pcm: () => {
      let expected = 0;
      for (const chunk of chunks()) {
        if (chunk.first_frame !== expected) throw new Error(`pcm events are not contiguous: expected frame ${expected}, got ${chunk.first_frame}`);
        expected += chunk.pcm.length / 2;
      }
      return Buffer.concat(chunks().map((chunk) => chunk.pcm));
    },
    done: async (boundMs = 8000) => (await waitForValue(() => tape.named('done')[0], boundMs, 'the context to finish')) as Record<string, unknown>,
  };
}

/** A context is opened by its parent id (the context id of a parent's first attempt; a retry opens a new parent attempt id). */
export async function openContext(fixture: DialogueFixture, id: string, text: string, attempt = 0): Promise<DialogueContextLike> {
  return fixture.socket.open(attempt ? `${id}:${attempt}` : id, text);
}

export function contextRecord(fixture: DialogueFixture, index = 0): ContextRecord {
  return fixture.server.mock.allContexts()[index];
}

export async function waitForContexts(fixture: DialogueFixture, count: number, boundMs = 4000): Promise<void> {
  await waitFor(() => fixture.server.mock.allContexts().length >= count, boundMs, `${count} contexts at the service`);
}

export type HttpFixture = { mock: DialogueHttpMock; dialogue: HttpDialogueLike; close(): Promise<void> };

export async function startHttpDialogue(options: { mock?: DialogueHttpOptions; tunables?: Record<string, unknown>; dialogue?: Record<string, unknown> } = {}): Promise<HttpFixture> {
  const mock = new DialogueHttpMock(options.mock);
  await mock.listen();
  const dialogue = construct<HttpDialogueLike>(httpModule, 'HttpDialogue', {
    key: KEY, model: 'eleven_v3', voiceId: VOICE, outputFormat: 'pcm_48000', format: PCM_48K_MONO, locale: 'ny', url: mock.endpoint,
    tunables: tunablesWith(options.tunables ?? {}), locators: [], ...options.dialogue,
  });
  return { mock, dialogue, close: () => mock.close() };
}

export async function runHttp(fixture: HttpFixture, text: string): Promise<ContextProbe & { settled: Promise<unknown> }> {
  const tape = new EventTape();
  const attached = (target: unknown): void => { if (target !== null && typeof target === 'object' && typeof (target as { on?: unknown }).on === 'function') tape.attach(target, ['pcm', 'done']); };
  attached(fixture.dialogue);
  const returned = fixture.dialogue.synthesize(text, new AbortController().signal);
  attached(returned);
  const settled = Promise.resolve(returned);
  const chunks = (): { first_frame: number; pcm: Buffer }[] => tape.named('pcm') as { first_frame: number; pcm: Buffer }[];
  return {
    tape, settled,
    frames: () => chunks().reduce((sum, chunk) => sum + chunk.pcm.length / 2, 0),
    pcm: () => {
      let expected = 0;
      for (const chunk of chunks()) {
        if (chunk.first_frame !== expected) throw new Error(`pcm events are not contiguous: expected frame ${expected}, got ${chunk.first_frame}`);
        expected += chunk.pcm.length / 2;
      }
      return Buffer.concat(chunks().map((chunk) => chunk.pcm));
    },
    /** the HTTP route reports completion by its result, not by an event */
    done: async (boundMs = 8000) => (await Promise.race([settled,
      new Promise((_, reject) => { setTimeout(() => reject(new Error(`timed out after ${boundMs} ms waiting for the http dialogue to finish`)), boundMs).unref(); })])) as Record<string, unknown>,
  };
}
