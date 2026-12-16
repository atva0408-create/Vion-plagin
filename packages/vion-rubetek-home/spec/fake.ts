// The fake Rubetek cloud for the specs: the routes keyed by "METHOD /path", every request recorded whole.
import { createServer, type Server, type ServerResponse } from 'node:http';

export interface Seen {
  method: string;
  path: string;
  query: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export interface FakeCloud {
  readonly seen: Seen[];
  start(): Promise<string>;
  close(): Promise<void>;
  reset(): void;
}

export type Route = (seen: Seen, res: ServerResponse) => void;

export function fakeCloud(routes: Record<string, Route>): FakeCloud {
  const seen: Seen[] = [];
  const server: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += String(chunk);
    });
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://fake');
      const entry: Seen = { method: req.method ?? '', path: url.pathname, query: url.search, headers: req.headers, body };
      seen.push(entry);
      const handler = routes[`${entry.method} ${entry.path}`];
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      if (!handler) {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'not_found' }));
        return;
      }
      handler(entry, res);
    });
  });
  return {
    seen,
    start: async () => {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      return `http://127.0.0.1:${port}/`;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
    reset: () => {
      seen.length = 0;
    },
  };
}

/** The answer helpers the routes use. */
export const json = (res: ServerResponse, status: number, value: unknown): void => {
  res.statusCode = status;
  res.end(JSON.stringify(value));
};