// One recognizer WebSocket: a bounded open, network evidence kept apart from recognition progress, and a close that never ends a
// provider stream by accident. Adapters build on it; the source owner decides what a failure means.
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';

export type SocketOptions = { url: string; headers: Record<string, string>; openTimeoutMs: number;
  /** WebSocket protocol ping period for network evidence; 0 when the provider defines its own keepalive message */
  pingEveryMs: number };
export type SocketClose = { code: number; reason: string };

export class RecognizerSocket extends EventEmitter {
  private ws?: WebSocket;
  private pingTimer?: NodeJS.Timeout;
  private readonly o: SocketOptions;
  /** the last time any frame or pong arrived (network evidence only, never recognition progress) */
  lastNetworkMs = 0;
  closed = false;
  constructor(o: SocketOptions) { super(); this.o = o; }
  get open(): boolean { return !!this.ws && this.ws.readyState === WebSocket.OPEN; }
  /** Opens within the bound; the service's own refusal reason travels with the failure. */
  connect(url = this.o.url): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, { headers: this.o.headers, handshakeTimeout: this.o.openTimeoutMs });
      this.ws = ws; this.closed = false;
      let settled = false;
      const fail = (error: Error) => { if (settled) return; settled = true; ws.terminate(); reject(error); };
      ws.once('unexpected-response', (_request, response) => {
        const why = String(response.headers['x-error'] ?? response.headers['dg-error'] ?? response.statusMessage ?? '').slice(0, 200);
        fail(new Error(`http_${response.statusCode}${why ? `: ${why}` : ''}`));
      });
      ws.once('error', (error) => fail(error));
      ws.once('open', () => {
        if (settled) return; settled = true;
        this.lastNetworkMs = Date.now(); this.wire(ws); resolve();
      });
    });
  }
  private wire(ws: WebSocket): void {
    ws.on('message', (data: WebSocket.RawData, isBinary: boolean) => {
      if (this.ws !== ws) return;
      this.lastNetworkMs = Date.now();
      try { this.emit('frame', isBinary ? data as Buffer : data.toString(), isBinary); }
      catch (error) { this.emit('protocol_error', String(error instanceof Error ? error.message : error)); }
    });
    ws.on('pong', () => { if (this.ws === ws) this.lastNetworkMs = Date.now(); });
    ws.on('error', () => { /* the close event follows and carries the outcome */ });
    ws.on('close', (code: number, reason: Buffer) => {
      if (this.ws !== ws) return;
      clearInterval(this.pingTimer); this.closed = true;
      this.emit('closed', { code, reason: reason.toString() } satisfies SocketClose);
    });
    clearInterval(this.pingTimer);
    if (this.o.pingEveryMs > 0) this.pingTimer = setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.ping(); }, this.o.pingEveryMs);
  }
  /** False when the socket cannot take the frame now; the caller keeps it. */
  send(data: Buffer | string): boolean {
    if (!this.open) return false;
    this.ws!.send(data); return true;
  }
  /** Closes with an explicit code; 1000 only for a completed stream (for Soniox it ends the stream). */
  close(code: number): void {
    clearInterval(this.pingTimer);
    const ws = this.ws; if (!ws) return;
    if (ws.readyState === WebSocket.CONNECTING) ws.terminate(); else if (ws.readyState === WebSocket.OPEN) ws.close(code);
  }
  /** Drops the connection without a close frame (half-open handling and resume). */
  terminate(): void { clearInterval(this.pingTimer); this.ws?.terminate(); }
  /** Stops listening to the current connection without closing it gracefully: a replaced Soniox connection is ignored. */
  detach(): void { clearInterval(this.pingTimer); const ws = this.ws; this.ws = undefined; ws?.removeAllListeners('message'); ws?.terminate(); }
}
