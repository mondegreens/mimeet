import net from 'node:net';
import { waitFor } from './wait.ts';

/** A pass-through in front of a mock service whose new connections open only after `delayMs`, as over a slow network. */
export async function slowOpen(delayMs: number): Promise<{ url(path: string): string; to(endpoint: string): void; opening(count: number): Promise<void>; close(): void }> {
  let target = 0, asked = 0;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    asked++; client.pause(); client.on('error', () => client.destroy()); sockets.add(client);
    setTimeout(() => {
      const upstream = net.connect(target, '127.0.0.1');
      sockets.add(upstream);
      upstream.on('error', () => client.destroy());
      client.pipe(upstream); upstream.pipe(client);
      client.on('close', () => upstream.destroy()); upstream.on('close', () => client.destroy());
      client.resume();
    }, delayMs);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  return {
    url: (path) => `ws://127.0.0.1:${(server.address() as net.AddressInfo).port}${path}`,
    to: (endpoint) => { target = Number(new URL(endpoint.replace(/^ws/, 'http')).port); },
    opening: (count) => waitFor(() => asked >= count, 5000, `connection ${count} to be asked for`),
    close: () => { for (const socket of sockets) socket.destroy(); server.close(); },
  };
}
