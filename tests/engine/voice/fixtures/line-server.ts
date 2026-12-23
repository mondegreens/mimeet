import fs from 'node:fs';
import net from 'node:net';
import { field, waitFor, waitForValue } from './wait.ts';

export type LineMessage = Record<string, unknown>;

export class LineConnection {
  readonly socket: net.Socket;
  readonly received: LineMessage[] = [];
  closed = false;
  private pending = '';

  constructor(socket: net.Socket) {
    this.socket = socket;
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      this.pending += chunk;
      let newline = this.pending.indexOf('\n');
      while (newline >= 0) {
        const line = this.pending.slice(0, newline);
        this.pending = this.pending.slice(newline + 1);
        if (line.length > 0) this.received.push(JSON.parse(line) as LineMessage);
        newline = this.pending.indexOf('\n');
      }
    });
    socket.on('close', () => { this.closed = true; });
    socket.on('error', () => { this.closed = true; });
  }

  send(message: LineMessage): void {
    if (!this.closed) this.socket.write(`${JSON.stringify(message)}\n`);
  }

  ofType(type: string): LineMessage[] {
    return this.received.filter((message) => message.type === type);
  }

  async waitForType(type: string, count = 1, boundMs = 5000): Promise<LineMessage[]> {
    await waitFor(() => this.ofType(type).length >= count, boundMs, `${count} x ${type} message`);
    return this.ofType(type);
  }

  destroy(): void {
    this.socket.destroy();
  }
}

export class LineServer {
  readonly path: string;
  readonly connections: LineConnection[] = [];
  private server: net.Server | null = null;
  onConnection: (connection: LineConnection) => void = () => {};

  constructor(socketPath: string) {
    this.path = socketPath;
  }

  async listen(): Promise<void> {
    fs.rmSync(this.path, { force: true });
    this.server = net.createServer((socket) => {
      const connection = new LineConnection(socket);
      this.connections.push(connection);
      this.onConnection(connection);
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.path, resolve);
    });
  }

  async waitForConnection(count = 1, boundMs = 5000): Promise<LineConnection> {
    return waitForValue(() => this.connections[count - 1], boundMs, `connection ${count}`);
  }

  get lastConnection(): LineConnection | undefined {
    return this.connections[this.connections.length - 1];
  }

  dropAll(): void {
    for (const connection of this.connections) connection.destroy();
  }

  async close(): Promise<void> {
    this.dropAll();
    const server = this.server;
    this.server = null;
    if (server !== null) await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(this.path, { force: true });
  }
}

export function envelope(type: string, callId: string, captureInstance: string, seq: number, extra: LineMessage = {}): LineMessage {
  return { v: 1, type, call_id: callId, capture_instance: captureInstance, worker_instance: 'worker-1', seq, ...extra };
}

export function replyTo(request: LineMessage, value: unknown = {}): LineMessage {
  return { v: 1, type: 'reply', request_id: field(request, 'request_id'), ok: true, value };
}
