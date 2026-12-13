// The visits of the intercom for the house (src/visits.ts, DOOR.md 5a): the commands offered to NIKA, their arguments
// checked, what the intercom gives passed on, and why it has nothing said as a code NIKA's scenario acts on
// (not_ready: the file is still being made; not_found); `recorded` goes to her as the intercom wrote it.
// Run: npx tsx spec/visits.spec.ts
import assert from 'node:assert/strict';

import { COMMANDS, checkArgs, runCommand } from '../src/commands.js';
import { doorMessage } from '../src/door.js';

import type { VisitsPort } from '../src/visits.js';

const cases: [string, () => Promise<void> | void][] = [];
const test = (name: string, run: () => Promise<void> | void) => cases.push([name, run]);

/** A fake intercom: what it was asked, and what it answers or throws. */
function intercom(answer: Partial<{ visits: unknown[]; visit: unknown; error: string }> = {}) {
  const asked: unknown[][] = [];
  const port: VisitsPort = {
    houseVisits: async (query) => {
      asked.push(['visits', query]);
      if (answer.error) throw new Error(answer.error);
      return answer.visits ?? [];
    },
    houseVisit: async (visitId) => {
      asked.push(['visit', visitId]);
      if (answer.error) throw new Error(answer.error);
      return answer.visit;
    },
    houseClip: async (visitId, variant) => {
      asked.push(['clip', visitId, variant]);
      if (answer.error) throw new Error(answer.error);
      return { path: `/api/download/t-${variant}`, expiresAt: Date.UTC(2026, 11, 5, 13, 0), bytes: 20, sha256: 'ab', seconds: 12, variant };
    },
  };
  return { port, asked, host: { voice: async () => undefined, visits: async () => port } };
}

test('the three commands are offered, none of them gives anything', () => {
  const names = COMMANDS.filter((command) => command.name.startsWith('door_'));
  assert.deepEqual(
    names.map((command) => [command.name, command.grant]),
    [
      ['door_visits', false],
      ['door_visit', false],
      ['door_clip', false],
    ],
  );
});

test('the arguments: times as ISO 8601, a limit of 1 to 50, a visit, the file full or small', () => {
  const ok = (name: string, args: Record<string, unknown>) => {
    const checked = checkArgs(name, args, 'ru');
    assert.ok('args' in checked, `${name} ${JSON.stringify(args)}: ${JSON.stringify(checked)}`);
    return checked.args;
  };
  const refused = (name: string, args: Record<string, unknown>) => {
    const checked = checkArgs(name, args, 'ru');
    assert.ok('error' in checked, `${name} ${JSON.stringify(args)} was taken`);
    return checked.error;
  };
  assert.deepEqual(ok('door_visits', { since: '2026-12-05T15:00:00+03:00', limit: 5 }), { since: Date.UTC(2026, 11, 5, 12, 0), limit: 5 });
  assert.deepEqual(ok('door_visits', {}), {});
  assert.match(refused('door_visits', { since: 'вчера' }), /ISO 8601/);
  assert.match(refused('door_visits', { limit: 51 }), /от 1 до 50/);
  assert.deepEqual(ok('door_visit', { visit: ' v1 ' }), { visit: 'v1' });
  assert.match(refused('door_visit', {}), /номер визита/);
  assert.deepEqual(ok('door_clip', { visit: 'v1' }), { visit: 'v1', variant: 'full' });
  assert.deepEqual(ok('door_clip', { visit: 'v1', variant: 'small' }), { visit: 'v1', variant: 'small' });
  assert.match(refused('door_clip', { visit: 'v1', variant: 'big' }), /full или small/);
});

test('what the intercom gives goes to NIKA; the address of a file with its expiry as ISO 8601', async () => {
  const visits = [{ visit: 'v1', at: '2026-12-05T12:00:00.000Z', recording: null }];
  const i = intercom({ visits, visit: { visit: 'v1', transcript: [] } });
  assert.deepEqual(await runCommand(i.host, 'door_visits', { since: 1 }, 'ru'), { ok: true, data: visits });
  assert.deepEqual(await runCommand(i.host, 'door_visit', { visit: 'v1' }, 'ru'), { ok: true, data: { visit: 'v1', transcript: [] } });
  const clip = await runCommand(i.host, 'door_clip', { visit: 'v1', variant: 'small' }, 'ru');
  assert.deepEqual(clip, {
    ok: true,
    data: { path: '/api/download/t-small', expiresAt: '2026-12-05T13:00:00.000Z', bytes: 20, sha256: 'ab', seconds: 12, variant: 'small' },
  });
  assert.deepEqual(i.asked, [
    ['visits', { since: 1 }],
    ['visit', 'v1'],
    ['clip', 'v1', 'small'],
  ]);
});

test('why there is nothing: a file still being made, no such visit or file, another failure, no intercom', async () => {
  const run = (error: string) => runCommand(intercom({ error }).host, 'door_clip', { visit: 'v1', variant: 'full' }, 'ru');
  assert.deepEqual(await run('unavailable: the file of the visit is still being made'), { ok: false, code: 'not_ready', error: 'the file of the visit is still being made' });
  assert.deepEqual(await run('not_found: the visit has no file: no video: the recorder is off'), {
    ok: false,
    code: 'not_found',
    error: 'the visit has no file: no video: the recorder is off',
  });
  assert.deepEqual(await run('EACCES: permission denied'), { ok: false, code: 'error', error: 'EACCES: permission denied' });
  const none = await runCommand({ voice: async () => undefined, visits: async () => undefined }, 'door_visits', {}, 'ru');
  assert.deepEqual([none.ok, none.code, none.error], [false, 'unavailable', 'Домофон VION не установлен или не запущен: визиты хранит он.']);
  // an intercom from before 0.3.0: it is there but gives no visits
  const old = await runCommand({ voice: async () => undefined, visits: async () => ({}) as VisitsPort }, 'door_visits', {}, 'en');
  assert.deepEqual([old.ok, old.code, old.error], [false, 'unavailable', 'The VION intercom does not give visits yet: it has to be updated.']);
});

test('«recorded» goes to NIKA with what the file holds', () => {
  const { message } = doorMessage({ kind: 'recorded', visit: 'v1', recording: { video: true, audio: false, seconds: 30, bytes: 900, error: 'the panel gave no sound' } });
  assert.deepEqual([message.t, message.kind, message.recording], ['door', 'recorded', { video: true, audio: false, seconds: 30, bytes: 900, error: 'the panel gave no sound' }]);
});

let failed = 0;
for (const [name, run] of cases) {
  try {
    await run();
    console.log(`ok - ${name}`);
  } catch (error) {
    failed++;
    console.log(`not ok - ${name}\n${(error as Error).stack ?? String(error)}`);
  }
}
console.log(`visits: ${cases.length - failed}/${cases.length}${failed ? '' : ' — ok'}`);
process.exit(failed ? 1 : 0);
