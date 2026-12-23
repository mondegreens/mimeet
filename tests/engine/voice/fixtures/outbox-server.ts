import path from 'node:path';
import { makeOutbox, type OutboxLike, type OutboxPeer } from './engine-shapes.ts';
import { LineServer, replyTo, type LineConnection } from './line-server.ts';
import type { MemoryJournal } from './journal-memory.ts';
import { field } from './wait.ts';

export type OutboxServer = { server: LineServer; outbox: OutboxLike; close(): Promise<void> };

export async function startOutboxServer(dir: string, journal: MemoryJournal, pageLimit: number, socketPath = path.join(dir, 'o.sock')): Promise<OutboxServer> {
  const server = new LineServer(socketPath);
  const outbox = makeOutbox(journal, pageLimit);
  server.onConnection = (connection: LineConnection) => {
    const peer: OutboxPeer = {
      send: (message) => { if (connection.closed) return false; connection.send({ v: 1, ...message }); return true; },
      close: () => connection.destroy(),
    };
    let attached = false;
    connection.socket.on('data', () => {
      const hello = connection.ofType('main_hello')[0];
      if (hello !== undefined && !attached) {
        attached = true;
        connection.send(replyTo(hello));
        void outbox.attach(peer, String(field(hello, 'request_id')), Number(field(hello, 'after_cursor')));
      }
      for (const ack of connection.ofType('consumer_ack')) {
        const record = ack as Record<string, unknown>;
        if (record.applied === true) continue;
        record.applied = true;
        void outbox.acknowledged(Number(record.cursor));
      }
    });
    connection.socket.on('close', () => outbox.detach(peer));
  };
  await server.listen();
  return { server, outbox, close: () => server.close() };
}
