// i18n-skip-file: Tool schemas and result fields are read by the model.
import type { AssistantToolContext, AssistantToolReference, AssistantToolResult, AssistantToolSpec } from '@camera.ui/sdk';
import type { AssistantHost } from './assistant.js';
import { shortlist } from './insights.js';
import type { ReviewWindow } from './insights.js';
import type { Recap } from './recap.js';

const camera = { type: 'string', description: 'Exact camera name or id' } as const;
const object = { type: 'string', description: 'Short object name used by the person. Reuse exactly the same name for later sightings.' } as const;
const time = { type: 'string', format: 'date-time', description: 'Recorded time in user time zone' } as const;
const share = { type: 'number', minimum: 0, maximum: 1 } as const;
const windowProperties = {
  camera,
  also: { type: 'array', items: camera, maxItems: 2, description: 'Other requested cameras only' },
  from: time,
  to: time,
  days: { type: 'integer', minimum: 1, maximum: 7, description: 'Previous days ending at to (default now), default 1. Omit from when using days.' },
} as const;

export const INSIGHT_TOOLS: AssistantToolSpec[] = [
  {
    name: 'unusual_events',
    adminOnly: true,
    timeoutMs: 60_000,
    description:
      'What was unusual on a camera? Find rare detection types, unusual local hours, long events and camera alerts relative ' +
      'to prior days. Explain reasons and gaps. No video export. Do not infer wrongdoing.',
    inputSchema: { type: 'object', properties: windowProperties, required: ['camera'] },
  },
  {
    name: 'smart_recap',
    adminOnly: true,
    timeoutMs: 240_000,
    description:
      'Only on explicit request for a short video or montage, including «покажи за две минуты всё необычное». Make a silent ' +
      'chronological MP4 with timestamps and a download button. Set unusualOnly true for unusual activity. Up to 7 days. ' +
      'Explain selection and gaps. Do not invent links.',
    inputSchema: {
      type: 'object',
      properties: {
        ...windowProperties,
        seconds: { type: 'integer', minimum: 15, maximum: 120, description: 'Maximum movie length in seconds, default 120' },
        unusualOnly: { type: 'boolean', description: 'Only anomalies and camera alerts. Default false.' },
      },
      required: ['camera'],
    },
  },
  {
    name: 'remember_object',
    adminOnly: true,
    approval: true,
    timeoutMs: 30_000,
    description:
      'Only when explicitly asked to remember an object in a recorded frame. Use a user marked area or a verified short ' +
      'location note. Never invent the time, coordinates or an observation. Ask for the missing frame if necessary.',
    inputSchema: {
      type: 'object',
      properties: {
        object,
        camera,
        time,
        note: { type: 'string', description: 'Location only, up to 200 characters' },
        area: { type: 'object', properties: { x: share, y: share, width: share, height: share }, required: ['x', 'y', 'width', 'height'] },
      },
      required: ['object', 'camera', 'time'],
    },
  },
  {
    name: 'object_memory',
    adminOnly: true,
    timeoutMs: 45_000,
    description:
      'Where was a remembered object last seen? Read my own confirmed locations and the archived frame. Only for a request ' +
      'about its current state, set checkLatest to compare the last recorded view of that place. Do not claim identity or ' +
      'presence from similarity.',
    inputSchema: { type: 'object', properties: { object, camera, checkLatest: { type: 'boolean' } }, required: ['object'] },
  },
  {
    name: 'forget_object',
    adminOnly: true,
    approval: true,
    description: 'Only when explicitly asked, remove my saved observations of one named object on all cameras. Does not delete videos or chat.',
    inputSchema: { type: 'object', properties: { object }, required: ['object'] },
  },
];

export async function insightResult(host: AssistantHost, query: ReviewWindow, seconds: number | undefined, ctx: AssistantToolContext): Promise<AssistantToolResult> {
  if (!host.review || (seconds && !host.recap)) return { error: 'Archive analysis unavailable.' };
  const { profiles, matches } = await host.review(query);
  const coverage = [];
  for (const camera of query.cameras) {
    let cursor = query.from;
    let missing = 0;
    let largest = 0;
    const spans = host.archiveTimes?.(camera.id, query.from, query.to) ?? (await host.recorded(camera.id, query.from, query.to));
    for (const span of spans) {
      const gap = Math.max(0, Math.min(span.startTime, query.to) - cursor);
      missing += gap;
      largest = Math.max(largest, gap);
      cursor = Math.max(cursor, span.endTime);
    }
    const tail = Math.max(0, query.to - cursor);
    coverage.push({ camera: camera.name, unrecordedSeconds: Math.round((missing + tail) / 1000), longestGapSeconds: Math.round(Math.max(largest, tail) / 1000) });
  }
  let reel: Recap | undefined;
  if (seconds && matches.length && host.recap) {
    const made = await host.recap(matches, seconds, query.timezone);
    if (made === 'busy') return { error: 'The recorder is busy. No video made. Retry later.' };
    reel = made;
  }
  const clips = reel
    ? reel.clips
    : shortlist(matches, 12)
        .sort((a, b) => a.start - b.start)
        .map((event) => ({ event, at: event.start }));
  const references: AssistantToolReference[] = [];
  if (reel?.download) {
    const { token, url, filename } = reel.download;
    references.push({ kind: 'download', id: token, url, label: filename });
  }
  const formatter = new Intl.DateTimeFormat(ctx.language || 'en', { timeZone: query.timezone, dateStyle: 'short', timeStyle: 'short' });
  const selected = clips.map(({ event, at }) => {
    if (references.length < 5)
      references.push({ kind: 'event', id: event.id, cameraId: event.cameraId, timestamp: event.start, label: event.camera + ' · ' + formatter.format(at) });
    return {
      eventId: event.id,
      camera: event.camera,
      at: new Date(at).toISOString(),
      eventSeconds: Math.round((event.end - event.start) / 1000),
      type: event.type,
      unusual: event.unusual,
      reasons: event.reasons,
    };
  });
  return {
    content: {
      from: new Date(query.from).toISOString(),
      to: new Date(query.to).toISOString(),
      timezone: query.timezone,
      profiles,
      coverage,
      method:
        'Completed events within the window. Prior 14 days per camera. At least 3 active days and 24 observations. Alerts are ' +
        'separate. Missing recordings and event-only capture can leave gaps. Never infer absence or danger.',
      matchingEvents: matches.length,
      selected,
      video: seconds
        ? {
            created: !!reel?.download,
            skippedAttempts: reel?.skipped ?? 0,
            timedOut: reel?.timedOut ?? false,
            maximumSeconds: seconds,
            downloadHours: reel?.download ? 3 : undefined,
          }
        : undefined,
    },
    references,
  };
}
