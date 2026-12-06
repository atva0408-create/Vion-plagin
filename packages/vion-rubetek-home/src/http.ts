/**
 * The HTTP the two Rubetek clouds speak: the retry ladder of the Python wrapper — the 401 answers run the token
 * refresh and the request goes again, the 429 waits the backoff, the connector failure and the timeout end the
 * attempt at once. The fetch implementation is injectable so a spec can answer from a fake server.
 */
import { ConnectorError, DdosError, TimeoutError, UnauthorizedError, UnknownError } from './errors.js';

export interface HttpOptions {
  /** the fetch to run the requests with; the global one by default */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  retryCount?: number;
  retryTimeoutMs?: number;
  /** the token refresh the 401 answers run through */
  onUnauthorized?: () => Promise<void>;
  log?: (message: string) => void;
}

export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_RETRY_COUNT = 5;
export const DEFAULT_RETRY_TIMEOUT_MS = 1_000;

export interface SendInit {
  method?: string;
  headers?: Record<string, string>;
  params?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
}

/** The query string of a request — the keys travel as they are written (q[model_type_eq] and the like). */
export function withParams(url: string, params?: SendInit['params']): string {
  if (!params) return url;
  const q = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined) q.set(key, String(value));
  const query = q.toString();
  return query ? `${url}${url.includes('?') ? '&' : '?'}${query}` : url;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** One request with the retry ladder; the answer is the parsed JSON body, or the raw text when it is not JSON. */
export async function sendJson(opts: HttpOptions, url: string, init: SendInit = {}): Promise<unknown> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const retryCount = opts.retryCount ?? DEFAULT_RETRY_COUNT;
  const retryTimeoutMs = opts.retryTimeoutMs ?? DEFAULT_RETRY_TIMEOUT_MS;
  let last: Error | null = null;
  for (let attempt = 0; attempt < retryCount; attempt++) {
    const target = withParams(url, init.params);
    let res: Response;
    try {
      res = await fetchImpl(target, {
        method: init.method ?? 'GET',
        headers: init.headers,
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw new TimeoutError(`the request to ${target} timed out: ${message}`);
      }
      throw new ConnectorError(`the request to ${target} failed: ${message}`);
    }
    opts.log?.(`${init.method ?? 'GET'} ${target} -> ${res.status}`);
    if (res.status === 401) {
      if (!opts.onUnauthorized) throw new UnauthorizedError(`the cloud refused the token at ${target}`, 401);
      await opts.onUnauthorized();
      last = new UnauthorizedError(`the cloud refused the token at ${target}`, 401);
      continue;
    }
    if (res.status === 429) {
      last = new DdosError(`the cloud rate-limited ${target}`, 429);
      await sleep(retryTimeoutMs * attempt);
      continue;
    }
    const text = await res.text();
    let json: unknown = text;
    if (text.startsWith('{') || text.startsWith('[')) {
      try {
        json = JSON.parse(text);
      } catch {
        // the body says it is JSON and is not — the text travels as it is
      }
    }
    if (res.status !== 200 && res.status !== 201 && res.status !== 204) {
      const body = json !== null && typeof json === 'object' ? (json as Record<string, unknown>) : {};
      const detail = body.error_description ?? body.error;
      throw new UnknownError(typeof detail === 'string' && detail ? detail : `${res.status} ${text.slice(0, 200)}`, res.status, json);
    }
    return json;
  }
  throw last ?? new UnknownError(`the request to ${url} failed`);
}
