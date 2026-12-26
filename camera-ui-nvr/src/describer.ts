// Event descriptions by the assistant model (any provider the admin configured: an OpenAI-compatible
// gateway, Ollama, OpenRouter…). Only ended events with objects are described, one at a time and
// within an hourly budget, so a busy camera never floods the model. The text is indexed for
// full-text search (hybrid with the CLIP vectors) and can be sent as a "smart" notification.
//
// How the model is asked was measured (2026-12-23, eight recordings of the MEVA set, Qwen3.5-0.8B in llama-server, what
// it said of 16 people against what is in the pictures):
// - examples in the instructions came back as what was seen: «чёрная куртка с коробкой» of ours was in 6 descriptions
//   of 8, and there was no box in any. No example of an answer is written here;
// - a local server uses the schema to hold the answer to its form and never shows it to the model: fields told of in
//   the schema alone were filled in at random (5% right), told in the text 80%;
// - six pictures at once were mixed up; each person asked of alone, by their own picture, were not;
// - a list of an answer did not end («человек», «человек», …) until the time was out: lists are asked for as one line.
// i18n-skip-file: the texts below are read by the model, not shown in the interface.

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
  /** `one`: somebody (something) close up, called by `who` in the facts; the others show the whole of it */
  pictures: { data: Uint8Array; shows?: string; one?: { who: string; label: string } }[];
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
    /** whose pictures these are: the core decides by the camera which model may see them (its «Приватность») */
    cameraId: string;
    /** what the journal of the requests files it under */
    purpose: 'event';
  }): Promise<AskResult>;
  access(): Promise<{
    allowed: boolean;
    model: string | null;
    vision: boolean | null;
    language: string | null;
    /** the cameras whose pictures no model here may see now; an older core says none and refuses none */
    keptCameras?: string[];
  }>;
  pictures(event: RecordedEvent): Promise<EventPictures>;
  cameraName(cameraId: string): string;
  settings(): DescribeSettings;
  /** Stores the description on the event and tells the UI. */
  save(eventId: string, description: EventDescription): void;
  notify(event: RecordedEvent, description: EventDescription, picture: Uint8Array | undefined): Promise<void>;
  /** The events waiting for the model now: kept, so that a restart does not leave them without a description. */
  waiting?(eventIds: string[]): void;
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

export const QUEUE_LIMIT = 50;
/** An event over for longer than this when a restart brings it back is described without a notice. */
const OLD_NEWS_MS = 15 * 60_000;
/** An answer of the model waited for at most, its turn among the others included. */
const ASK_MS = 90_000;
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

/** The fields of an answer, each with what belongs in it; told to the model in the text, held to by the schema. */
type Fields = Record<string, string>;

const PERSON: Fields = {
  who: 'мужчина, женщина, ребёнок или человек',
  top: 'верхняя одежда: цвет и что это',
  bottom: 'одежда ниже пояса: цвет и что это',
  head: 'головной убор и его цвет; если его нет — волосы',
  carrying: 'какой предмет держит, несёт или везёт; если никакого — «ничего»',
  doing: 'что делает, одним-двумя словами',
};
// what a car does is told by the tracking: by one picture of it a model said «стоит» of every one
const VEHICLE: Fields = {
  kind: 'вид: легковая машина, внедорожник, минивэн, фургон, пикап, грузовик, автобус, мотоцикл или велосипед',
  colour: 'цвет',
};
const ANIMAL: Fields = { kind: 'вид: собака, кошка, птица или какое это животное', colour: 'цвет', doing: 'что делает, одним-двумя словами' };
/** A class of a module («велосипед», «огнетушитель»): called what the detector took it for. */
const THING: Fields = { kind: 'что это', colour: 'цвет' };
const CLOSE_UPS: Record<string, { ask: string; fields: Fields }> = {
  person: { ask: 'Опиши человека в центре картинки.', fields: PERSON },
  vehicle: { ask: 'Опиши транспорт в центре картинки.', fields: VEHICLE },
  animal: { ask: 'Опиши животное в центре картинки.', fields: ANIMAL },
};
const SCENE: Fields = {
  description: 'что произошло от начала до конца, 1–3 предложения',
  things: 'заметные предметы, машины и животные с цветом, через запятую; людей здесь не называй',
  tags: 'от 3 до 8 слов для поиска в начальной форме, через запятую',
  title: 'заголовок до 6 слов: кто и что делает',
};
/** An event with no close-ups: its people are told in the same answer. */
const PEOPLE = 'каждый человек с новой строки: кто, цвет и вид одежды, головной убор, что несёт, что делает; если людей нет — «нет»';

const formOf = (fields: Fields) => ['Ответь одним JSON с такими полями:', ...Object.entries(fields).map(([name, about]) => `${name}: ${about}`)].join('\n');

/** The same fields as a schema; nothing in it a provider may refuse (a length, a count). */
function schemaOf(fields: Fields): Record<string, unknown> {
  const properties = Object.fromEntries(Object.entries(fields).map(([name, description]) => [name, { type: 'string', description }]));
  return { type: 'object', properties, required: Object.keys(fields), additionalProperties: false };
}

const NIGHT = 'Съёмка ночная, без цвета: цвета не называй, пиши «тёмная», «светлая».';

const answerIn = (language: string) => (language === 'ru' ? 'по-русски' : `на языке «${language}»`);

const closeSystem = (language: string) =>
  `Ты смотришь на кадр с камеры видеонаблюдения. Отвечай ${answerIn(language)}, коротко, только то, что видно на картинке.`;

function sceneSystem(language: string): string {
  return [
    `Ты описываешь событие с камеры видеонаблюдения для хозяина. Отвечай ${answerIn(language)}, только то, что видно, без догадок о намерениях.`,
    'Кадры идут по времени: сравни первый с последним и скажи, кто пришёл или ушёл, что взял, принёс или оставил.',
    'Людей называй по приметам, а не по номерам. Предмет, который не узнаёшь, опиши: размер, форма, цвет.',
    'Не пиши о качестве съёмки, времени и номерах кадров.',
  ].join('\n');
}

export class EventDescriber {
  private readonly queue: RecordedEvent[] = [];
  private running = false;
  private readonly recent: number[] = [];
  private stopped = false;
  /** The "not allowed" warning was given; said again only after the permission came and went. */
  private deniedWarned = false;
  /** The cameras whose frames are kept from the model, as said in the log: once, not with every event. */
  private keptSaid = new Set<string>();
  /** The event the model is asked about now. */
  private current: string | undefined;
  /** Brought back by a restart (resume): tried once, not with every start. */
  private readonly resumed = new Set<string>();
  /** What `waiting` was told last. */
  private kept = '';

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
    this.keepWaiting();
    void this.drain();
  }

  /** What a restart cut or left waiting: described as any other event, once. */
  public resume(events: RecordedEvent[]): void {
    for (const event of events) {
      this.resumed.add(event.id);
      this.offer(event);
    }
  }

  /** The events the model is asked about or that wait for it, without those a restart brought back. */
  public waiting(): string[] {
    return [...(this.current ? [this.current] : []), ...this.queue.map((event) => event.id)].filter((id) => !this.resumed.has(id));
  }

  private keepWaiting(): void {
    if (this.stopped) return;
    const ids = this.waiting();
    if (ids.join() === this.kept) return;
    this.kept = ids.join();
    this.deps.waiting?.(ids);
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
        this.current = event.id;
        await this.describe(event, true).catch((error: unknown) => this.deps.log('warn', `AI description failed: ${(error as Error).message}`));
        this.current = undefined;
        this.keepWaiting();
      }
    } finally {
      this.running = false;
      this.keepWaiting();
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
    // before the recording is decoded for it. One asked for by hand goes on: the refusal and its reason are what the
    // person looks for in the journal of the requests
    const kept = new Set(access.keptCameras ?? []);
    this.keptSaid = new Set([...this.keptSaid].filter((id) => kept.has(id)));
    if (budgeted && kept.has(event.cameraId)) {
      if (!this.keptSaid.has(event.cameraId))
        this.deps.log('log', `AI descriptions: the frames of ${this.deps.cameraName(event.cameraId)} are not shown to the model (camera settings, «Приватность»)`);
      this.keptSaid.add(event.cameraId);
      return undefined;
    }
    const { pictures, facts = [], night, card } = await this.deps.pictures(event);
    if (!pictures.length) return undefined;
    const language = access.language ?? 'ru';
    // counted here, where the model is really called: an event without permission or pictures must not use the limit up
    if (budgeted) this.recent.push(Date.now());
    const seen = await this.lookAtEach(event.cameraId, pictures, language, night === true);
    if (!seen) return undefined;
    const whole = pictures.filter((picture) => !picture.one);
    const fields: Fields = seen.some((one) => one.label === 'person') ? SCENE : { people: PEOPLE, ...SCENE };
    const when = new Date(event.startTime);
    const names = namesOf(event);
    const answers = answersOf(event);
    const told = facts.filter((fact) => !seen.some((one) => fact.startsWith(`${one.who}: `)));
    const prompt = [
      `Камера: ${this.deps.cameraName(event.cameraId)} (это её имя, а не описание места)`,
      `Время: ${when.toLocaleString('ru-RU')}`,
      `Детектор увидел: ${[...new Set(labelsOf(event))].map((l) => LABELS_RU[l] ?? l).join(', ') || '—'}`,
      names.length ? `Распознано: ${names.join(', ')}` : '',
      answers.length ? `Ответы модулей: ${answers.join('; ')}` : '',
      told.length ? `Слежение камеры: ${told.join('; ')}` : '',
      // without their numbers: «человек 1» of the list came back as the title of the event
      ...(seen.length ? ['Кого и что видно:'] : []),
      ...seen.map((one) => {
        const fact = facts.find((line) => line.startsWith(`${one.who}: `))?.slice(one.who.length + 2);
        return `- ${one.line}${fact ? ` (${fact})` : ''}`;
      }),
      night ? NIGHT : '',
      ...(whole.some((picture) => picture.shows)
        ? ['Кадры по порядку:', ...whole.map((picture, i) => `${i + 1} — ${picture.shows ?? 'кадр события'}`)]
        : [`Кадров: ${whole.length}`]),
      formOf(fields),
    ]
      .filter(Boolean)
      .join('\n');
    const result = await this.ask(event.cameraId, sceneSystem(language), prompt, whole.length ? whole : pictures, fields);
    if (!result.ok) this.deps.log('warn', `AI description of event ${event.id}: ${result.reason ?? 'error'} ${result.message ?? ''}`.trim());
    // the people were seen and only the last answer failed: what is known of them is still a description to find it by
    const parsed = composed(result.ok ? parseAnswer(result, language) : undefined, seen);
    if (!parsed) return undefined;
    const description: EventDescription = { ...parsed, model: access.model ?? undefined, at: Date.now() };
    this.index(event, description);
    this.deps.save(event.id, description);
    const oldNews = this.resumed.has(event.id) && Date.now() - (event.endTime ?? event.startTime) > OLD_NEWS_MS;
    if (this.deps.settings().notify && !oldNews) await this.deps.notify(event, description, card ?? pictures[0].data).catch(() => undefined);
    return description;
  }

  private ask(cameraId: string, system: string, prompt: string, pictures: { data: Uint8Array }[], fields: Fields): Promise<AskResult> {
    return this.deps.ask({
      cameraId,
      purpose: 'event',
      system,
      prompt,
      images: pictures.map(({ data }) => ({ data, mimeType: 'image/jpeg' })),
      outputSchema: schemaOf(fields),
      timeoutMs: ASK_MS,
    });
  }

  /**
   * Everybody shown close up, each asked of alone. A picture the model answered badly is left out; undefined: the model
   * does not answer at all, and asking it of the others would only hold the queue.
   */
  private async lookAtEach(cameraId: string, pictures: EventPictures['pictures'], language: string, night: boolean): Promise<Seen[] | undefined> {
    const seen: Seen[] = [];
    for (const picture of pictures) {
      const { one } = picture;
      if (!one) continue;
      const person = one.label === 'person';
      const { ask, fields } = CLOSE_UPS[one.label] ?? { ask: `Опиши, что в центре картинки. Детектор принял это за «${one.label}».`, fields: THING };
      const asked = [ask, night ? NIGHT : '', formOf(fields)].filter(Boolean).join('\n');
      const result = await this.ask(cameraId, closeSystem(language), asked, [picture], fields);
      if (!result.ok) {
        this.deps.log('warn', `AI description, ${one.who}: ${result.reason ?? 'error'} ${result.message ?? ''}`.trim());
        if (result.reason && result.reason !== 'error') return undefined;
        continue;
      }
      const answer = jsonOf(result);
      const line = person ? personLine(answer, language) : thingLine(answer);
      if (line) seen.push({ who: one.who, label: one.label, line, doing: said(answer?.doing, 160), noun: said(person ? answer?.who : answer?.kind, 60) });
    }
    return seen;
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
  '^\\[?(?:[-—–.…]*|н/?д|нет|не указан[оаы]?|ничего(?: нет)?|пусто|не вид(?:но|ен|на)|неизвестно|none|nothing|no|n/?a|not visible|unknown|empty|null|' +
  'nichts|keine?|nicht sichtbar|unbekannt)\\]?\\.?$',
  'i',
);
const CARRYING: Record<string, string> = { ru: 'несёт', en: 'carrying', de: 'trägt' };

const said = (value: unknown, most: number): string => {
  const line = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  return NOTHING.test(line) ? '' : line.slice(0, most);
};

/** One of those shown close up, by the model's own answer about them. */
interface Seen {
  who: string;
  label: string;
  line: string;
  noun: string;
  doing: string;
}

/** A person as one line: «мужчина: чёрная куртка, синие джинсы, серая шапка; несёт: ватрушка; входит в подъезд». */
function personLine(value: unknown, language: string): string {
  if (typeof value === 'string') return said(value, 300);
  if (!value || typeof value !== 'object') return '';
  const person = value as Record<string, unknown>;
  const looks = [said(person.clothes, 160), said(person.top, 100), said(person.bottom, 100), said(person.head, 80)].filter(Boolean).join(', ');
  const carrying = said(person.carrying, 120);
  const rest = [looks, carrying ? `${CARRYING[language] ?? CARRYING.en}: ${carrying}` : '', said(person.doing, 160)].filter(Boolean).join('; ');
  const who = said(person.who, 60);
  return who && rest ? `${who}: ${rest}` : who || rest;
}

/** «внедорожник, чёрный»: a model rarely puts the colour into the gender of the word, and both are found by either form. */
const thingLine = (value: Record<string, unknown> | undefined) => [said(value?.kind, 100), said(value?.colour, 60), said(value?.doing, 80)].filter(Boolean).join(', ');

/** One seen close up is told by their own line, a small model tells them again as a thing: «человек 1 (тёмная куртка)». */
const SOMEBODY = new RegExp(
  '^(?:люди|человек|мужчина|женщина|девушка|парень|реб[её]нок|транспорт|people|persons?|man|woman|child|vehicles?|mensch(?:en)?|personen|mann|frau|kind)' +
  '(?:\\s*\\d+)?(?:$|\\s*[(—:-])',
  'i',
);

const TITLE_MAX = 90;
/** Cut at a word: a title is a line of a notification. */
const shorter = (line: string, most: number) => (line.length <= most ? line : `${line.slice(0, most).replace(/[\s,;:—-]+\S*$/, '')}…`);

/** The parts of an answer given in one line, or as the list an older model answers with. */
function partsOf(value: unknown, by: RegExp): unknown[] {
  if (typeof value === 'string') return value.split(by);
  return Array.isArray(value) ? value : [];
}

/** The answer as an object; a model without structured answers gives it as a text with a JSON in it. */
function jsonOf(result: AskResult): Record<string, unknown> | undefined {
  if (result.json && typeof result.json === 'object') return result.json as Record<string, unknown>;
  try {
    const value: unknown = JSON.parse((result.text ?? '').replace(/^```(?:json)?\s*|\s*```$/g, ''));
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** The answer about the whole with those seen close up put in: their lines are the surer ones. */
function composed(parsed: ReturnType<typeof parseAnswer>, seen: Seen[]): ReturnType<typeof parseAnswer> {
  if (!seen.length) return parsed;
  const people = seen.filter((one) => one.label === 'person').map((one) => one.line);
  const things = [...new Set([...seen.filter((one) => one.label !== 'person').map((one) => one.line), ...(parsed?.things ?? [])])].slice(0, 8);
  const [first] = seen;
  return {
    title: parsed?.title ?? [first.noun, first.doing].filter(Boolean).join(' — ').slice(0, 60),
    description: parsed?.description ?? seen.map((one) => one.line).join('. '),
    ...(people.length ? { people } : parsed?.people ? { people: parsed.people } : {}),
    ...(things.length ? { things } : {}),
    tags: parsed?.tags ?? [],
  };
}

function parseAnswer(result: AskResult, language: string): Omit<EventDescription, 'model' | 'at'> | undefined {
  const value = jsonOf(result) ?? (result.text ? { title: result.text.split('\n')[0]?.slice(0, 60), description: result.text } : undefined);
  const title = typeof value?.title === 'string' ? value.title.trim() : '';
  const description = typeof value?.description === 'string' ? value.description.trim() : '';
  if (!title && !description) return undefined;
  const list = (items: unknown[], most: number, line: (item: unknown) => string) => [...new Set(items.map(line).filter(Boolean))].slice(0, most);
  const people = list(partsOf(value?.people, /\n|;\s/), 6, (person) => personLine(person, language));
  const things = list(partsOf(value?.things, /[,;\n]\s*(?![^(]*\))/), 8, (thing) => said(thing, 160)).filter((thing) => !SOMEBODY.test(thing));
  return {
    title: shorter(title, TITLE_MAX) || shorter(description.split(/[.!?]/)[0], 60),
    description: description || title,
    ...(people.length ? { people } : {}),
    ...(things.length ? { things } : {}),
    tags: list(partsOf(value?.tags, /[,;\n]/), 12, (tag) => said(tag, 60)).filter((tag) => !/\s\d+$/.test(tag)),
  };
}
