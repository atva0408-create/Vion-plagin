// i18n-skip-file: the descriptions below are read by NIKA's code, not shown in the interface.
/**
 * The visits of VION's intercom for the house (DOOR.md 5a): the list, one visit with what was said at the door, and the
 * address of a visit's file (its video with the sound heard at the door) to fetch. NIKA's own code calls them; her model
 * does not see them. Read only: nothing here changes a visit.
 */
import { texts } from './texts.js';

import type { CommandSpec } from './commands.js';
import type { CallResult } from './link.js';
import type { Lang } from './texts.js';

/** What the intercom's plugin gives the house (camera-ui-intercom houseVisits / houseVisit / houseClip). */
export interface VisitsPort {
  houseVisits(query: { since?: number; until?: number; limit?: number }): Promise<unknown[]>;
  houseVisit(visitId: string): Promise<unknown>;
  houseClip(visitId: string, variant: 'full' | 'small'): Promise<{ path: string; expiresAt: number; bytes: number; sha256: string; seconds?: number; variant: string }>;
}

const VISIT = { type: 'string', description: 'The id of the visit (`visit` of a door event or of door_visits).' };
const TIME = { type: 'string', description: 'ISO 8601 with an offset, e.g. 2026-12-05T15:00:00+03:00.' };

export const VISIT_COMMANDS: CommandSpec[] = [
  {
    name: 'door_visits',
    description:
      'Visits at the door panels, newest first: when, which panel, the title and summary, who if known, how it ended, and what the ' +
      "visit's file holds (recording: null while it is being made). For «who came, when».",
    parameters: {
      type: 'object',
      properties: { since: TIME, until: TIME, limit: { type: 'integer', minimum: 1, maximum: 50, description: 'At most this many, default 20.' } },
      additionalProperties: false,
    },
    grant: false,
  },
  {
    name: 'door_visit',
    description: 'One visit with what was said at the door, line by line (visitor, agent, owner).',
    parameters: { type: 'object', properties: { visit: VISIT }, required: ['visit'], additionalProperties: false },
    grant: false,
  },
  {
    name: 'door_clip',
    description:
      "The address of a visit's file on VION (MP4, video with the sound heard at the door) for 15 minutes, with its size and " +
      'SHA-256. «small»: at most 1280×720, ~20 MB for 3 minutes (Telegram, a TV).',
    parameters: {
      type: 'object',
      properties: { visit: VISIT, variant: { type: 'string', enum: ['full', 'small'], description: 'Default full.' } },
      required: ['visit'],
      additionalProperties: false,
    },
    grant: false,
  },
];

const NAMES = new Set(VISIT_COMMANDS.map((command) => command.name));

export function isVisitCommand(name: string): boolean {
  return NAMES.has(name);
}

/** A time as ISO 8601 (or epoch ms); undefined when absent, null when not a time. */
function timeOf(value: unknown): number | undefined | null {
  if (value === undefined || value === null || value === '') return undefined;
  const ms = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

export function visitArgs(name: string, args: Record<string, unknown>, lang: Lang): { args: Record<string, unknown> } | { error: string } {
  const t = texts(lang);
  if (name === 'door_visits') {
    const since = timeOf(args.since);
    const until = timeOf(args.until);
    if (since === null || until === null) return { error: t.timeFormat };
    const out: Record<string, unknown> = {};
    if (since !== undefined) out.since = since;
    if (until !== undefined) out.until = until;
    if (args.limit !== undefined) {
      const limit = Math.round(Number(args.limit));
      if (!(limit >= 1 && limit <= 50)) return { error: t.limitRange };
      out.limit = limit;
    }
    return { args: out };
  }
  const visit = typeof args.visit === 'string' ? args.visit.trim() : '';
  if (!visit) return { error: t.visitRequired };
  if (name === 'door_visit') return { args: { visit } };
  const variant = args.variant === undefined ? 'full' : args.variant;
  if (variant !== 'full' && variant !== 'small') return { error: t.variantChoice };
  return { args: { visit, variant } };
}

/**
 * Runs a visit command. The intercom says why it has nothing as «<code>: <why>»: `unavailable` is a file still being
 * made (the house asks again later), `not_found` a visit or a file there is none of.
 */
export async function runVisits(port: VisitsPort | undefined, name: string, args: Record<string, unknown>, lang: Lang): Promise<CallResult> {
  const t = texts(lang);
  if (!port) return { ok: false, code: 'unavailable', error: t.intercomMissing };
  if (typeof port.houseVisits !== 'function') return { ok: false, code: 'unavailable', error: t.intercomOld };
  try {
    if (name === 'door_visits') return { ok: true, data: await port.houseVisits(args) };
    if (name === 'door_visit') return { ok: true, data: await port.houseVisit(String(args.visit)) };
    const clip = await port.houseClip(String(args.visit), args.variant === 'small' ? 'small' : 'full');
    return { ok: true, data: { ...clip, expiresAt: new Date(clip.expiresAt).toISOString() } };
  } catch (error) {
    const message = (error as Error).message;
    const said = /^(unavailable|not_found): (.*)$/s.exec(message);
    if (!said) return { ok: false, code: 'error', error: message };
    return { ok: false, code: said[1] === 'unavailable' ? 'not_ready' : 'not_found', error: said[2] };
  }
}
