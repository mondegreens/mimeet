import http from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';

type Listener = (...args: never[]) => void;

export interface WsPeer {
  readonly readyState: number;
  send(data: string | Buffer, callback?: (error?: Error) => void): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  ping(data?: Buffer): void;
  on(event: string, listener: Listener): unknown;
  once(event: string, listener: Listener): unknown;
}

type VerifyInfo = { req: http.IncomingMessage; origin: string; secure: boolean };
type VerifyCallback = (accepted: boolean, code?: number, message?: string, headers?: Record<string, string>) => void;
type ServerOptions = {
  port: number;
  host: string;
  maxPayload?: number;
  verifyClient: (info: VerifyInfo, callback: VerifyCallback) => void;
  handleProtocols?: (protocols: Set<string>, request: http.IncomingMessage) => string | false;
};

interface WsServer {
  on(event: string, listener: Listener): unknown;
  close(callback?: () => void): void;
  address(): AddressInfo | string | null;
  readonly clients: Set<WsPeer>;
}

type WsPackage = {
  WebSocketServer: new (options: ServerOptions) => WsServer;
  WebSocket: new (url: string, protocols?: string | string[], options?: { headers?: Record<string, string> }) => WsPeer;
};

const requireFromHere = createRequire(import.meta.url);
const wsPackage = requireFromHere('../../../../engine/node_modules/ws') as WsPackage;

export const OPEN = 1;

export type Refusal = { at: number; code: string; detail: string };

export type Admission = { accepted: true } | { accepted: false; status: number; message: string };

export type UpgradeRequest = { url: URL; headers: http.IncomingHttpHeaders; protocols: string[] };

export abstract class MockServer {
  readonly refusals: Refusal[] = [];
  readonly sockets = new Set<WsPeer>();
  private server: WsServer | null = null;
  private counter = 0;
  port = 0;

  protected abstract admit(request: UpgradeRequest): Admission;
  protected abstract connected(peer: WsPeer, request: UpgradeRequest): void;

  get url(): string {
    return `ws://127.0.0.1:${this.port}`;
  }

  async listen(): Promise<void> {
    const server = new wsPackage.WebSocketServer({
      port: 0,
      host: '127.0.0.1',
      maxPayload: 8 * 1024 * 1024,
      verifyClient: (info, callback) => {
        const request = this.requestOf(info.req);
        const verdict = this.admit(request);
        if (verdict.accepted) callback(true);
        else { this.refuse('upgrade', `${verdict.status} ${verdict.message}`); callback(false, verdict.status, verdict.message); }
      },
      handleProtocols: (protocols) => (protocols.size > 0 ? [...protocols][0] : false),
    });
    server.on('connection', ((peer: WsPeer, req: http.IncomingMessage) => {
      this.sockets.add(peer);
      peer.on('close', (() => { this.sockets.delete(peer); }) as Listener);
      this.connected(peer, this.requestOf(req));
    }) as Listener);
    await new Promise<void>((resolve) => server.on('listening', resolve as Listener));
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
  }

  private requestOf(req: http.IncomingMessage): UpgradeRequest {
    const header = req.headers['sec-websocket-protocol'];
    const protocols = typeof header === 'string' ? header.split(',').map((p) => p.trim()).filter((p) => p.length > 0) : [];
    return { url: new URL(req.url ?? '/', 'ws://127.0.0.1'), headers: req.headers, protocols };
  }

  refuse(code: string, detail: string): void {
    this.refusals.push({ at: this.counter++, code, detail });
  }

  refusalCodes(): string[] {
    return this.refusals.map((refusal) => refusal.code);
  }

  async close(): Promise<void> {
    for (const peer of this.sockets) peer.terminate();
    const server = this.server;
    this.server = null;
    if (server === null) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

export function openClient(url: string, headers: Record<string, string> = {}, protocols?: string[]): WsPeer {
  return new wsPackage.WebSocket(url, protocols, { headers });
}

export type ClientTape = { messages: { data: Buffer; binary: boolean }[]; closed: { code: number; reason: string } | null; error: string | null };

export function tapeClient(peer: WsPeer): ClientTape {
  const tape: ClientTape = { messages: [], closed: null, error: null };
  peer.on('message', ((data: Buffer, isBinary: boolean) => { tape.messages.push({ data, binary: isBinary }); }) as Listener);
  peer.on('close', ((code: number, reason: Buffer) => { tape.closed = { code, reason: reason.toString('utf8') }; }) as Listener);
  peer.on('error', ((error: Error) => { tape.error = error.message; }) as Listener);
  return tape;
}

export function whenOpen(peer: WsPeer): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    peer.once('open', resolve as Listener);
    peer.once('error', ((error: Error) => reject(error)) as Listener);
    peer.once('close', (() => reject(new Error('closed before open'))) as Listener);
  });
}

export function jsonOf(message: { data: Buffer }): Record<string, unknown> {
  return JSON.parse(message.data.toString('utf8')) as Record<string, unknown>;
}

export function sendJson(peer: WsPeer, value: unknown): void {
  if (peer.readyState === OPEN) peer.send(JSON.stringify(value));
}
