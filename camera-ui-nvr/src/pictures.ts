import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** The pictures of an event (`getEventThumbnails`): the scene, the strip and the card by segment, the crops. */
export interface EventThumbnails {
  event?: Uint8Array;
  strips?: Record<string, Uint8Array>;
  cards?: Record<string, Uint8Array>;
  attributes?: Record<string, Uint8Array>;
  /** only the picture a card shows first was asked for */
  partial?: true;
}

/** Segments looked at for the first picture of an event: the interface sends them, the most telling first. */
const COVER_SEGMENTS = 50;
/** Pictures read side by side: an event of an hour has a hundred, and one after another each waited for the disk. */
const READS_AT_ONCE = 8;

/** A picture that is gone (its event was just deleted) is no error; a disk that fails is. */
export async function readPicture(path: string): Promise<Uint8Array | undefined> {
  try {
    return new Uint8Array(await readFile(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** The pictures at `paths` by name, in the same order; without the ones that are gone. */
export async function readPictures(paths: [name: string, path: string][]): Promise<[name: string, data: Uint8Array][]> {
  const out: ([string, Uint8Array] | undefined)[] = new Array(paths.length);
  let next = 0;
  const reader = async (): Promise<void> => {
    while (next < paths.length) {
      const at = next++;
      const data = await readPicture(paths[at][1]);
      if (data?.length) out[at] = [paths[at][0], data];
    }
  };
  await Promise.all(Array.from({ length: Math.min(READS_AT_ONCE, paths.length) }, reader));
  return out.filter((entry) => !!entry);
}

/** The picture of the first of `segments` that has one, its card before its strip; else the scene; else nothing. */
export async function firstPicture(dir: string, files: ReadonlySet<string>, segments: readonly unknown[]): Promise<EventThumbnails | undefined> {
  for (const segment of segments.slice(0, COVER_SEGMENTS)) {
    if (!Number.isSafeInteger(segment) || (segment as number) < 0) continue;
    for (const [kind, name] of [['cards', 'card'], ['strips', 'strip']] as const) {
      const file = `${name}-${segment}.jpg`;
      const data = files.has(file) ? await readPicture(join(dir, file)) : undefined;
      if (data?.length) return { partial: true, [kind]: { [segment as number]: data } };
    }
  }
  const event = files.has('event.jpg') ? await readPicture(join(dir, 'event.jpg')) : undefined;
  return event?.length ? { partial: true, event } : undefined;
}
