import assert from 'node:assert/strict';
import { callAssistantTool } from '../src/assistant.js';
import type { AssistantHost } from '../src/assistant.js';
import type { AssistantToolContext } from '@camera.ui/sdk';

const ctx: AssistantToolContext = { userId: 'owner', role: 'master', timezone: 'Europe/Moscow', language: 'ru' };
const time = Date.now() - 200000;
const cameras = ['door', 'lift', 'hall'];
const host = {
  cameras: () => cameras.map((id) => ({ id, name: id })),
  archiveTimes: (id: string, from: number, to: number) =>
    id === 'lift'
      ? []
      : [
          { startTime: from, endTime: time - 2000 },
          { startTime: time + 1000, endTime: to },
        ],
  inspect: async (id: string, times: number[]) => {
    assert.notEqual(id, 'lift');
    assert.ok(times.every((t) => t < time - 2000 || t >= time + 1000));
    return new Map(times.map((t) => [t, Buffer.of(1, 2, 3)]));
  },
  events: async ([cameraId]: string[]) => ({
    events: cameraId === 'lift' ? [] : [{ id: cameraId + '1', cameraId, startTime: time - 8000, endTime: time - 2000, types: ['motion'] }],
    hasMore: false,
  }),
} as unknown as AssistantHost;
const ask = (args: Record<string, unknown>, context = ctx) => callAssistantTool(host, 'incident_report', { camera: 'door', time, ...args }, context);
assert.ok((await ask({}, { ...ctx, role: 'user' })).error);
for (const invalid of [{ time: '?' }, { camera: 'do' }, { also: ['unknown'] }, { time: Date.now() + 10000 }, { radius: 91 }]) assert.ok((await ask(invalid)).error);
const result = await ask({ also: ['lift', 'hall'] });
assert.equal(result.error, undefined);
assert.equal(result.references?.length, 2);
assert.ok(result.images?.length && result.images.length <= 12);
const report = result.content as { timeline: { offsetMs: number; cameraId: string }[]; views: { hasBothSides: boolean; continuousAroundMoment: boolean }[] };
assert.deepEqual(
  report.views.map((v) => v.hasBothSides),
  [true, false, true],
);
assert.ok(report.views.every((v) => !v.continuousAroundMoment));
assert.deepEqual(
  [...report.timeline].sort((a, b) => a.offsetMs - b.offsetMs),
  report.timeline,
);
assert.equal(report.timeline.length, result.images?.length);
// each picture says whose it is: the frames of one camera may go to the model and those of another not
assert.deepEqual(result.images?.map((image) => (image as { cameraId?: string }).cameraId), report.timeline.map((frame) => frame.cameraId));
// A motion clip shorter than the end-of-file safety margin still deserves a decode.
{
  const exact = {
    ...host,
    archiveTimes: () => [{ startTime: time - 180, endTime: time + 190 }],
    inspect: async (_id: string, times: number[]) => new Map(times.map((t) => [t, Buffer.of(1)])),
  };
  const short = await callAssistantTool(exact, 'incident_report', { camera: 'door', time }, ctx);
  assert.ok(short.images?.length, 'keep evidence from clips under 500ms');
  assert.equal((short.content as { timeline: { offsetMs: number }[] }).timeline[0].offsetMs, 0);
  assert.ok(!short.references?.some((r) => r.kind === 'event'), 'never link an unrelated event as the incident');
}

// One busy view cannot consume the entire byte budget before the second camera is considered.
{
  const many = {
    ...host,
    archiveTimes: (_id: string, from: number, to: number) => [{ startTime: from, endTime: to }],
    inspect: async (_id: string, times: number[]) => new Map(times.map((t) => [t, Buffer.alloc(500_000)])),
    events: async () => ({ events: [], hasMore: false }),
  };
  const out = await callAssistantTool(many, 'incident_report', { camera: 'door', also: ['lift', 'hall'], time, radius: 90 }, ctx);
  const data = out.content as { timeline: { camera: string; offsetMs: number }[]; views: { skippedFrames: number }[] };
  assert.deepEqual(
    data.timeline.filter((t) => t.offsetMs === 0).map((t) => t.camera),
    cameras,
  );
  assert.equal(out.images?.length, 5);
  assert.equal(out.references?.length, 3);
  assert.ok(out.references?.every((r) => r.kind === 'camera' && r.timestamp === time));
  assert.equal(
    data.views.reduce((n, v) => n + v.skippedFrames, 0),
    7,
  );
  const missing = await callAssistantTool(
    { ...many, inspect: async (_id, times) => new Map(times.filter((t) => t !== time).map((t) => [t, Buffer.of(2)])) },
    'incident_report',
    { camera: 'door', time },
    ctx,
  );
  const view = (missing.content as { views: { momentFrame: boolean; continuousAroundMoment: boolean; hasBothSides: boolean; status: string }[] }).views[0];
  assert.ok(view.continuousAroundMoment && view.hasBothSides && !view.momentFrame);
  assert.equal(view.status, 'moment-unreadable');
  const absent = await callAssistantTool({ ...many, inspect: async () => new Map() }, 'incident_report', { camera: 'door', time }, ctx);
  assert.equal(absent.images?.length, 0);
  assert.equal(absent.references?.length, 0);
  const close = await callAssistantTool(
    { ...many, inspect: async (_id, times) => new Map(times.map((t) => [t, Buffer.of(2)])) },
    'incident_report',
    { camera: 'door', also: ['lift', 'hall'], time, radius: 90 },
    ctx,
  );
  const offsets = (close.content as typeof data).timeline.filter((t) => t.camera === 'door').map((t) => t.offsetMs);
  assert.ok(offsets.some((t) => t < 0 && t >= -1000) && offsets.some((t) => t > 0 && t <= 1000), 'capture nearby motion even with a long context');
}

{
  const event = { id: 'alarm', cameraId: 'door', startTime: time - 5000, endTime: time + 5000, types: ['person'], segments: [] };
  const fragmented = {
    ...host,
    event: () => event,
    recorded: async () => [{ startTime: time - 5000, endTime: time + 5000 }],
    archiveTimes: () => [
      { startTime: time - 5000, endTime: time - 300 },
      { startTime: time + 400, endTime: time + 5000 },
    ],
    inspect: async (_id: string, times: number[]) => {
      assert.ok(
        times.every((t) => t < time - 300 || t >= time + 400),
        'never sample inside a gap hidden by the playback timeline',
      );
      return new Map(times.map((t) => [t, Buffer.of(2)]));
    },
  } as unknown as AssistantHost;
  const ambiguous = await callAssistantTool(
    {
      ...fragmented,
      cameras: () => [
        { id: '1', name: 'door' },
        { id: '2', name: 'door' },
      ],
    },
    'inspect_recording',
    { camera: 'door' },
    ctx,
  );
  assert.match(ambiguous.error ?? '', /unique/);
  const checked = await callAssistantTool(fragmented, 'inspect_recording', { camera: 'door', eventId: 'alarm' }, ctx);
  const evidence = (checked.content as { evidence: { missingDuringMs: number; gaps: { durationMs: number }[] } }).evidence;
  assert.equal(evidence.missingDuringMs, 700);
  assert.equal(evidence.gaps[0].durationMs, 700);
  const empty = await callAssistantTool(fragmented, 'inspect_recording', { camera: 'door', mode: 'detail', frameTime: new Date(time).toISOString() }, ctx);
  assert.equal(empty.images?.length ?? 0, 0, 'no fallback to an adjacent clip in a gap');
  assert.match((empty.content as { note: string }).note, /No recorded/);
  const clipped = await callAssistantTool(
    {
      ...fragmented,
      archiveTimes: () => [{ startTime: time - 5000, endTime: time + 5000 }],
      inspect: async (_id, times) => new Map(times.filter((t) => t === time || Math.abs(t - time) > 1600).map((t) => [t, Buffer.of(1)])),
    },
    'incident_report',
    { camera: 'door', time },
    ctx,
  );
  assert.equal((clipped.content as { views: { status: string }[] }).views[0].status, 'partial-context', 'distant frames cannot establish close motion');
  const gap = await callAssistantTool(fragmented, 'incident_report', { camera: 'door', time }, ctx);
  const summary = (gap.content as { views: { status: string; hasBothSides: boolean }[] }).views[0];
  assert.equal(summary.status, 'moment-missing');
  assert.ok(summary.hasBothSides);
}

console.log('incident.spec: camera isolation, temporal order, missing action, range and permissions OK');
