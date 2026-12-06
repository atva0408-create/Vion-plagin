/**
 * The small shared tools of the SDK: the error the session raises, the address shape the datagrams travel in,
 * the deferred promises the waiters resolve through, and the timeout races around them. They live here so the
 * session and the media path can share them without importing each other.
 */

export interface RemoteAddr {
  address: string;
  port: number;
}

export class GwellError extends Error {}

export class SessionExpired extends GwellError {}

export class TimedOut extends Error {}

export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const guard = new Promise<never>((_, rej) => {
    timer = setTimeout(() => rej(new TimedOut()), ms);
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

export async function raceAny(promises: Promise<unknown>[], ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const guard = new Promise<void>((r) => {
    timer = setTimeout(r, ms);
  });
  try {
    await Promise.race([...promises, guard]);
  } finally {
    clearTimeout(timer);
  }
}

export interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  done: boolean;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  const d: Deferred<T> = {
    promise,
    done: false,
    resolve: (value: T) => {
      d.done = true;
      resolve(value);
    },
  };
  return d;
}
