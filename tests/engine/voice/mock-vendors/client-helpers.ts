import { jsonOf, openClient, tapeClient, whenOpen, type ClientTape, type WsPeer } from './ws-host.ts';
import { waitFor } from '../fixtures/wait.ts';

export type Connected = { peer: WsPeer; tape: ClientTape };

export async function connectClient(url: string, headers: Record<string, string> = {}, protocols?: string[]): Promise<Connected> {
  const peer = openClient(url, headers, protocols);
  const tape = tapeClient(peer);
  await whenOpen(peer);
  return { peer, tape };
}

export async function connectOrRefusal(url: string, headers: Record<string, string> = {}, protocols?: string[]): Promise<{ connected: Connected | null; refusal: string | null }> {
  const peer = openClient(url, headers, protocols);
  const tape = tapeClient(peer);
  try {
    await whenOpen(peer);
    return { connected: { peer, tape }, refusal: null };
  } catch (error) {
    return { connected: null, refusal: error instanceof Error ? error.message : String(error) };
  }
}

export function jsonMessages(tape: ClientTape): Record<string, unknown>[] {
  return tape.messages.filter((message) => !message.binary).map((message) => jsonOf(message));
}

export async function waitForJson(tape: ClientTape, match: (message: Record<string, unknown>) => boolean, boundMs = 3000): Promise<Record<string, unknown>> {
  let found: Record<string, unknown> | undefined;
  await waitFor(() => { found = jsonMessages(tape).find(match); return found !== undefined; }, boundMs, 'a matching server message');
  return found as Record<string, unknown>;
}

export async function waitForClose(tape: ClientTape, boundMs = 3000): Promise<{ code: number; reason: string }> {
  await waitFor(() => tape.closed !== null, boundMs, 'the connection to close');
  return tape.closed as { code: number; reason: string };
}

export function sendText(peer: WsPeer, value: unknown): void {
  peer.send(typeof value === 'string' ? value : JSON.stringify(value));
}
