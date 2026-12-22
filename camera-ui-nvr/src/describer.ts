// Event descriptions by the assistant model (any provider the admin configured: an OpenAI-compatible
// gateway, Ollama, OpenRouter…). Only ended events with objects are described, one at a time and
// within an hourly budget, so a busy camera never floods the model. The text is indexed for
// full-text search (hybrid with the CLIP vectors) and can be sent as a "smart" notification.
// i18n-skip-file: the schema descriptions below are read by the model, not shown in the interface.

import { answered, askedOf, matchOf } from './words.js';

import type { DatabaseSync } from 'node:sqlite';
import type { RecordedEvent } from './types.js';
import type { IndexFilter } from './vector-index.js';

export interface EventDescription {
  title: string;
  description: string;
  /** each person by what they are told from others by: who, clothes, what they carry, what they do */
  people?: string[];
  /** the things that stand out, with colour and place */
  things?: string[];
  tags: string[];
  model?: string;
  at: number;
}

/** What an event is described by (index.ts describePictures): pictures with what each shows, and what is known besides. */
export interface EventPictures {
  pictures: { data: Uint8Array; shows?: string }[];
  /** what the camera's tracking tells: how many people, who went where */
  facts?: string[];
  /** the night picture: no colours in it, only light and dark */
  night?: boolean;
  /** the picture of the notification */
  card?: Uint8Array;
}

export interface DescribeSettings {
  enabled: boolean;
  notify: boolean;
  maxPerHour: number;
}

export interface AskResult {
  ok: boolean;
  text?: string;
  json?: unknown;
  reason?: string;
  message?: string;
}

export interface DescriberDeps {
  ask(request: {
    system: string;
    prompt: string;
    images: { data: Uint8Array; mimeType: string }[];
    outputSchema: Record<string, unknown>;
    timeoutMs: number;
  }): Promise<AskResult>;
  access(): Promise<{ allowed: boolean; model: string | null; vision: boolean | null; language: string | null }>;
  pictures(event: RecordedEvent): Promise<EventPictures>;
  cameraName(cameraId: string): string;
  settings(): DescribeSettings;
  /** Stores the description on the event and tells the UI. */
  save(eventId: string, description: EventDescription): void;
  notify(event: RecordedEvent, description: EventDescription, picture: Uint8Array | undefined): Promise<void>;
  log(level: 'log' | 'warn' | 'debug', message: string): void;
}

export interface TextSearchResult {
  eventId: string;
  cameraId: string;
  timestamp: number;
  score: number;
}

interface TextRow {
  event_id: string;
  camera_id: string;
  ts: number | bigint;
  text: string;
}

/** All a description says, a line each: what a search looks through. */
export function describedText(d: Pick<EventDescription, 'title' | 'description' | 'people' | 'things' | 'tags'>): string {
  return [d.title, d.description, ...(d.people ?? []), ...(d.things ?? []), ...(d.tags ?? [])].join('\n');
}

const QUEUE_LIMIT = 50;
/** The descriptions scored for one search, the likeliest by the words they have first; read this many at a time. */
const TEXT_CANDIDATES = 1500;
const TEXT_PORTION = 250;
const DELETED_AT_ONCE = 500;
/** How many times more a word few events have counts than one they all have. */
const RAREST = 2.5;
// a segment's detections are what the object detector found, the classes of modules among them (a store module's
// bicycle): every label but these is an object to describe
const NOT_OBJECTS = new Set(['', 'motion', 'audio']);

const LABELS_RU: Record<string, string> = { person: 'человек', vehicle: 'транспорт', animal: 'животное', face: 'лицо', license_plate: 'номер' };

const text = (description: string) => ({ type: 'string', description });

const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    title: text('Заголовок уведомления, до 6 слов: кто и что делает'),
    description: text('Что произошло от начала до конца, 1–3 предложения'),
    people: {
      type: 'array',
      description: 'Каждый человек отдельно, до 5. Если людей нет — пустой список',
      items: {
        type: 'object',
        properties: {
          who: text('мужчина, женщина, ребёнок, подросток; «человек», если не понять'),
          clothes: text('верх и низ с цветом: «чёрная зимняя куртка, синие джинсы»'),
          head: text('шапка, капюшон, кепка, волосы; пусто, если не видно'),
          carrying: text('что в руках, на плечах, что катит или ведёт; пусто, если ничего'),
          doing: text('что делает и куда идёт'),
        },
        required: ['who', 'clothes', 'doing'],
      },
    },
    things: { type: 'array', items: { type: 'string' }, description: 'Заметные предметы, машины, животные с цветом и местом: «красный велосипед у стены»' },
    tags: { type: 'array', items: { type: 'string' }, description: 'От 3 до 10 слов для поиска, каждое в начальной форме: кто, предметы, цвета, действия' },
  },
  required: ['title', 'description'],
};

function systemPrompt(language: string): string {
  const lang = language === 'ru' ? 'на русском языке' : `на языке «${language}»`;
  return [
    'Ты — модуль видеоаналитики системы видеонаблюдения VION. По картинкам одного события опиши, что произошло.',
    'Описание читает хозяин или охранник, и по его словам потом ищут событие: «мужчина в чёрной куртке с коробкой», «девочка с красным ' +
    'рюкзаком», «белая машина у ворот». Поэтому важны приметы, а не общие слова.',
    'Правила:',
    '1. Сначала рассмотри картинки целиком, потом людей крупно. Картинки идут по времени: сравни их и скажи, что изменилось, кто пришёл, ' +
    'ушёл, что принёс, взял или оставил.',
    '2. Каждого человека опиши отдельно: кто, верх и низ одежды с цветом, что на голове, что несёт, катит или держит, что делает. Не пиши ' +
    '«несколько человек», не описав их.',
    '3. Предмет называй, только если узнаёшь его. Не уверен — опиши вид: «большой круглый тёмный предмет в руке», или напиши «похоже на …». ' +
    'Чужое название хуже описания: по нему событие не найдут.',
    '4. Место определяй по картинке. Имя камеры — только имя: камера «Лифт» может смотреть в коридор.',
    '5. Не описывай качество съёмки: не пиши, что кадр чёрно-белый, тёмный или нечёткий. Если человека или предмет не разглядеть, так и скажи о нём.',
    '6. Только то, что видно: без догадок о намерениях, родстве, профессии и без оценок.',
    `Ответ ${lang}.`,
  ].join('\n');
}

export class EventDescriber {
  private readonly queue: RecordedEvent[] = [];
  private running = false;
  private readonly recent: number[] = [];
  private stopped = false;
  /** The "not allowed" warning was given; said again only after the permission came and went. */
  private deniedWarned = false;

  constructor(
    private readonly db: DatabaseSync,
    private readonly deps: DescriberDeps,
  ) {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS event_text
      USING fts5(event_id UNINDEXED, camera_id UNINDEXED, ts UNINDEXED, text, tokenize='unicode61 remove_diacritics 2');
    `);
  }

  public stop(): void {
    this.stopped = true;
    this.queue.length = 0;
  }

  /** Called for every ended event; only events with objects are described, a module's class is one too. */
  public offer(event: RecordedEvent): void {
    const s = this.deps.settings();
    if (!s.enabled || this.stopped) return;
    if ((event as { ai?: EventDescription }).ai) return;
    const labels = labelsOf(event);
    if (!labels.some((l) => !NOT_OBJECTS.has(l))) return;
    if (this.queue.some((e) => e.id === event.id)) return;
    if (this.queue.length >= QUEUE_LIMIT) {
      const dropped = this.queue.shift()!;
      this.deps.log('warn', `AI descriptions: more than ${QUEUE_LIMIT} events are waiting for the model, event ${dropped.id} stays without a description`);
    }
    this.queue.push(event);
    void this.drain();
  }

  private async drain(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length && !this.stopped) {
        const s = this.deps.settings();
        if (!s.enabled) {
          this.queue.length = 0;
          break;
        }
        const hourAgo = Date.now() - 3_600_000;
        while (this.recent.length && this.recent[0] < hourAgo) this.recent.shift();
        if (s.maxPerHour > 0 && this.recent.length >= s.maxPerHour) {
          this.deps.log('debug', 'AI descriptions: hourly budget used, skipping queued events');
          this.queue.length = 0;
          break;
        }
        const event = this.queue.shift()!;
        await this.describe(event, true).catch((error: unknown) => this.deps.log('warn', `AI description failed: ${(error as Error).message}`));
      }
    } finally {
      this.running = false;
    }
  }

  /** `budgeted`: the call to the model counts towards the hourly limit (automatic descriptions; one asked for by hand does not). */
  public async describe(event: RecordedEvent, budgeted = false): Promise<EventDescription | undefined> {
    const access = await this.deps.access();
    if (!access.allowed) {
      // once, not for every event of a busy camera
      if (!this.deniedWarned) this.deps.log('warn', 'AI descriptions: NVR is not allowed to use the assistant model (Settings → Assistant → plugins)');
      this.deniedWarned = true;
      return undefined;
    }
    this.deniedWarned = false;
    const { pictures, facts = [], night, card } = await this.deps.pictures(event);
    if (!pictures.length) return undefined;
    const language = access.language ?? 'ru';
    const labels = labelsOf(event);
    const names = namesOf(event);
    const answers = answersOf(event);
    const when = new Date(event.startTime);
    const prompt = [
      `Камера: ${this.deps.cameraName(event.cameraId)} (это её имя, а не описание места)`,
      `Время: ${when.toLocaleString('ru-RU')}`,
      `Детектор увидел: ${[...new Set(labels)].map((l) => LABELS_RU[l] ?? l).join(', ') || '—'}`,
      names.length ? `Распознано: ${names.join(', ')}` : '',
      answers.length ? `Ответы модулей: ${answers.join('; ')}` : '',
      facts.length ? `Слежение камеры: ${facts.join('; ')}` : '',
      night ? 'Съёмка ночная, без цвета: цвета не называй, пиши «тёмная», «светлая».' : '',
      ...(pictures.some((picture) => picture.shows)
        ? ['Картинки по порядку:', ...pictures.map((picture, i) => `${i + 1} — ${picture.shows ?? 'кадр события'}`)]
        : [`Кадров: ${pictures.length}`]),
    ]
      .filter(Boolean)
      .join('\n');

    // counted here, where the model is really called: an event without permission or pictures must not use the limit up
    if (budgeted) this.recent.push(Date.now());
    const result = await this.deps.ask({
      system: systemPrompt(language),
      prompt,
      images: pictures.map(({ data }) => ({ data, mimeType: 'image/jpeg' })),
      outputSchema: OUTPUT_SCHEMA,
      timeoutMs: 90_000,
    });
    if (!result.ok) {
      this.deps.log('warn', `AI description: ${result.reason ?? 'error'} ${result.message ?? ''}`.trim());
      return undefined;
    }
    const parsed = parseAnswer(result, language);
    if (!parsed) return undefined;
    const description: EventDescription = { ...parsed, model: access.model ?? undefined, at: Date.now() };
    this.index(event, description);
    this.deps.save(event.id, description);
    if (this.deps.settings().notify) await this.deps.notify(event, description, card ?? pictures[0].data).catch(() => undefined);
    return description;
  }

  public index(event: { id: string; cameraId: string; startTime: number }, d: EventDescription): void {
    this.db.prepare('DELETE FROM event_text WHERE event_id = ?').run(event.id);
    this.db
      .prepare('INSERT INTO event_text (event_id, camera_id, ts, text) VALUES (?, ?, ?, ?)')
      .run(event.id, event.cameraId, event.startTime, describedText(d));
  }

  /**
   * The events whose descriptions answer a search, best first; the score is the share of the search a description
   * answers (words.ts), so an event with one common word in it stays under the page's threshold. `narrow`: the cameras
   * and the time of the page. The index of the database only tells which descriptions have each word; its own ranking
   * knows nothing of the cameras asked, and the best of a big archive were taken before they were narrowed to them.
   */
  public search(text: string, limit = 50, narrow: IndexFilter = {}): TextSearchResult[] {
    const asked = askedOf(text);
    if (!asked.length || narrow.cameraIds?.size === 0) return [];
    try {
      const having = this.db.prepare('SELECT rowid AS id FROM event_text WHERE event_text MATCH ?');
      const sets = asked.map((one) => (having.all(matchOf(one)) as { id: number }[]).map((row) => Number(row.id)));
      const total = Number((this.db.prepare('SELECT COUNT(*) AS n FROM event_text_docsize').get() as { n: number }).n);
      // a word every event has («человек») tells little, one none has as much as the rarest: half of a search is no answer
      const rarity = sets.map((ids) => Math.min(RAREST, 1 + Math.log10(Math.max(1, total / Math.max(ids.length, 0.5)))));
      const promise = new Map<number, number>();
      sets.forEach((ids, i) => {
        for (const id of ids) promise.set(id, (promise.get(id) ?? 0) + asked[i].weight * rarity[i]);
      });
      // the likeliest first, the newest of equals: a word may be there by its beginning only, the text tells
      const order = [...promise].sort((a, b) => b[1] - a[1] || b[0] - a[0]);
      const out: TextSearchResult[] = [];
      for (let from = 0, read = 0; from < order.length && read < TEXT_CANDIDATES; from += TEXT_PORTION) {
        const portion = order.slice(from, from + TEXT_PORTION);
        // nothing further can say more of the search than what is found already
        if (out.length >= limit && portion[0][1] < order[0][1] / 2) break;
        const rows = this.db
          .prepare(`SELECT event_id, camera_id, ts, text FROM event_text WHERE rowid IN (${portion.map(() => '?').join(',')})`)
          .all(...portion.map(([id]) => id)) as unknown as TextRow[];
        for (const row of rows) {
          const timestamp = Number(row.ts);
          if (narrow.cameraIds && !narrow.cameraIds.has(row.camera_id)) continue;
          if (timestamp < (narrow.fromMs ?? -Infinity) || timestamp > (narrow.toMs ?? Infinity)) continue;
          read++;
          const score = Math.round(answered(asked, row.text, rarity) * 1000) / 1000;
          if (score > 0) out.push({ eventId: row.event_id, cameraId: row.camera_id, timestamp, score });
        }
      }
      return out.sort((a, b) => b.score - a.score || b.timestamp - a.timestamp).slice(0, limit);
    } catch (error) {
      this.deps.log('warn', `Search in the descriptions failed: ${(error as Error).message}`);
      return [];
    }
  }

  public deleteEvents(ids: string[]): void {
    // the table is found through by the words, not by the event: each statement reads all of it, so not one an event
    for (let from = 0; from < ids.length; from += DELETED_AT_ONCE) {
      const part = ids.slice(from, from + DELETED_AT_ONCE);
      this.db.prepare(`DELETE FROM event_text WHERE event_id IN (${part.map(() => '?').join(',')})`).run(...part);
    }
  }
}

function labelsOf(event: RecordedEvent): string[] {
  return (event.segments ?? []).flatMap((s) => (s.detections ?? []).map((d) => String((d as { label?: string }).label ?? '')));
}

function namesOf(event: RecordedEvent): string[] {
  const out = new Set<string>();
  for (const s of event.segments ?? []) {
    for (const a of (s.attributes ?? []) as { type?: string; label?: string }[]) {
      if (a.type === 'face' && a.label && a.label !== 'unknown') out.add(`лицо: ${a.label}`);
      if (a.type === 'license_plate' && a.label) out.add(`номер: ${a.label}`);
    }
  }
  return [...out];
}

/**
 * What modules answered about the people of the event («играет в компьютер: да», «поза: сидит»), each question with its
 * answers in the order given: a hint for the model, which still writes only what the pictures show.
 */
function answersOf(event: RecordedEvent): string[] {
  const byQuestion = new Map<string, string[]>();
  for (const s of event.segments ?? []) {
    for (const a of (s.attributes ?? []) as { type?: string; label?: string }[]) {
      if (!a.type || !a.label?.startsWith(`${a.type}: `)) continue;
      const answers = byQuestion.get(a.type) ?? [];
      const answer = a.label.slice(a.type.length + 2);
      if (!answers.includes(answer)) answers.push(answer);
      byQuestion.set(a.type, answers);
    }
  }
  return [...byQuestion].map(([question, answers]) => `${question}: ${answers.join(', ')}`);
}

/** «ничего», «нет», «-»: a field the model filled in only to have it filled in. */
const NOTHING = new RegExp(
  '^(?:[-—–.…]*|н/?д|нет|ничего(?: нет)?|пусто|не вид(?:но|ен|на)|неизвестно|none|nothing|no|n/?a|not visible|unknown|empty|null|' +
  'nichts|keine?|nicht sichtbar|unbekannt)\\.?$',
  'i',
);
const CARRYING: Record<string, string> = { ru: 'несёт', en: 'carrying', de: 'trägt' };

const said = (value: unknown, most: number): string => {
  const line = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  return NOTHING.test(line) ? '' : line.slice(0, most);
};

/** A person as one line: «мужчина: чёрная куртка, синие джинсы, серая шапка; несёт: ватрушка; входит в подъезд». */
function personLine(value: unknown, language: string): string {
  if (typeof value === 'string') return said(value, 300);
  if (!value || typeof value !== 'object') return '';
  const person = value as Record<string, unknown>;
  const looks = [said(person.clothes, 160), said(person.head, 80)].filter(Boolean).join(', ');
  const carrying = said(person.carrying, 120);
  const rest = [looks, carrying ? `${CARRYING[language] ?? CARRYING.en}: ${carrying}` : '', said(person.doing, 160)].filter(Boolean).join('; ');
  const who = said(person.who, 60);
  return who && rest ? `${who}: ${rest}` : who || rest;
}

function parseAnswer(result: AskResult, language: string): Omit<EventDescription, 'model' | 'at'> | undefined {
  let value = result.json as Record<string, unknown> | undefined;
  if (!value && result.text) {
    try {
      value = JSON.parse(result.text.replace(/^```(?:json)?\s*|\s*```$/g, '')) as typeof value;
    } catch {
      value = { title: result.text.split('\n')[0]?.slice(0, 60), description: result.text };
    }
  }
  const title = typeof value?.title === 'string' ? value.title.trim() : '';
  const description = typeof value?.description === 'string' ? value.description.trim() : '';
  if (!title && !description) return undefined;
  const list = (items: unknown, most: number, line: (item: unknown) => string) =>
    [...new Set((Array.isArray(items) ? items : []).map(line).filter(Boolean))].slice(0, most);
  const people = list(value?.people, 6, (person) => personLine(person, language));
  const things = list(value?.things, 8, (thing) => said(thing, 160));
  return {
    title: title || description.split(/[.!?]/)[0].slice(0, 60),
    description: description || title,
    ...(people.length ? { people } : {}),
    ...(things.length ? { things } : {}),
    tags: list(value?.tags, 12, (tag) => said(tag, 60)),
  };
}
