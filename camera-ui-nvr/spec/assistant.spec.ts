// Assistant tools of the NVR (src/assistant.ts) through the real plugin class with a fake host API:
// the contract offers them, events come back filtered by range, camera, label, plate and face, a day is
// summarized in the user's time zone, plates are listed, an event's picture is returned.
// Run: npx tsx spec/assistant.spec.ts
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import contract from '../contract.js';
import { dateIn, normalizePlate, plateKey, startOfDay } from '../src/assistant.js';
import { actionPlan, inspectionPlan } from '../src/inspection.js';
import VionNvr from '../src/index.js';

import type { AssistantToolContext } from '@camera.ui/sdk';
import type { RecordedEvent } from '../src/types.js';

const dir = mkdtempSync(join(tmpdir(), 'nvr-assistant-'));
const noop = () => undefined;
const logger = { log: noop, warn: (...a: unknown[]) => console.warn('[warn]', ...a), error: console.error, debug: noop, attention: noop, trace: noop };
const api = {
  storagePath: dir,
  on: noop,
  once: noop,
  emit: noop,
  notificationManager: { publish: async () => undefined },
  coreManager: {
    assistantAccess: async () => ({ allowed: false }),
    getFFmpegPath: () => new Promise<string>(noop),
    getPluginsByInterface: async () => [],
  },
};
const storage = { values: {} as Record<string, unknown>, getValue: async () => undefined, setValue: async () => undefined };
const nvr = new VionNvr(logger as never, api as never, storage as never);

// cameras the NVR manages (only what the tools read: id and name)
const cameras = (nvr as unknown as { cameras: Map<string, { device: { id: string; name: string } }> }).cameras;
cameras.set('cam-gate', { device: { id: 'cam-gate', name: 'Въезд' }, recorders: new Map(), subscriptions: [] } as never);
cameras.set('cam-hall', { device: { id: 'cam-hall', name: 'Входная дверь' }, recorders: new Map(), subscriptions: [] } as never);
// no events: only there so "въезд" is a part of two names and the exact name has to win
cameras.set('cam-yard', { device: { id: 'cam-yard', name: 'Въезд двор' }, recorders: new Map(), subscriptions: [] } as never);

// Moscow, no DST: 2026-09-29 00:00 local is 2026-09-28T21:00:00Z
const MSK = 'Europe/Moscow';
const at = (local: string) => Date.parse(`${local}+03:00`);
const ctx: AssistantToolContext = { userId: 'u1', role: 'admin', language: 'ru', timezone: MSK };

interface Spec {
  id: string;
  camera: string;
  start: number;
  labels?: string[];
  plate?: string;
  face?: string;
  title?: string;
}
function event(s: Spec): RecordedEvent {
  const detections = (s.labels ?? []).map((label) => ({ label, score: 0.9, maxCount: 1 }));
  const attributes = [
    ...(s.plate ? [{ type: 'license_plate', label: s.plate, confidence: 0.9 }] : []),
    ...(s.face ? [{ type: 'face', label: s.face, confidence: 0.9 }] : []),
  ];
  return {
    id: s.id,
    cameraId: s.camera,
    state: 'ended',
    startTime: s.start,
    endTime: s.start + 5000,
    lastUpdate: s.start + 5000,
    types: [...new Set(['motion', ...(s.labels ?? []), ...attributes.map((a) => a.type)])],
    triggers: [{ type: 'motion', firstSeen: s.start, lastSeen: s.start + 1000 }],
    segmentIndex: 0,
    segments: detections.length || attributes.length ? [{ firstSeen: s.start, lastSeen: s.start + 5000, detections, attributes }] : [],
    ...(s.title ? { ai: { title: s.title, description: '', tags: [], at: s.start } } : {}),
  } as unknown as RecordedEvent;
}

const specs: Spec[] = [
  // the day before: must stay out of the 29th
  { id: 'e-28-late', camera: 'cam-gate', start: at('2026-09-28T23:30:00'), labels: ['vehicle'], plate: 'К178УС77' },
  { id: 'e-29-early', camera: 'cam-gate', start: at('2026-09-29T00:10:00'), labels: ['vehicle'], plate: 'К 178 УС 77' },
  { id: 'e-29-person', camera: 'cam-hall', start: at('2026-09-29T08:00:00'), labels: ['person'], face: 'Анна' },
  { id: 'e-29-unknown', camera: 'cam-hall', start: at('2026-09-29T09:00:00'), labels: ['person'], face: 'unknown' },
  { id: 'e-29-titled', camera: 'cam-hall', start: at('2026-09-29T12:00:00'), labels: ['person'], title: 'Курьер оставил коробку у двери' },
  { id: 'e-29-cat', camera: 'cam-gate', start: at('2026-09-29T18:00:00'), labels: ['animal'] },
  { id: 'e-29-motion', camera: 'cam-gate', start: at('2026-09-29T23:59:00') },
  { id: 'e-30-van', camera: 'cam-gate', start: at('2026-09-30T00:00:30'), labels: ['vehicle'], plate: 'А001АА99' },
];
for (const s of specs) await nvr.ingestDetectionEvent(s.camera, 'end' as never, event(s) as never);

const call = (name: string, input: Record<string, unknown>) => nvr.callAssistantTool(name, input, ctx);
const content = <T = Record<string, unknown>>(r: { content?: unknown; error?: string }) => {
  assert.equal(r.error, undefined, `unexpected error: ${r.error}`);
  return r.content as T;
};
const ids = (list: { id: string }[]) => list.map((e) => e.id).sort();

// ------------------------------------------------------------------ declared to the host
assert.ok(contract.interfaces.includes('AssistantTools' as never), 'the contract must list AssistantTools or the host never asks for the tools');
const declared = nvr.assistantTools().map((t) => t.name);
// the server's skills and the daily recap call these names (server/src/assistant/skills.ts, recap.ts)
for (const name of ['query_events', 'summarize_day', 'search_events_by_text', 'list_plates', 'get_event_image']) assert.ok(declared.includes(name), `${name} missing`);
for (const t of nvr.assistantTools()) {
  assert.match(t.name, /^[a-z][a-z0-9_]{1,63}$/, 'the host drops names outside this pattern');
  assert.equal(t.inputSchema.type, 'object');
  assert.ok(t.description.trim().length > 20);
  // a tool that changes something asks in the chat and is an admin's; the rest only read and run unasked, and two are
  // an admin's reads: list_faces (the faces of every camera, as on the Faces page) and person_route (where someone went
  // on every camera, as the people search the page gives admins only)
  if (t.approval) assert.ok(t.adminOnly, `${t.name}: a change is an admin's`);
  else assert.equal(!!t.adminOnly, ['list_faces', 'person_route', 'similar_events', 'smart_recap', 'unusual_events', 'object_memory', 'daily_recap', 'incident_report', 'video_synopsis'].includes(t.name), `${t.name}: adminOnly`);
}
const reading = nvr
  .assistantTools()
  .filter((t) => !t.approval)
  .map((t) => t.name);
assert.deepEqual(reading.sort(), [
  'attribute_time',
  'daily_recap',
  'event_stats',
  'get_event_image',
  'incident_report',
  'inspect_recording',
  'line_counts',
  'list_faces',
  'list_plates',
  'marked_thing',
  'object_gone',
  'object_memory',
  'person_route',
  'place_history',
  'query_events',
  'recording_health',
  'search_events_by_text',
  'similar_events',
  'smart_recap',
  'storage_forecast',
  'summarize_day',
  'unusual_events',
  'video_synopsis',
]);

// ------------------------------------------------------------------ query_events
const day29 = { from: new Date(at('2026-09-29T00:00:00')).toISOString(), to: new Date(at('2026-09-29T23:59:59')).toISOString() };
type Brief = { id: string; camera: string; plates?: string[]; faces?: string[]; title?: string };
const all29 = content<{ events: Brief[]; count: number }>(await call('query_events', { ...day29, limit: 50 }));
assert.deepEqual(ids(all29.events), ['e-29-cat', 'e-29-early', 'e-29-motion', 'e-29-person', 'e-29-titled', 'e-29-unknown'], 'range: only the 29th');

const hall = content<{ events: Brief[] }>(await call('query_events', { ...day29, camera: 'входная дверь' }));
assert.deepEqual(ids(hall.events), ['e-29-person', 'e-29-titled', 'e-29-unknown'], 'camera by name, any case');
assert.ok(
  hall.events.every((e) => e.camera === 'Входная дверь'),
  'events carry the camera name, not its id',
);

const gate = content<{ events: Brief[] }>(await call('query_events', { ...day29, camera: 'ВЪЕЗД' }));
assert.deepEqual(ids(gate.events), ['e-29-cat', 'e-29-early', 'e-29-motion'], 'the exact name in any case wins over a longer name containing it');
assert.match((await call('query_events', { camera: 'дв' })).error ?? '', /Unknown camera/, 'a part of two names is not a guess');

const unknownCamera = await call('query_events', { camera: 'Гараж' });
assert.match(unknownCamera.error ?? '', /Гараж.*Въезд.*Входная дверь/, 'an unknown camera names the real ones so the model can retry');

assert.deepEqual(ids(content<{ events: Brief[] }>(await call('query_events', { ...day29, labels: ['animal'] })).events), ['e-29-cat']);
// plates compare without spaces and case: "К 178 УС 77" is the plate К178УС77
const byPlate = content<{ events: Brief[] }>(await call('query_events', { from: new Date(at('2026-09-28T00:00:00')).toISOString(), to: day29.to, plate: 'k178ус77' }));
assert.deepEqual(ids(byPlate.events), ['e-28-late', 'e-29-early']);
assert.deepEqual(ids(content<{ events: Brief[] }>(await call('query_events', { ...day29, face: 'анна' })).events), ['e-29-person']);
assert.equal(all29.events.find((e) => e.id === 'e-29-unknown')?.faces, undefined, '"unknown" is not a person');

const limited = content<{ events: Brief[]; more: boolean; count: number }>(await call('query_events', { ...day29, limit: 2 }));
assert.equal(limited.count, 2);
assert.equal(limited.more, true);
assert.deepEqual(
  limited.events.map((e) => e.id),
  ['e-29-motion', 'e-29-cat'],
  'newest first',
);
assert.match((await call('query_events', { from: 'вчера' })).error ?? '', /from/, 'a bad date is an error the model can fix');
const refs = (await call('query_events', { ...day29, limit: 50 })).references ?? [];
assert.ok(refs.length > 0 && refs.length <= 6, 'a handful of buttons');
assert.ok(
  refs.every((r) => r.kind === 'event' && r.cameraId && typeof r.timestamp === 'number'),
  'an event button needs its camera and time',
);

// ------------------------------------------------------------------ summarize_day
type Day = { date: string; total: number; byCamera: Record<string, number>; byLabel: Record<string, number>; plates: string[]; faces: string[]; events: Brief[] };
const summary = content<Day>(await call('summarize_day', { date: '2026-09-29' }));
assert.equal(summary.date, '2026-09-29');
assert.equal(summary.total, 6, 'local day in the user time zone: 00:10 in, 23:30 of the 28th and 00:00:30 of the 30th out');
assert.deepEqual(summary.byCamera, { Въезд: 3, 'Входная дверь': 3 });
assert.equal(summary.byLabel.person, 3);
assert.deepEqual(summary.faces, ['Анна']);
assert.deepEqual(summary.plates, ['К 178 УС 77']);
assert.ok(
  summary.events.some((e) => e.title === 'Курьер оставил коробку у двери'),
  'the AI title is the headline of its event',
);
const times = summary.events.map((e) => (e as unknown as { start: string }).start);
assert.deepEqual([...times].sort(), times, 'highlights in time order');

const two = content<{ from: string; to: string; days: Day[] }>(await call('summarize_day', { date: '2026-09-30', days: 2 }));
assert.deepEqual([two.from, two.to], ['2026-09-29', '2026-09-30']);
assert.deepEqual(
  two.days.map((d) => [d.date, d.total]),
  [
    ['2026-09-29', 6],
    ['2026-09-30', 1],
  ],
);
assert.match((await call('summarize_day', { date: '29.09.2026' })).error ?? '', /YYYY-MM-DD/);

// ------------------------------------------------------------------ list_plates
type Plate = { plate: string; events: number; cameras: string[] };
const plates = content<{ plates: Plate[] }>(
  await call('list_plates', { from: new Date(at('2026-09-28T00:00:00')).toISOString(), to: new Date(at('2026-09-30T23:00:00')).toISOString() }),
);
assert.deepEqual(
  plates.plates.map((p) => [p.plate, p.events]),
  [
    ['А001АА99', 1],
    ['К178УС77', 2],
  ],
  'spellings of one plate are one plate, newest seen first',
);
assert.deepEqual(plates.plates[1].cameras, ['Въезд']);

// ------------------------------------------------------------------ get_event_image
const picture = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);
// where the NVR keeps an event picture
const thumbDir = (nvr as unknown as { thumbDir(cameraId: string, eventId: string): string }).thumbDir('cam-hall', 'e-29-titled');
mkdirSync(thumbDir, { recursive: true });
writeFileSync(join(thumbDir, 'event.jpg'), picture);
const image = await call('get_event_image', { eventId: 'e-29-titled' });
assert.equal(image.error, undefined);
assert.equal(image.images?.[0]?.mimeType, 'image/jpeg');
// by it the core decides whether the model of the chat may see the picture
assert.equal((image.images![0] as { cameraId?: string }).cameraId, 'cam-hall');
assert.deepEqual(Buffer.from(image.images![0].data, 'base64'), picture);
assert.equal(image.references?.[0]?.id, 'e-29-titled');
const noPicture = await call('get_event_image', { eventId: 'e-29-cat' });
assert.equal(noPicture.images, undefined);
assert.match(JSON.stringify(noPicture.content), /no saved picture/);
assert.match((await call('get_event_image', { eventId: 'nope' })).error ?? '', /nope/);

// ------------------------------------------------------------------ search_events_by_text
// no text encoder in this test: an empty search says why instead of pretending
const search = content<{ count: number; hint?: string }>(await call('search_events_by_text', { text: 'курьер с коробкой' }));
assert.equal(typeof search.count, 'number');
assert.match((await call('search_events_by_text', {})).error ?? '', /text/);
assert.match((await call('search_events_by_text', { text: 'пакет', camera: 'нет' })).error ?? '', /Unknown camera/);
assert.match((await call('search_events_by_text', { text: 'пакет', from: 'invalid' })).error ?? '', /from/);
assert.match((await call('search_events_by_text', { text: 'пакет', from: day29.to, to: day29.from })).error ?? '', /after/);

// Inspecting an event of another camera must not return any frames, references or the event details.
{
  const review = (input: Record<string, unknown>) => call('inspect_recording', { camera: 'Входная дверь', ...input });
  const other = await review({ eventId: 'e-29-cat', contextSeconds: 8 });
  for (const invalid of [-1, 0.5, '8', 31, null]) assert.match((await review({ eventId: 'e-29-titled', contextSeconds: invalid })).error ?? '', /contextSeconds/);
  assert.match((await review({ contextSeconds: 8 })).error ?? '', /contextSeconds/);
  assert.match(other.error ?? '', /No such event/);
  assert.equal(other.images, undefined);
  assert.equal(other.content, undefined);
  assert.equal(other.references, undefined);
  assert.match((await review({ camera: 'Входная' })).error ?? '', /Unknown camera/);
  assert.match((await review({ mode: 'guess' })).error ?? '', /overview/);
  assert.match((await review({ from: '2026-09-10', to: day29.to })).error ?? '', /week/);
  assert.match((await review({ to: 'yesterday' })).error ?? '', /date-time/);
  assert.match((await review({ eventId: 'e-29-titled', from: day29.to })).error ?? '', /after|interval/);
  const empty = content<{ recordedSeconds: number; pictures: unknown[]; note: string }>(await review(day29));
  assert.equal(empty.recordedSeconds, 0);
  assert.deepEqual(empty.pictures, []);
  assert.match(empty.note, /No recorded video/);
}

// The action can happen minutes after an empty preview. No label, object name or AI title is required.
{
  const lengths = [96, 31, 371, 33, 46, 44, 59, 32];
  const events = lengths.map((sec, i) => ({ id: 'visit' + i, startTime: i * 600_000, endTime: i * 600_000 + sec * 1000 }) as RecordedEvent);
  const runs = events.map((e) => ({ startTime: e.startTime, endTime: e.endTime! }));
  const plan = inspectionPlan(runs, 0, 5_000_000, [...events].reverse());
  assert.equal(plan.times.length, 12);
  assert.equal(new Set(plan.samples.values()).size, 8);
  assert.deepEqual(
    plan.times,
    [...plan.times].sort((a, b) => a - b),
  );
  assert.ok(plan.times.every((t) => runs.some((r) => r.startTime <= t && t < r.endTime)));
  const visit = plan.times.filter((t) => plan.samples.get(t) === 'visit2').map((t) => t - events[2]!.startTime);
  assert.ok(
    visit.some((t) => t >= 5000 && t <= 13_000),
    'entry after the empty preview',
  );
  assert.ok(
    visit.some((t) => t > 130_000),
    'later state of the same visit',
  );
  const detail = inspectionPlan(runs, runs[2]!.startTime, runs[2]!.endTime, []);
  assert.ok(detail.times.some((t) => t - runs[2]!.startTime >= 120_000 && t - runs[2]!.startTime <= 130_000));
  const gaps = inspectionPlan(
    [
      { startTime: 0, endTime: 5000 },
      { startTime: 99000, endTime: 105000 },
    ],
    1000,
    103000,
    [],
  );
  const incident = { id: 'target', startTime: 5000, endTime: 99000 } as RecordedEvent;
  const activity = {
    ...incident,
    segments: [
      { firstSeen: 7100, lastSeen: 12500, thumbnailAt: 8400, attributes: [], detections: [] },
      { firstSeen: 24100, lastSeen: 28600, thumbnailAt: 26000, attributes: [], detections: [] },
    ],
  };
  const full = [{ startTime: 0, endTime: 110000 }];
  for (const plan of [actionPlan(full, 2000, 102000, activity), inspectionPlan(full, 2000, 102000, [activity])]) {
    assert.ok(plan.times.includes(8400) && plan.times.includes(26000), 'short visits must survive a long alarm tail');
    assert.ok(plan.times.length <= 12 && plan.times.some(t => t > 90000), 'reserve context and respect the frame limit');
    assert.deepEqual(plan.times, [...new Set(plan.times)].sort((a, b) => a - b));
  }
  const sparse = actionPlan([{ startTime: 9260, endTime: 16000 }, { startTime: 40000, endTime: 98000 }], 9500, 97000, activity);
  assert.ok(sparse.times.some(t => t >= 9500 && t <= 12500), 'use the recorded intersection when the thumbnail is unavailable');
  assert.ok(sparse.times.every(t => (t >= 9500 && t < 16000) || (t >= 40000 && t < 97000)));
  const tiny = actionPlan([{ startTime: 8300, endTime: 8500 }], 5000, 99000, activity);
  assert.deepEqual(tiny.times, [8400]);

  const adjacent = actionPlan([{startTime: 0, endTime: 5000}, {startTime: 99000, endTime: 105000}],1000,103000,incident);
  assert.equal(adjacent.missingDuringMs, 94000);
  assert.ok(adjacent.times.length > 0 && adjacent.times.every(t => !adjacent.samples.get(t) && adjacent.phases.get(t)!=='during'));
  const all = actionPlan([{startTime:0, endTime:105000}],2000,102000,incident);
  assert.equal(all.times.length,12);
  assert.equal(all.missingDuringMs,0);
  assert.deepEqual([...new Set(all.times.map(t => all.phases.get(t)))],['before','during','after']);
  assert.ok(all.times.every(t => t>=2000 && t<102000 && (all.samples.get(t)==='target')===(t>=5000 && t<99000)));
  assert.equal(gaps.recordedMs, 8000);
  assert.equal(gaps.intervals, 2);
  assert.ok(gaps.times.every((t) => t >= 1000 && t < 103000 && (t < 5000 || t >= 99000)));
}

// ------------------------------------------------------------------ the acting tools through the real recorder
// an unknown face of e-29-unknown, as the recorder keeps it after detection
const faceStore = (nvr as unknown as { faces: { addUnknown(face: Record<string, unknown>): boolean } }).faces;
faceStore.addUnknown({ cameraId: 'cam-hall', eventId: 'e-29-unknown', seg: 0, attr: 0, ts: at('2026-09-29T09:00:00'), model: 'test', embedding: [1, 0, 0] });
const groups = content<{ unknownAlone?: { latest: { eventId: string }[] } }>(await call('list_faces', {}));
assert.equal(groups.unknownAlone?.latest[0]?.eventId, 'e-29-unknown', 'list_faces names the event of an unknown face');
assert.equal(content<{ done: boolean }>(await call('name_face', { eventId: 'e-29-unknown', name: 'Маша' })).done, true);
assert.deepEqual(ids(content<{ events: Brief[] }>(await call('query_events', { ...day29, face: 'маша' })).events), ['e-29-unknown'], 'the event now names Маша');
assert.equal(content<{ unknownAlone?: unknown }>(await call('list_faces', {})).unknownAlone, undefined, 'and the face is no longer unknown');
const nothingRecorded = content<{ preview: { segments: number } }>(
  await call('delete_recordings', { camera: 'Въезд', from: day29.from, to: new Date(at('2026-09-29T12:00:00')).toISOString(), __preview: true }),
);
assert.equal(nothingRecorded.preview.segments, 0, 'nothing recorded, nothing to delete');
assert.match((await call('manual_recording', { camera: 'Въезд', action: 'start' })).error ?? '', /Въезд: Recording is off/, 'the recorder says why');

// ------------------------------------------------------------------ helpers
assert.equal(startOfDay('2026-09-29', MSK), Date.parse('2026-09-28T21:00:00Z'));
assert.equal(startOfDay('2026-03-29', 'Europe/Berlin'), Date.parse('2026-03-28T23:00:00Z'), 'the DST day starts at its local midnight');
assert.equal(startOfDay('2026-03-30', 'Europe/Berlin'), Date.parse('2026-03-29T22:00:00Z'), 'after the switch the offset is +2');
// a midnight the clock skips (Chile, Cuba: 00:00 is 01:00): the day starts at 01:00 of it, not at 23:00 of the day
// before, whose last hour went to it in every count by day
assert.equal(startOfDay('2026-09-06', 'America/Santiago'), Date.parse('2026-09-06T04:00:00Z'));
assert.equal(startOfDay('2026-03-08', 'America/Havana'), Date.parse('2026-03-08T05:00:00Z'));
assert.equal(startOfDay('2026-09-07', 'America/Santiago'), Date.parse('2026-09-07T03:00:00Z'), 'the day after, at -3');
// a midnight after the clock went back an hour (24:00 is 23:00 again): the one there is
assert.equal(startOfDay('2026-04-05', 'America/Santiago'), Date.parse('2026-04-05T04:00:00Z'));
assert.equal(dateIn(Date.parse('2026-09-28T21:30:00Z'), MSK), '2026-09-29');
assert.equal(startOfDay('2026-09-29', 'Not/AZone'), Date.parse('2026-09-29T00:00:00Z'), 'an unknown zone falls back to UTC');
assert.equal(normalizePlate(' a-123 bc '), 'A123BC');
assert.equal(plateKey('А 001 АА 99'), plateKey('a001aa99'));
assert.notEqual(plateKey('А 001 АА 99'), plateKey('a001aa199'));
assert.notEqual(plateKey('О'), plateKey('0'));
assert.match((await call('no_such_tool', {})).error ?? '', /Unknown tool/);

// a class of a module installed today, no event of it yet: the server names the modules' classes in the call
// (moduleLabels); it was refused as «Unknown label», read by the model as «there is no such module». A misspelling
// is still refused
{
  const withModules = { ...ctx, moduleLabels: ['bicycle'] } as AssistantToolContext;
  const bikes = await nvr.callAssistantTool('query_events', { labels: ['bicycle'] }, withModules);
  assert.equal(bikes.error, undefined, `a module's class without an event yet: ${bikes.error}`);
  assert.match((await nvr.callAssistantTool('query_events', { labels: ['bicycle'] }, ctx)).error ?? '', /Unknown label "bicycle"/, 'without the server naming it, as before');
  assert.match((await nvr.callAssistantTool('query_events', { labels: ['people'] }, withModules)).error ?? '', /Unknown label "people"/);
  const stats = await nvr.callAssistantTool('event_stats', { labels: ['bicycle'], period: 'week' }, withModules);
  assert.doesNotMatch(stats.error ?? '', /Unknown label/, `event_stats: ${stats.error}`);
}

// Long alarms need both ends of the activity, even when there are more detections than images.
{
  const visits = Array.from({ length: 40 }, (_, i) => ({
    firstSeen: 10_000 + i * 5000,
    lastSeen: 10_500 + i * 5000,
    thumbnailAt: 10_200 + i * 5000,
    attributes: [],
    detections: [],
  }));
  const event = { id: 'busy', startTime: 5000, endTime: 290000, segments: visits } as RecordedEvent;
  const runs = [{ startTime: 0, endTime: 300000 }];
  for (const plan of [actionPlan(runs, 0, 300000, event), inspectionPlan(runs, 0, 300000, [event])]) {
    assert.ok(plan.times.includes(visits.at(-1)!.thumbnailAt), 'last activity after a long alarm');
    assert.ok(plan.times.includes(visits[0].thumbnailAt), 'first activity');
    assert.ok(plan.times.length <= 12 && plan.times.every((t, i, all) => i === 0 || t > all[i - 1]));
  }
  const sparse = actionPlan(
    [
      { startTime: 203000, endTime: 210000 },
      { startTime: 0, endTime: 11000 },
    ],
    0,
    300000,
    event,
  );
  assert.ok(sparse.times.includes(10200) && sparse.times.includes(205200));
  assert.equal(sparse.recordedMs, 18000);
  const dense = actionPlan(runs, 0, 300000, { ...event, segments: visits.slice(0, 5) });
  assert.ok(visits.slice(0, 5).every((v) => dense.times.includes(v.thumbnailAt)), 'use spare slots for additional detections');
  assert.ok(dense.near.length === 3 && dense.times.some((t) => t > 260000));
  const clipped = actionPlan(runs, 204000, 206000, event, true);
  assert.deepEqual(clipped.times, [205200]);
  const momentary = { ...event, segments: [visits[18]] };
  const sampled = actionPlan(runs, 0, 300000, momentary);
  const anchor = visits[18].thumbnailAt;
  assert.ok(sampled.times.some((t) => t < anchor && t >= anchor - 1500));
  assert.ok(sampled.times.some((t) => t > anchor && t <= anchor + 1500));
  assert.ok(
    sampled.times.some((t) => t > 260000),
    'retain the quiet end too',
  );
  assert.equal(sampled.focus, anchor);
  assert.equal(sampled.near.length, 3);
  assert.ok(sampled.near.every((t) => Math.abs(t - anchor) <= 1500 && sampled.times.includes(t)));
  const paused = actionPlan(
    [
      { startTime: 0, endTime: anchor - 1 },
      { startTime: anchor, endTime: anchor + 20 },
    ],
    0,
    300000,
    { ...event, segments: [{ ...visits[18], firstSeen: anchor, lastSeen: anchor }] },
  );
  assert.equal(paused.focus, anchor);
  assert.ok(
    paused.near.every((t) => t >= anchor),
    'do not bridge even a one ms gap',
  );
}

// A complete plate includes its region. Intentional partial lookups are still supported.
const regionDay = { from: '2026-10-01', to: '2026-10-02' };
for (const region of ['77', '777']) {
  const s = { id: 'region-' + region, camera: 'cam-gate', start: at('2026-10-01T10:00:00') + Number(region), labels: ['vehicle'], plate: 'А123ВС' + region };
  await nvr.ingestDetectionEvent(s.camera, 'end' as never, event(s) as never);
}
const regionMatches = async (plate: string, plateMatch?: string) =>
  ids(content<{ events: Brief[] }>(await call('query_events', { ...regionDay, plate, plateMatch })).events);
assert.deepEqual(await regionMatches('A １２３ BC-77'), ['region-77']);
assert.deepEqual(await regionMatches('А123ВС777'), ['region-777']);
assert.deepEqual(await regionMatches('123вс'), ['region-77', 'region-777']);
assert.deepEqual(await regionMatches('А123ВС77', 'contains'), ['region-77', 'region-777']);
assert.deepEqual(await regionMatches('123', 'exact'), []);
for (const plate of [0, [], '  ', '---', null]) assert.match((await call('query_events', { ...regionDay, plate })).error ?? '', /plate/i);
assert.match((await call('query_events', { ...regionDay, plate: '77', plateMatch: 'foo' })).error ?? '', /plate/i);

const disputed = { id: 'disputed', camera: 'cam-gate', start: at('2026-10-01T11:00:00'), labels: ['vehicle'] };
const initial = event({ ...disputed, plate: 'A007BC77' });
const correction = event(disputed);
const ingest = async (e: RecordedEvent) => nvr.ingestDetectionEvent(disputed.camera, 'segment-update' as never, e as never);
await ingest(initial);
assert.deepEqual(await regionMatches('A007BC77'), ['disputed']);
await ingest(correction);
assert.deepEqual(await regionMatches('A007BC77'), []);
const recordedTypes = async () => (await nvr.getEvents({ limit: 50 } as never)).events.find((r) => r.id === disputed.id)?.types ?? [];
assert.ok(!(await recordedTypes()).includes('license_plate'), 'the archive filter must retract a disputed plate too');
await ingest(initial);
await ingest({ ...correction, segmentIndex: 1 });
assert.ok((await recordedTypes()).includes('license_plate'), 'do not withdraw a confirmed plate from an earlier segment');

console.log('assistant.spec: tools declared, query_events, summarize_day, list_plates, get_event_image OK');
process.exit(0);
