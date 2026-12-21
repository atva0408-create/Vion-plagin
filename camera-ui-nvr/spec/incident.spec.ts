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
const report = result.content as { timeline: { offsetMs: number }[]; views: { hasBothSides: boolean; continuousAroundMoment: boolean }[] };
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
console.log('incident.spec: camera isolation, temporal order, missing action, range and permissions OK');
