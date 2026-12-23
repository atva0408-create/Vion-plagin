// i18n-skip-file: what NIKA says and what the parents read in a notification, in the language NIKA speaks; the
// settings page is translated by i18n/<lang>.json as in every plugin.

export type Lang = 'ru' | 'en' | 'de';

/** The language of NIKA's replies (she says it in her hello); Georgian and others get Russian, NIKA's first one. */
export function langOf(value: string | undefined): Lang {
  const short = (value ?? '').toLowerCase().slice(0, 2);
  return short === 'en' || short === 'de' ? short : 'ru';
}

interface Texts {
  extend(child: string, minutes: number): string;
  skipBreak(child: string): string;
  until(child: string, clock: string): string;
  askTitle: string;
  askBody(nika: string, what: string, speaker?: string): string;
  asked(what: string): string;
  approved(what: string): string;
  declined(what: string): string;
  expired(what: string, minutes: number): string;
  doneTitle: string;
  doneBody(nika: string, what: string, speaker?: string): string;
  commandOff: string;
  unknownCommand(name: string): string;
  noVoice: string;
  noScenario: string;
  done(what: string): string;
  failed(what: string, why: string): string;
  minutesRange: string;
  untilFormat: string;
  untilTooFar: string;
  untilNow: string;
  childRequired: string;
  careWatch(child: string, camera: string): string;
  careChange(task: string): string;
  careOff(task: string): string;
  careRemove(task: string): string;
  careNeeds: string;
  careTaskRequired: string;
  careOld: string;
  /** the visits of the intercom (visits.ts) */
  intercomMissing: string;
  intercomOld: string;
  visitRequired: string;
  timeFormat: string;
  limitRange: string;
  variantChoice: string;
  /** the recorder (recorder.ts) */
  recorderOld: string;
  questionRequired: string;
  cameraRequired: string;
  automationRequired: string;
  upToMinutes(max: number): string;
  guardOff: string;
  runAutomation(name: string): string;
  quiet(camera: string, minutes: number): string;
  loud(camera: string): string;
  /** her model or her voice was asked while no NIKA that serves them is connected */
  modelOffline: string;
}

/** «1 минута», «2 минуты», «5 минут», «21 минута»: NIKA says it, an abbreviation would be read out letter by letter. */
export function ruMinutes(count: number): string {
  const ten = count % 10;
  const hundred = count % 100;
  const word = ten === 1 && hundred !== 11 ? 'минута' : ten >= 2 && ten <= 4 && (hundred < 12 || hundred > 14) ? 'минуты' : 'минут';
  return `${count} ${word}`;
}

const RU: Texts = {
  extend: (child, minutes) => `${child}: ещё ${ruMinutes(minutes)}`,
  skipBreak: (child) => `${child}: без следующего перерыва`,
  until: (child, clock) => `${child}: можно до ${clock}`,
  askTitle: 'NIKA: нужно ваше разрешение',
  askBody: (nika, what, speaker) =>
    `${nika}${speaker ? ` (просит ${speaker})` : ''}: ${what}. Ответьте в VION: Плагины → NIKA → «Ответить на запрос», или в чате ассистента.`,
  asked: (what) => `Попросила разрешения в VION: ${what}. Скажу, когда ответят.`,
  approved: (what) => `Разрешили: ${what}.`,
  declined: (what) => `Не разрешили: ${what}.`,
  expired: (what, minutes) => `Разрешение не пришло за ${minutes} минут: ${what}. Ничего не меняю.`,
  doneTitle: 'NIKA дала разрешение',
  doneBody: (nika, what, speaker) => `${nika}${speaker ? ` (попросил ${speaker})` : ''}: ${what}.`,
  commandOff: 'Эта команда выключена для NIKA в VION.',
  unknownCommand: (name) => `VION не знает команды ${name}.`,
  noVoice: 'Расширение VOICE в VION не установлено или не запущено: экранное время ведёт оно.',
  noScenario: 'В VOICE нет сценария экранного времени для этого ребёнка.',
  done: (what) => `Готово: ${what}.`,
  failed: (what, why) => `Не получилось (${what}): ${why}`,
  minutesRange: 'минуты: от 1 до 240',
  untilFormat: 'время: ЧЧ:ММ, например 23:00',
  untilTooFar: 'не больше 4 часов от текущего времени',
  untilNow: 'это время уже наступило',
  childRequired: 'нужно имя ребёнка',
  careWatch: (child, camera) => `присмотр за ${child} по камере «${camera}»`,
  careChange: (task) => `изменить присмотр «${task}»`,
  careOff: (task) => `выключить присмотр «${task}»`,
  careRemove: (task) => `удалить присмотр «${task}»`,
  careNeeds: 'нужны имя ребёнка и камера',
  careTaskRequired: 'нужно назвать задачу присмотра',
  careOld: 'Этот сервер VION ещё не умеет присмотр: его нужно обновить.',
  intercomMissing: 'Домофон VION не установлен или не запущен: визиты хранит он.',
  intercomOld: 'Домофон VION ещё не отдаёт визиты: его нужно обновить.',
  visitRequired: 'Нужен номер визита.',
  timeFormat: 'Время — в формате ISO 8601 со смещением, например 2026-12-05T15:00:00+03:00.',
  limitRange: 'Визитов — от 1 до 50.',
  variantChoice: 'Вариант файла — full или small.',
  recorderOld: 'Этот сервер VION ещё не принимает команды регистратору: его нужно обновить.',
  questionRequired: 'Нужен вопрос.',
  cameraRequired: 'Нужна камера.',
  automationRequired: 'Нужно название автоматизации.',
  upToMinutes: (max) => `Время от 1 до ${ruMinutes(max)}.`,
  guardOff: 'снять дом с охраны',
  runAutomation: (name) => `запустить автоматизацию «${name}»`,
  quiet: (camera, minutes) => `выключить уведомления ${camera ? `камеры «${camera}»` : 'всех камер'}, время: ${ruMinutes(minutes)}`,
  loud: (camera) => `включить уведомления ${camera ? `камеры «${camera}»` : 'всех камер'}`,
  modelOffline: 'НИКА не подключена или не отдаёт свою модель и голос: VION говорит сам.',
};

const EN: Texts = {
  extend: (child, minutes) => `${child}: ${minutes} more minute${minutes === 1 ? '' : 's'}`,
  skipBreak: (child) => `${child}: no next break`,
  until: (child, clock) => `${child}: allowed until ${clock}`,
  askTitle: 'NIKA: your permission is needed',
  askBody: (nika, what, speaker) =>
    `${nika}${speaker ? ` (asked by ${speaker})` : ''}: ${what}. Answer in VION: Plugins → NIKA → «Answer a request», or in the assistant chat.`,
  asked: (what) => `I asked VION for permission: ${what}. I will tell you when they answer.`,
  approved: (what) => `Allowed: ${what}.`,
  declined: (what) => `Not allowed: ${what}.`,
  expired: (what, minutes) => `No permission came in ${minutes} minutes: ${what}. Nothing changes.`,
  doneTitle: 'NIKA gave a permission',
  doneBody: (nika, what, speaker) => `${nika}${speaker ? ` (asked by ${speaker})` : ''}: ${what}.`,
  commandOff: 'This command is off for NIKA in VION.',
  unknownCommand: (name) => `VION does not know the command ${name}.`,
  noVoice: 'The VOICE extension of VION is not installed or not running: it keeps the screen time.',
  noScenario: 'VOICE has no screen-time scenario for this child.',
  done: (what) => `Done: ${what}.`,
  failed: (what, why) => `It did not work (${what}): ${why}`,
  minutesRange: 'minutes: from 1 to 240',
  untilFormat: 'time: HH:MM, for example 23:00',
  untilTooFar: 'at most 4 hours from now',
  untilNow: 'that time has come already',
  childRequired: 'the name of the child is needed',
  careWatch: (child, camera) => `looking after ${child} with the camera «${camera}»`,
  careChange: (task) => `change the care task «${task}»`,
  careOff: (task) => `switch the care task «${task}» off`,
  careRemove: (task) => `delete the care task «${task}»`,
  careNeeds: 'the name of the child and the camera are needed',
  careTaskRequired: 'the care task must be named',
  careOld: 'This VION server cannot look after yet: it has to be updated.',
  intercomMissing: 'The VION intercom is not installed or not running: it keeps the visits.',
  intercomOld: 'The VION intercom does not give visits yet: it has to be updated.',
  visitRequired: 'The id of a visit is needed.',
  timeFormat: 'A time as ISO 8601 with an offset, e.g. 2026-12-05T15:00:00+03:00.',
  limitRange: 'From 1 to 50 visits.',
  variantChoice: 'The file is full or small.',
  recorderOld: 'This VION server does not take commands for the recorder yet: it has to be updated.',
  questionRequired: 'A question is needed.',
  cameraRequired: 'A camera is needed.',
  automationRequired: 'The name of an automation is needed.',
  upToMinutes: (max) => `The time is from 1 to ${max} minutes.`,
  guardOff: 'take the home off guard',
  runAutomation: (name) => `run the automation «${name}»`,
  quiet: (camera, minutes) => `turn off the notifications of ${camera ? `the camera «${camera}»` : 'all cameras'} for ${minutes} minute${minutes === 1 ? '' : 's'}`,
  loud: (camera) => `turn on the notifications of ${camera ? `the camera «${camera}»` : 'all cameras'}`,
  modelOffline: 'NIKA is not connected or gives no model and voice: VION speaks itself.',
};

const DE: Texts = {
  extend: (child, minutes) => `${child}: noch ${minutes} Minute${minutes === 1 ? '' : 'n'}`,
  skipBreak: (child) => `${child}: ohne nächste Pause`,
  until: (child, clock) => `${child}: erlaubt bis ${clock}`,
  askTitle: 'NIKA: Ihre Erlaubnis wird gebraucht',
  askBody: (nika, what, speaker) =>
    `${nika}${speaker ? ` (gefragt von ${speaker})` : ''}: ${what}. Antworten Sie in VION: Plugins → NIKA → «Anfrage beantworten», oder im Chat des Assistenten.`,
  asked: (what) => `Ich habe VION um Erlaubnis gebeten: ${what}. Ich sage Bescheid, wenn geantwortet wird.`,
  approved: (what) => `Erlaubt: ${what}.`,
  declined: (what) => `Nicht erlaubt: ${what}.`,
  expired: (what, minutes) => `In ${minutes} Minuten kam keine Erlaubnis: ${what}. Es bleibt, wie es ist.`,
  doneTitle: 'NIKA hat etwas erlaubt',
  doneBody: (nika, what, speaker) => `${nika}${speaker ? ` (gefragt von ${speaker})` : ''}: ${what}.`,
  commandOff: 'Dieser Befehl ist für NIKA in VION ausgeschaltet.',
  unknownCommand: (name) => `VION kennt den Befehl ${name} nicht.`,
  noVoice: 'Die Erweiterung VOICE ist in VION nicht installiert oder läuft nicht: sie führt die Bildschirmzeit.',
  noScenario: 'VOICE hat für dieses Kind kein Bildschirmzeit-Szenario.',
  done: (what) => `Erledigt: ${what}.`,
  failed: (what, why) => `Hat nicht geklappt (${what}): ${why}`,
  minutesRange: 'Minuten: von 1 bis 240',
  untilFormat: 'Uhrzeit: HH:MM, zum Beispiel 23:00',
  untilTooFar: 'höchstens 4 Stunden ab jetzt',
  untilNow: 'diese Uhrzeit ist schon vorbei',
  childRequired: 'der Name des Kindes fehlt',
  careWatch: (child, camera) => `Aufsicht über ${child} mit der Kamera «${camera}»`,
  careChange: (task) => `die Aufsicht «${task}» ändern`,
  careOff: (task) => `die Aufsicht «${task}» ausschalten`,
  careRemove: (task) => `die Aufsicht «${task}» löschen`,
  careNeeds: 'der Name des Kindes und die Kamera fehlen',
  careTaskRequired: 'die Aufsichtsaufgabe muss genannt werden',
  careOld: 'Dieser VION-Server kann noch keine Aufsicht: Er muss aktualisiert werden.',
  intercomMissing: 'Die VION-Gegensprechanlage ist nicht installiert oder läuft nicht: Sie bewahrt die Besuche.',
  intercomOld: 'Die VION-Gegensprechanlage gibt noch keine Besuche heraus: Sie muss aktualisiert werden.',
  visitRequired: 'Die Kennung eines Besuchs fehlt.',
  timeFormat: 'Eine Zeit im Format ISO 8601 mit Versatz, z. B. 2026-12-05T15:00:00+03:00.',
  limitRange: 'Von 1 bis 50 Besuche.',
  variantChoice: 'Die Datei ist full oder small.',
  recorderOld: 'Dieser VION-Server nimmt noch keine Befehle für den Rekorder an: Er muss aktualisiert werden.',
  questionRequired: 'Eine Frage fehlt.',
  cameraRequired: 'Eine Kamera fehlt.',
  automationRequired: 'Der Name einer Automatisierung fehlt.',
  upToMinutes: (max) => `Die Zeit reicht von 1 bis ${max} Minuten.`,
  guardOff: 'die Überwachung des Hauses ausschalten',
  runAutomation: (name) => `die Automatisierung «${name}» starten`,
  quiet: (camera, minutes) =>
    `die Benachrichtigungen ${camera ? `der Kamera «${camera}»` : 'aller Kameras'} für ${minutes} Minute${minutes === 1 ? '' : 'n'} ausschalten`,
  loud: (camera) => `die Benachrichtigungen ${camera ? `der Kamera «${camera}»` : 'aller Kameras'} einschalten`,
  modelOffline: 'NIKA ist nicht verbunden oder gibt kein Modell und keine Stimme: VION spricht selbst.',
};

export function texts(lang: Lang): Texts {
  return lang === 'en' ? EN : lang === 'de' ? DE : RU;
}
