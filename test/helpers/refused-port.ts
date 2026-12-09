import { createConnection, createServer, type AddressInfo, type Socket } from 'node:net';

export interface RefusedPortHandle {
  readonly port: number;
  readonly baseUrl: string;
  readonly wsUrl: string;
  close(): Promise<void>;
}

/**
 * Reserves an ephemeral loopback port that guarantees ECONNREFUSED on Linux,
 * macOS, and Windows without closing the underlying socket (preventing parallel
 * `listen(0)` tests from reusing the port).
 *
 * Keeps an internal TCP server listening on `127.0.0.1:0` and a client socket
 * connected to it in ESTABLISHED state until `close()`. Because the client's
 * `localPort` is actively bound on `127.0.0.1`, `bind(0)` in other workers
 * will not allocate it; because the client socket is not in LISTEN state,
 * incoming TCP SYNs to `127.0.0.1:<port>` receive an immediate TCP RST
 * (ECONNREFUSED) across Linux (including WSL2 mirrored networking), macOS,
 * and Windows.
 */
export async function startRefusedPort(): Promise<RefusedPortHandle> {
  const acceptedSockets = new Set<Socket>();
  const server = createServer((socket) => {
    acceptedSockets.add(socket);
    socket.on('error', () => undefined);
    socket.once('close', () => {
      acceptedSockets.delete(socket);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo | null;
  if (address === null || typeof address === 'string') {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error('Failed to obtain TCP server address for refused port reservation');
  }

  const cleanup = async (): Promise<void> => {
    for (const socket of acceptedSockets) {
      socket.destroy();
    }
    acceptedSockets.clear();
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  };

  const client = createConnection({ host: '127.0.0.1', port: address.port });
  client.on('error', () => undefined);
  try {
    await new Promise<void>((resolve, reject) => {
      client.once('error', reject);
      client.once('connect', () => {
        client.off('error', reject);
        resolve();
      });
    });
  } catch (err) {
    client.destroy();
    await cleanup();
    throw err;
  }

  const port = client.localPort;
  if (typeof port !== 'number' || port <= 0) {
    client.destroy();
    await cleanup();
    throw new Error('Failed to obtain connected client localPort');
  }

  let closed = false;
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}/ws`,
    close: async () => {
      if (closed) {
        return;
      }
      closed = true;
      client.destroy();
      await cleanup();
    },
  };
}
