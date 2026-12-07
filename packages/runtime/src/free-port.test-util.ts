import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';

/**
 * A port the OS just handed out for port 0. Tests use this instead of fixed
 * numbers: node:test runs test files in parallel, so two files that both
 * picked e.g. 4361 used to collide (EADDRINUSE) at random.
 */
export function freePort(host = '127.0.0.1'): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, host, () => {
      const { port } = srv.address() as AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}
