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
    name: 'recap_feedback',
    description:
      'Only for explicit administrator feedback on a specific recorded event. Rank as routine or important in future recaps or clear the rating. ' +
      'Shared by recorder administrators. No changes to rules, recording or notifications. Always use an actual event id from this chat.',
    inputSchema: { type: 'object', properties: {
      eventId: { type: 'string' }, rating: { type: 'string', enum: ['routine', 'important', 'clear'] },
    }, required: ['eventId', 'rating'] },
    adminOnly: true,
    approval: true,
  },
  {
    name: 'video_synopsis',
    description:
      'On explicit request for Video Synopsis or simultaneous motion from different times, combine distinct areas of one fixed camera. ' +
      'Up to six pairs of three seconds. These are unrelated moments. Never infer interaction. Use smart_recap for ordinary video.',
    inputSchema: {
      type: 'object',
      properties: { camera, from: time, to: time, days: windowProperties.days, unusualOnly: { type: 'boolean' } },
      required: ['camera'],
    },
    adminOnly: true,
    timeoutMs: 240_000,
  },
  {
    name: 'incident_report',
    description:
      'Reconstruct a short incident from actual frames before, during and after a known moment on up to three named cameras. ' +
      'For who brought, took, passed, opened or moved an item use this after inspect_recording locates the action. Explain visible actions and gaps.',
    adminOnly: true,
    timeoutMs: 155_000,
    inputSchema: {
      type: 'object',
      properties: {
        camera, also: windowProperties.also, time,
        radius: { type: 'integer', minimum: 3, maximum: 90, description: 'Seconds on each side of the action. Default 10.' },
      },
      required: ['camera', 'time'],
    },
  },
  {
    name: 'set_daily_recap',
    adminOnly: true,
    approval: true,
    description:
      'Only for an explicit request to schedule or stop a daily MP4 on this recorder. One shared schedule for admins. ' +
      'Replaces the previous report. Builds yesterday locally at HH:mm, no push, no speech. For a one-time request use smart_recap.',
    inputSchema: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean' },
        cameras: { type: 'array', items: camera, minItems: 1, maxItems: 3, description: 'Required when enabling.' },
        at: { type: 'string', description: 'Required when enabling. HH:mm local time, 24-hour clock.' },
        seconds: { type: 'integer', minimum: 15, maximum: 120 },
        unusualOnly: { type: 'boolean' },
      },
      required: ['enabled'],
    },
  },
  {
    name: 'daily_recap',
    adminOnly: true,
    description:
      'Check the automatic video report schedule and fetch the latest daily MP4 for this recorder. State the actual report date, ' +
      'missing cameras and any gaps. Do not invent a link or claim a report exists when none is available.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'unusual_events',
    adminOnly: true,
    timeoutMs: 60_000,
    description:
      'What was unusual on a camera? Compare movement start and end, track duration, types, hours and event length with prior days. ' +
      'Use profile totals for counts, never count only selected samples. No shell command required. Explain gaps. Do not infer identity or wrongdoing.',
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
    name: 'watch_object',
    adminOnly: true,
    approval: true,
    description:
      'Only when explicitly asked to start or stop local automatic matching of one previously marked item. Uses new archived frames of the same ' +
      'camera. Two separate similar views give an unconfirmed candidate only. No alerts. Stop removes candidates, keeps confirmed sightings.',
    inputSchema: { type: 'object', properties: { object, enabled: { type: 'boolean' } }, required: ['object', 'enabled'] },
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

export async function insightResult(
  host: AssistantHost, query: ReviewWindow, seconds: number | undefined, ctx: AssistantToolContext, synopsis = false,
): Promise<AssistantToolResult> {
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
    const made = await host.recap(matches, synopsis ? 96 : seconds, query.timezone, synopsis ? ctx.language || 'en' : undefined);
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
        'Use per-camera totals for counts. unusualRoutes and prolongedTracks can overlap. routeOutliers is their union. ' +
        'If learnedTracks is empty say there is insufficient trajectory history. Selected events are examples only. ' +
        'Completed events within the window. Prior 14 days per camera. At least 3 active days and 24 observations. Alerts are ' +
        'separate. Missing recordings and event-only capture can leave gaps. Never infer absence or danger.',
      matchingEvents: matches.length,
      montage: synopsis ? 'A/B regions from different times. Pairs follow selected order. Never infer simultaneous presence. No file if no usable pair.' : undefined,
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
