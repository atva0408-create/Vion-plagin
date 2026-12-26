// The AI describer alone (src/describer.ts) with a fake assistant model: the hourly limit is spent only by events
// that reach the model, an event pushed out of a full queue is named in the log, and the missing permission is
// said once instead of with every event.
// Run: npx tsx spec/describer.spec.ts
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { EventDescriber } from '../src/describer.js';

import type { AskResult, EventDescription, EventPictures } from '../src/describer.js';
import type { RecordedEvent } from '../src/types.js';

interface Setup {
  allowed?: () => boolean;
  /** The cameras whose frames no model may see now; undefined: an older core, which says nothing of it. */
  kept?: () => string[];
  /** Resolves when the model may be asked about its permission: holds the queue while pending. */
  gate?: () => Promise<void>;
  pictures?: (event: RecordedEvent) => Uint8Array[] | EventPictures;
  language?: string;
  maxPerHour?: number;
  answer?: (prompt: string) => AskResult;
}

interface Asked {
  system: string;
  prompt: string;
  images: number;
  cameraId: string;
  purpose: string;
  schema: { properties: Record<string, { type: string; description: string }>; required: string[] };
}

const picture = new Uint8Array([0xff, 0xd8, 1, 2, 3]);
/** An event of the recording: the whole of it twice, a person and a car close up. */
const scene = (more: Partial<EventPictures> = {}): EventPictures => ({
  pictures: [
    { data: picture, shows: 'весь кадр, 14:45:03' },
    { data: picture, shows: 'весь кадр, 14:45:09' },
    { data: picture, shows: 'человек 1 крупно, 14:45:05', one: { who: 'человек 1', label: 'person' } },
    { data: picture, shows: 'транспорт 1 крупно, 14:45:05', one: { who: 'транспорт 1', label: 'vehicle' } },
  ],
  ...more,
});
const man = { who: 'мужчина', top: 'чёрная куртка', bottom: 'синие джинсы', head: 'серая шапка', carrying: 'сумка', doing: 'идёт' };
const whole = { title: 'Мужчина подходит к машине', description: 'Мужчина с сумкой подходит к минивэну.', things: 'зелёная скамейка', tags: 'машина, сумка' };

function make(setup: Setup = {}) {
  const logs: { level: string; message: string }[] = [];
  const asked: string[] = [];
  const saved: string[] = [];
  const said: EventDescription[] = [];
  const requests: Asked[] = [];
  let decoded = 0;
  const describer = new EventDescriber(new DatabaseSync(':memory:'), {
    ask: async (request) => {
      asked.push(request.prompt);
      const { system, prompt, cameraId, purpose } = request;
      requests.push({ system, prompt, cameraId, purpose, images: request.images.length, schema: request.outputSchema as unknown as Asked['schema'] });
      return setup.answer?.(request.prompt) ?? { ok: true, json: { title: 'A person at the door', description: 'A person walked up to the door.', tags: ['person'] } };
    },
    access: async () => {
      await setup.gate?.();
      return { allowed: setup.allowed?.() ?? true, model: 'test-model', vision: true, language: setup.language ?? 'en', ...(setup.kept ? { keptCameras: setup.kept() } : {}) };
    },
    pictures: async (event) => {
      decoded++;
      const given = setup.pictures?.(event) ?? [picture];
      return Array.isArray(given) ? { pictures: given.map((data) => ({ data })) } : given;
    },
    cameraName: (cameraId) => cameraId,
    settings: () => ({ enabled: true, notify: false, maxPerHour: setup.maxPerHour ?? 0 }),
    save: (eventId, description) => {
      saved.push(eventId);
      said.push(description);
    },
    notify: async () => undefined,
    log: (level, message) => void logs.push({ level, message }),
  });
  /** Waits until the queue has been worked through. */
  const idle = async () => {
    const state = describer as unknown as { running: boolean };
    do await new Promise((resolve) => setTimeout(resolve, 5));
    while (state.running);
  };
  return { describer, logs, asked, saved, said, requests, idle, decoded: () => decoded };
}

const event = (id: string, cameraId = 'door') =>
  ({
    id,
    cameraId,
    state: 'ended',
    startTime: 1_700_000_000_000,
    endTime: 1_700_000_005_000,
    types: ['person'],
    triggers: [],
    segments: [{ firstSeen: 1, lastSeen: 2, detections: [{ label: 'person', score: 0.9 }], attributes: [] }],
  }) as unknown as RecordedEvent;

// ------------------------------------------------------------------ the hourly limit

{
  // three events without a picture never reach the model: the two calls of the hour go to the events after them
  const { describer, asked, saved, idle } = make({ maxPerHour: 2, pictures: (e) => (e.id.startsWith('blank') ? [] : [picture]) });
  for (const id of ['blank-1', 'blank-2', 'blank-3', 'seen-1', 'seen-2', 'seen-3']) describer.offer(event(id));
  await idle();
  assert.deepEqual(saved, ['seen-1', 'seen-2'], 'events that never reached the model did not use the limit up');
  assert.equal(asked.length, 2, 'the limit itself holds');
}
{
  // the same for events that came while the permission was missing
  let allowed = false;
  const { describer, saved, idle } = make({ maxPerHour: 1, allowed: () => allowed });
  describer.offer(event('denied-1'));
  describer.offer(event('denied-2'));
  await idle();
  allowed = true;
  describer.offer(event('granted'));
  await idle();
  assert.deepEqual(saved, ['granted']);
}
{
  // a call the model failed is still a call
  const { describer, asked, saved, idle } = make({ maxPerHour: 1, answer: () => ({ ok: false, reason: 'timeout' }) });
  describer.offer(event('failed'));
  describer.offer(event('next'));
  await idle();
  assert.equal(asked.length, 1);
  assert.deepEqual(saved, []);
}
{
  // «Описать ИИ» by hand is not limited and takes nothing from the automatic descriptions
  const { describer, asked, saved, idle } = make({ maxPerHour: 1 });
  for (const id of ['by-hand-1', 'by-hand-2', 'by-hand-3']) assert.ok(await describer.describe(event(id)), id);
  describer.offer(event('automatic'));
  await idle();
  assert.equal(asked.length, 4);
  assert.equal(saved.at(-1), 'automatic');
}

// ------------------------------------------------------------------ a full queue

{
  const open = gate();
  const { describer, logs, saved, idle } = make({ gate: () => open.promise });
  // the first event is being described (held at the model), fifty more fill the queue, the next one pushes the oldest out
  for (let i = 0; i <= 50; i++) describer.offer(event(`e${i}`));
  assert.equal(logs.length, 0, 'a queue that just fits drops nothing');
  describer.offer(event('e51'));
  const drops = logs.filter((l) => l.level === 'warn');
  assert.equal(drops.length, 1, 'the event pushed out of the queue is in the log');
  assert.match(drops[0].message, /\be1\b/, 'by its id');
  open.release();
  await idle();
  assert.equal(saved.length, 51);
  assert.equal(saved.includes('e1'), false, 'and it is the oldest waiting one');
  assert.equal(saved[0], 'e0');
  assert.equal(saved.at(-1), 'e51');
}

/** A promise the spec resolves when it wants the queue to move. */
function gate(): { promise: Promise<void>; release: () => void } {
  let release = () => undefined as void;
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
}

// ------------------------------------------------------------------ the missing permission

{
  let allowed = false;
  const { describer, logs, saved, idle } = make({ allowed: () => allowed });
  const warnings = () => logs.filter((l) => l.level === 'warn' && l.message.includes('not allowed')).length;
  for (let i = 0; i < 5; i++) describer.offer(event(`denied-${i}`));
  await idle();
  assert.equal(warnings(), 1, 'said once, not with every event');
  assert.deepEqual(saved, []);
  allowed = true;
  describer.offer(event('granted'));
  await idle();
  assert.deepEqual(saved, ['granted']);
  // taken away again: that is news, said once more
  allowed = false;
  describer.offer(event('denied-again-1'));
  describer.offer(event('denied-again-2'));
  await idle();
  assert.equal(warnings(), 2);
}

// ------------------------------------------------------------------ the privacy of a camera

{
  // every request names the camera of its pictures: by it the core decides who may see them, and the journal shows them
  const { describer, requests, idle } = make({ pictures: () => scene(), answer: (prompt) => ({ ok: true, json: /человека в центре/.test(prompt) ? man : whole }) });
  describer.offer(event('scene', 'yard'));
  await idle();
  assert.equal(requests.length, 3, 'a person, a car and the whole');
  assert.deepEqual([...new Set(requests.map((r) => `${r.cameraId} ${r.purpose}`))], ['yard event']);
}
{
  // a camera whose frames no model may see is passed over: no recording decoded, no request, nothing of the hour spent
  let kept = ['nursery'];
  const { describer, asked, saved, logs, idle, decoded } = make({ maxPerHour: 1, kept: () => kept });
  for (let i = 0; i < 4; i++) describer.offer(event(`child-${i}`, 'nursery'));
  describer.offer(event('visitor'));
  await idle();
  assert.deepEqual(saved, ['visitor'], 'the one request of the hour is left to the camera that may be described');
  assert.equal(asked.length, 1);
  assert.equal(decoded(), 1);
  const said = () => logs.filter((l) => l.message.includes('nursery'));
  assert.deepEqual(said().map((l) => l.level), ['log'], 'said once and not as a fault');
  // allowed, then kept again: news, said once more
  kept = [];
  await describer.describe(event('open', 'nursery'));
  kept = ['nursery'];
  await describer.describe(event('closed-1', 'nursery'), true);
  await describer.describe(event('closed-2', 'nursery'), true);
  assert.equal(said().length, 2);
  assert.deepEqual(saved, ['visitor', 'open']);
}
{
  // asked for by hand it goes to the core all the same, which refuses and writes why to the journal the person reads
  const { describer, asked, saved, idle } = make({
    kept: () => ['nursery'],
    pictures: () => scene(),
    answer: () => ({ ok: false, reason: 'not_allowed', message: 'The camera shows its frames to no model' }),
  });
  assert.equal(await describer.describe(event('by-hand', 'nursery')), undefined);
  await idle();
  assert.equal(asked.length, 1, 'refused once, not for every person of the event');
  assert.deepEqual(saved, []);
}

// ------------------------------------------------------------------ what modules add

{
  // a store module's bicycle is an object: described like a person, its class named to the model
  const { describer, asked, saved, idle } = make();
  const bicycle = event('bicycle');
  bicycle.types = ['motion', 'bicycle'];
  (bicycle.segments[0] as { detections: unknown[] }).detections = [{ label: 'bicycle', score: 0.8 }];
  describer.offer(bicycle);
  // motion alone, or a sound: nothing to describe, no call
  const motion = event('motion');
  motion.types = ['motion'];
  (motion.segments[0] as { detections: unknown[] }).detections = [{ label: 'motion', score: 1 }];
  describer.offer(motion);
  const sound = event('sound');
  sound.types = ['audio'];
  (sound.segments[0] as { detections: unknown[] }).detections = [];
  describer.offer(sound);
  await idle();
  assert.deepEqual(saved, ['bicycle']);
  assert.match(asked[0]!, /bicycle/);
}
{
  // the answers of modules are told to the model, each question with its answers in the order given; faces and
  // plates as before, a picture embedding is no answer
  const { describer, asked, idle } = make();
  const playing = event('playing');
  (playing.segments[0] as { attributes: unknown[] }).attributes = [
    { type: 'играет в компьютер', label: 'играет в компьютер: нет' },
    { type: 'поза', label: 'поза: сидит' },
    { type: 'играет в компьютер', label: 'играет в компьютер: да' },
    { type: 'играет в компьютер', label: 'играет в компьютер: да' },
    { type: 'face', label: 'Артём' },
    { type: 'clip', label: 'clip' },
  ];
  describer.offer(playing);
  await idle();
  assert.match(asked[0]!, /Ответы модулей: играет в компьютер: нет, да; поза: сидит/);
  assert.match(asked[0]!, /Распознано: лицо: Артём/);
  assert.doesNotMatch(asked[0]!, /clip/);
  // none: no line
  const plain = make();
  plain.describer.offer(event('plain'));
  await plain.idle();
  assert.doesNotMatch(plain.asked[0]!, /Ответы модулей/);
}

// ------------------------------------------------------------------ what is told and what is kept

{
  // each one seen close up is asked of alone, by their own picture; then the whole, with what was seen of them, the
  // tracking and the night told; the camera's name as a name only
  const { describer, asked, said, requests, idle } = make({
    language: 'ru',
    maxPerHour: 1,
    pictures: () => scene({ facts: ['людей в кадре одновременно: 2', 'человек 1: сначала слева, в конце справа', 'транспорт 1: справа'], night: true }),
    answer: (prompt) => ({ ok: true, json: /человека в центре/.test(prompt) ? man : /транспорт в центре/.test(prompt) ? { kind: 'минивэн', colour: 'тёмный' } : whole }),
  });
  describer.offer(event('scene'));
  await idle();
  assert.deepEqual(requests.map((r) => r.images), [1, 1, 2]);
  assert.match(asked[2]!, /1 — весь кадр, 14:45:03\n2 — весь кадр, 14:45:09/);
  assert.match(asked[2]!, /Слежение камеры: людей в кадре одновременно: 2\n/);
  assert.match(asked[2]!, /- мужчина: чёрная куртка, синие джинсы, серая шапка; несёт: сумка; идёт \(сначала слева, в конце справа\)\n- минивэн, тёмный \(справа\)/);
  for (const prompt of asked) assert.match(prompt, /Съёмка ночная/);
  assert.match(asked[2]!, /Камера: door \(это её имя, а не описание места\)/);
  assert.deepEqual(said[0]!.people, ['мужчина: чёрная куртка, синие джинсы, серая шапка; несёт: сумка; идёт']);
  assert.deepEqual(said[0]!.things, ['минивэн, тёмный', 'зелёная скамейка']);
  assert.deepEqual([said[0]!.title, said[0]!.tags], [whole.title, ['машина', 'сумка']]);
  // a home server never shows the schema to the model: whatever the answer must have is told in the text as well
  for (const { prompt, schema } of requests) {
    assert.deepEqual(Object.keys(schema.properties), schema.required);
    for (const [name, field] of Object.entries(schema.properties)) {
      assert.equal(field.type, 'string', 'a list of an answer did not end');
      assert.ok(prompt.includes(`${name}: ${field.description}`), name);
    }
  }
  // the examples of the instructions came back as what was seen: there are none
  for (const { system, prompt } of requests) assert.doesNotMatch(`${system}\n${prompt.replace(/^- .*$/gm, '')}`, /например|напр\.|куртк|короб|рюкзак|«[^»]*(?:в|с) [^»]*»/i);
  // several questions of one event are one event of the hourly limit, and the next one is over it
  describer.offer(event('next'));
  await idle();
  assert.equal(requests.length, 3);
}
{
  // a class of a store module has no fields of its own: called what the detector took it for
  const { describer, asked, idle } = make({ pictures: () => ({ pictures: [{ data: picture, one: { who: 'огнетушитель 1', label: 'огнетушитель' } }] }) });
  describer.offer(event('module'));
  await idle();
  assert.match(asked[0]!, /Детектор принял это за «огнетушитель»/);
}
{
  // the picture of the whole failed: those seen are still told and found
  const half = make({ language: 'ru', pictures: () => scene(), answer: (prompt) => (/человека в центре/.test(prompt) ? { ok: true, json: man } : { ok: false, reason: 'error', message: 'broken' }) });
  half.describer.offer(event('half'));
  await half.idle();
  assert.deepEqual(half.said[0]!.people, ['мужчина: чёрная куртка, синие джинсы, серая шапка; несёт: сумка; идёт']);
  assert.equal(half.said[0]!.title, 'мужчина — идёт');
  assert.equal(half.describer.search('мужчина в чёрной куртке с сумкой')[0]?.eventId, 'half');
  assert.equal(half.logs.filter((l) => l.level === 'warn').length, 2, 'what failed is in the log');
  // nobody could be told of a picture: not one of those seen, the whole is asked about its people then
  const blind = make({ pictures: () => scene(), answer: (prompt) => ({ ok: true, json: /в центре/.test(prompt) ? { who: 'не видно', top: '-' } : whole }) });
  blind.describer.offer(event('blind'));
  await blind.idle();
  assert.ok(blind.requests[2]!.schema.properties.people);
  assert.doesNotMatch(blind.asked[2]!, /Кого и что видно/);
  // a model that does not answer is not asked three times more
  const dead = make({ pictures: () => scene(), answer: () => ({ ok: false, reason: 'timeout' }) });
  dead.describer.offer(event('dead'));
  await dead.idle();
  assert.deepEqual([dead.requests.length, dead.saved.length], [1, 0]);
}
{
  // the answers of small models: a list in one line, one that repeats itself, the people told again as things, a title
  // of a paragraph, tags with numbers
  const { describer, said, idle } = make({
    language: 'ru',
    answer: () => ({
      ok: true,
      json: {
        title: `Мужчина ${'идёт по двору '.repeat(12)}`,
        description: 'Мужчина идёт по двору.',
        people: 'мужчина в серой куртке\nженщина в белом пальто; нет',
        things: `${'красный мяч, '.repeat(40)}человек 1 (тёмная куртка), мужчина, белый фургон (у ворот, слева), нет`,
        tags: 'двор, человек 2, мяч; двор, [не указано]',
      },
    }),
  });
  describer.offer(event('small'));
  await idle();
  assert.deepEqual(said[0]!.people, ['мужчина в серой куртке', 'женщина в белом пальто']);
  assert.deepEqual(said[0]!.things, ['красный мяч', 'белый фургон (у ворот, слева)']);
  assert.deepEqual(said[0]!.tags, ['двор', 'мяч']);
  assert.ok(said[0]!.title.length <= 91 && said[0]!.title.endsWith('…'), said[0]!.title);
}
{
  // people one by one, a field filled in with «nothing» left out; all of it found by the search
  const { describer, said, idle } = make({
    language: 'ru',
    answer: () => ({
      ok: true,
      json: {
        title: 'Мужчина заносит ватрушку',
        description: 'Мужчина входит в подъезд, за ним женщина.',
        people: [
          { who: 'мужчина', clothes: 'чёрная зимняя куртка, синие джинсы', head: 'серая шапка', carrying: 'большая надувная ватрушка', doing: 'входит в дверь' },
          { who: 'женщина', clothes: 'белый пуховик', head: 'не видно', carrying: 'ничего', doing: 'идёт следом' },
        ],
        things: ['красный велосипед у стены', '-'],
        tags: ['мужчина', 'ватрушка', 'мужчина'],
      },
    }),
  });
  describer.offer(event('tube'));
  await idle();
  assert.deepEqual(said[0]!.people, [
    'мужчина: чёрная зимняя куртка, синие джинсы, серая шапка; несёт: большая надувная ватрушка; входит в дверь',
    'женщина: белый пуховик; идёт следом',
  ]);
  assert.deepEqual(said[0]!.things, ['красный велосипед у стены']);
  assert.deepEqual(said[0]!.tags, ['мужчина', 'ватрушка']);
  for (const query of ['человек с ватрушкой', 'мужчину в черной куртке', 'красный велосипед', 'женщина в белом']) {
    const [found] = describer.search(query);
    assert.ok(found?.eventId === 'tube' && found.score >= 0.7, `${query}: ${JSON.stringify(found)}`);
  }
  // the old answer of a model that knows nothing of people is still a description
  const plain = make({ answer: () => ({ ok: true, text: '```json\n{"title":"Курьер","description":"Курьер у двери."}\n```' }) });
  plain.describer.offer(event('plain-text'));
  await plain.idle();
  assert.equal(plain.said[0]!.title, 'Курьер');
  assert.equal('people' in plain.said[0]!, false);
}

console.log('describer.spec: hourly limit counts model calls, full queue, permission warning, module classes and answers — ok');
process.exit(0);
