// The search in the descriptions of events (words.ts, describer.ts search): forms of a word, words for one thing, how
// much of the search a description answers. On the sentences of an entrance hall: a tube brought in, a woman at the
// lift, children, a car. Before, any common word put an event at the top with the score of 1.0.
// Run: npx tsx spec/words.spec.ts
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { EventDescriber } from '../src/describer.js';
import { answered, askedOf, saysAll, stemOf } from '../src/words.js';

const logs: string[] = [];
const describer = new EventDescriber(new DatabaseSync(':memory:'), { log: (_level: string, message: string) => void logs.push(message) } as never);
const EVENTS: Record<string, { camera?: string; title: string; description: string; people?: string[]; things?: string[]; tags: string[] }> = {
  tube: {
    title: 'Мужчина заносит ватрушку',
    description: 'Мужчина входит в подъезд с большой надувной ватрушкой.',
    people: ['мужчина: чёрная зимняя куртка, синие джинсы, серая шапка; несёт: надувная ватрушка; входит в дверь'],
    things: ['красный велосипед у стены'],
    tags: ['мужчина', 'ватрушка'],
  },
  lift: { title: 'Женщина ждёт лифт', description: 'Женщина стоит у лифта.', people: ['женщина: белая куртка, чёрные брюки; держит: сумка'], tags: ['женщина', 'лифт'] },
  car: { camera: 'yard', title: 'Белая машина у ворот', description: 'Белый седан заезжает во двор, рядом мужчина в чёрной куртке.', tags: ['машина', 'ворота'] },
  kids: { title: 'Дети в подъезде', description: 'Девочка в красном пуховике и мальчик с рюкзаком идут к лестнице.', tags: ['ребёнок', 'рюкзак'] },
  courier: { title: 'Курьер оставил коробку', description: 'Человек в жёлтой куртке поставил коробку у двери и ушёл.', tags: ['курьер', 'коробка'] },
  dog: { camera: 'yard', title: 'Собака во дворе', description: 'Рыжая собака бежит вдоль забора.', tags: ['собака'] },
};
let at = 1_000;
for (const [id, { camera, ...text }] of Object.entries(EVENTS)) describer.index({ id, cameraId: camera ?? 'hall', startTime: (at += 1_000) }, { ...text, at: 0 });
const found = (query: string) => describer.search(query).map((result) => ({ id: result.eventId, score: result.score }));
const shown = (query: string) => found(query).filter((result) => result.score >= 0.5).map((result) => result.id);

// ---- the forms of a word meet, the vowel that comes and goes too, English and German endings
for (const forms of ['ватрушка ватрушку ватрушкой ватрушек', 'ребенок ребенка ребенком', 'девушка девушек', 'черная черный черном черную', 'куртка куртке курток', 'jacket jackets', 'schwarze schwarzer schwarz']) {
  assert.equal(new Set(forms.split(' ').map(stemOf)).size, 1, `${forms}: ${forms.split(' ').map(stemOf).join(' ')}`);
}
// and different words stay apart
assert.notEqual(stemOf('дверь'), stemOf('двор'));
assert.notEqual(stemOf('серый'), stemOf('сервер'));

// ---- the event that says all of it is first, those with one common word are under the page's threshold (50 %)
for (const [query, first, only] of [
  ['кто нёс ватрушку', 'tube', true],
  ['человек с тюбингом', 'tube', false],
  ['ребенок в красной куртке', 'kids', false],
  ['белый автомобиль', 'car', true],
  ['женщина в белом', 'lift', false],
  ['доставщик с посылкой', 'courier', true],
  ['пёс', 'dog', true],
  ['красный велосипед', 'tube', true],
  ['девочку с портфелем', 'kids', true],
] as const) {
  const results = found(query);
  assert.equal(results[0]?.id, first, `${query}: ${JSON.stringify(results)}`);
  assert.ok(results[0].score >= 0.6, `${query}: ${results[0].score}`);
  if (only) assert.deepEqual(shown(query), [first], `${query}: ${JSON.stringify(results)}`);
}
// two that say all of it: the newest first, the rest well behind
assert.deepEqual(found('мужчина в чёрной куртке').slice(0, 2), [{ id: 'car', score: 1 }, { id: 'tube', score: 1 }]);
assert.ok(found('мужчина в чёрной куртке')[2].score < 0.7);
// «ё» written either way
assert.deepEqual(found('ребёнок'), found('ребенок'));
assert.deepEqual(found('чёрная куртка'), found('черная куртка'));

// ---- a colour of another thing is no answer in full: the car is white, the jacket is black
{
  const [black, white] = [found('чёрная машина'), found('белая машина')];
  const of = (list: { id: string; score: number }[]) => list.find((r) => r.id === 'car')!.score;
  assert.ok(of(white) === 1 && of(black) < 0.85, `white ${of(white)}, black ${of(black)}`);
}

// ---- nothing of it: nothing found, whatever small words they share; small words alone are looked for as they are
assert.deepEqual(shown('жираф на лестнице'), []);
assert.deepEqual(shown('чёрный трактор у забора'), []);
assert.deepEqual(found('трактор'), []);
assert.deepEqual(found('в на с'), found('в на с'));
assert.deepEqual(found('   '), []);
assert.deepEqual(found('"; DROP TABLE event_text; --'), []);
assert.deepEqual(logs, [], 'no search failed');

// ---- «человек» finds everyone; «женщина» does not find a man called «человек» in the title
assert.deepEqual(new Set(shown('человек')), new Set(['tube', 'lift', 'car', 'kids', 'courier']));
assert.equal(answered(askedOf('женщина'), 'Человек у двери\nмужчина: чёрная куртка'), 0);
assert.equal(answered(askedOf('женщина'), 'Человек у двери'), 0.5, 'not told who: perhaps');

// ---- a home where nobody is called a courier: «курьер» showed everybody in it (500 events), «собака» every cat not named
for (const [query, text] of [['курьер', 'Человек у двери'], ['courier', 'A person at the door'], ['собака', 'Животное на кровати'], ['кот', 'Животное на кровати'], ['Hund', 'Ein Tier im Garten']]) {
  const score = answered(askedOf(query), text);
  assert.ok(score > 0 && score < 0.5, `${query}: ${score}, under the page's threshold, still known to a search without one`);
}
assert.ok(answered(askedOf('курьер с коробкой'), 'Человек с коробкой у двери') >= 0.5, 'the other words speak for it');
assert.equal(answered(askedOf('животное'), 'Кошка лежит на кровати'), 1);
assert.equal(answered(askedOf('собака'), 'Кошка на кровати, животное чёрное'), 0, 'the animal is told: a cat');
assert.ok(answered(askedOf('кот'), 'Мужчина и животное у двери') > 0, 'who the person is tells nothing of the animal');

// ---- the words of a room: the model writes «ноутбук» and «лежит» where a person asks for a computer and for sleep
assert.equal(answered(askedOf('ребёнок за компьютером'), 'Ребёнок сидит за ноутбуком'), 1);
assert.ok(answered(askedOf('ребёнок спит'), 'Ребёнок лежит на кровати') >= 0.6);
assert.ok(answered(askedOf('ребёнок спит'), 'Рюкзак лежит на полу') < 0.5);
assert.ok(answered(askedOf('беспорядок'), 'На полу разбросаны игрушки') >= 0.5);
assert.equal(answered(askedOf('child asleep'), 'A child sleeping in bed'), 1);

// ---- the cameras and the time of the page, before the best are taken
assert.deepEqual(describer.search('мужчина', 10, { cameraIds: new Set(['yard']) }).map((r) => r.eventId), ['car']);
assert.deepEqual(describer.search('мужчина', 10, { cameraIds: new Set() }), []);
assert.deepEqual(describer.search('мужчина', 10, { fromMs: 0, toMs: 2_000 }).map((r) => r.eventId), ['tube']);

// ---- the plain search of the event list: every word, in whatever form
assert.ok(saysAll('чёрной курткой', 'Мужчина, черная куртка'));
assert.ok(!saysAll('чёрной курткой', 'Мужчина, тёмная куртка'), 'only the same words');
assert.ok(!saysAll('чёрная сумка', 'Мужчина, черная куртка'));

// ---- a big archive: many events deleted at once, and a search is still a moment of the recorder's thread
{
  const db = new DatabaseSync(':memory:');
  const big = new EventDescriber(db, { log: (_level: string, message: string) => void logs.push(message) } as never);
  const insert = db.prepare('INSERT INTO event_text (event_id, camera_id, ts, text) VALUES (?, ?, ?, ?)');
  const pick = <T>(list: T[], n: number) => list[n % list.length];
  db.exec('BEGIN');
  for (let i = 0; i < 20_000; i++) {
    const who = pick(['мужчина', 'женщина', 'мальчик', 'курьер'], i * 7 + (i >> 3));
    insert.run(`e${i}`, `c${i % 8}`, i * 1_000, `${who} у двери\nВ кадре ${who}, ${pick(['чёрная', 'белая', 'красная'], i >> 2)} ${pick(['куртка', 'кофта'], i >> 1)}.\n${pick(['пакет', 'рюкзак'], i)}`);
  }
  insert.run('tube', 'c1', 5, 'Мужчина с ватрушкой\nМужчина в чёрной куртке несёт ватрушку.');
  db.exec('COMMIT');
  const started = performance.now();
  assert.equal(big.search('мужчина в чёрной куртке с ватрушкой')[0].eventId, 'tube', 'the oldest of 20 000, by the rarest word');
  assert.ok(performance.now() - started < 2_000, `${performance.now() - started} ms`);
  big.deleteEvents(Array.from({ length: 1_200 }, (_, i) => `e${i}`));
  assert.equal(Number((db.prepare('SELECT COUNT(*) AS n FROM event_text').get() as { n: number }).n), 18_801);
}

console.log('words.spec: forms and synonyms, the share of the search answered, cameras and time, a big archive — ok');
