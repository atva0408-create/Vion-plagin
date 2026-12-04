/**
 * The hook source: an HTTP endpoint the panel's own scripts — or anything else — press: POST /ring, optionally
 * with a token. This is the doorbell-customize path: «keyup» in the panel's log becomes a curl to here, and a
 * ring with no cloud and no sound in the way.
 */
import { createServer, type Server } from 'node:http';

import type { RingSourceHandle } from './ring.js';
import type { HookOptions } from './types.js';

export class HookSource implements RingSourceHandle {
  private server: Server | null = null;

  constructor(
    private readonly options: HookOptions,
    private readonly onRing: (info?: string) => void,
  ) {}

  async start(): Promise<void> {
    const server = createServer((req, res) => {
      const path = (req.url ?? '/').split('?')[0];
      if (req.method === 'POST' && path === '/ring') {
        const query = new URL(req.url ?? '/ring', 'http://localhost').searchParams;
        if (this.options.token && query.get('token') !== this.options.token) {
          res.writeHead(403, { 'Content-Type': 'text/plain' }).end('forbidden');
          return;
        }
        let body = '';
        req.setEncoding('utf8');
        req.on('data', (chunk: string) => {
          body += chunk;
          if (body.length > 4096) req.destroy();
        });
        req.on('end', () => {
          this.onRing(body.trim() || undefined);
          res.writeHead(200, { 'Content-Type': 'text/plain' }).end('ok');
        });
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' }).end('ring');
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.options.port, () => resolve());
    });
    this.server = server;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
