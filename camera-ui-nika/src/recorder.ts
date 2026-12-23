// i18n-skip-file: the descriptions below are read by NIKA's model, not shown in the interface.
/**
 * The recorder (VION's docs/VION_HOME.md): NIKA asks what the cameras saw, switches the guard, records by hand, quiets
 * notifications and runs automations. VION does each with the tool its own assistant uses, and keeps it in its log of
 * changes.
 *
 * The administrator ticks what she may do (`optIn`: off until ticked). What makes the home less watched — the guard
 * off, notifications quiet, an automation that may open a door — waits for an answer on the phone (`grant`), and the
 * guard goes off only that way, whatever the setting of permissions says (`always`): a voice at the window proves
 * nothing about who speaks.
 */
import { str } from './protocol.js';
import { texts } from './texts.js';

import type { CommandSpec } from './commands.js';
import type { CallResult } from './link.js';
import type { Lang } from './texts.js';

/** What the plugin asks the core for (the server's nika/recorder.ts). */
export interface RecorderRequest {
  action: 'ask' | 'guard' | 'guard_on' | 'guard_off' | 'record' | 'quiet' | 'automations' | 'run';
  args?: Record<string, unknown>;
  language?: string;
  timezone?: string;
  /** only look whether it can be done; the answer names the camera or the automation as VION does */
  check?: boolean;
}

export type RecorderAnswer = { ok: true; data: unknown; text?: string } | { ok: false; code: string; message: string };

/** The core's recorder; undefined on a VION server from before it. */
export type RecorderPort = (request: RecorderRequest) => Promise<RecorderAnswer | undefined>;

const CAMERA = { type: 'string', description: 'The name of a camera in VION, or a part of it no other camera has. When it fits none, the answer lists the names.' };

export const RECORDER_COMMANDS: CommandSpec[] = [
  {
    name: 'recorder_ask',
    description:
      'Ask VION, the video recorder of the home, in words: what the cameras saw, who came and when, what is on a camera now, where a thing went, ' +
      'whether everything records and works. VION looks into its cameras and archive itself and answers in one to three sentences; it takes 5 to 60 ' +
      'seconds. It only reads. Pass the whole question with the place and the time ("Кто подходил к калитке сегодня после обеда?").',
    parameters: { type: 'object', properties: { question: { type: 'string', maxLength: 1000 } }, required: ['question'], additionalProperties: false },
    grant: false,
  },
  {
    name: 'recorder_guard',
    description: 'Whether the home is under guard in VION now, in which mode, and whether an alarm is on.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    grant: false,
  },
  {
    name: 'recorder_automations',
    description: 'The names of the automations of VION, to know what recorder_run can start.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    grant: false,
  },
  {
    name: 'recorder_guard_on',
    description:
      'Put the home under guard in VION: away — nobody at home (default), stay — people are at home, night. For «поставь дом на охрану», «мы уходим». ' +
      'Say what it answers: the guard may start in a minute, or a door may be open.',
    parameters: { type: 'object', properties: { mode: { type: 'string', enum: ['away', 'stay', 'night'] } }, additionalProperties: false },
    grant: false,
    optIn: true,
  },
  {
    name: 'recorder_guard_off',
    description: 'Take the home off guard in VION. VION always asks the owner to confirm on the phone; say that you asked, not that the guard is off.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    grant: true,
    optIn: true,
    always: true,
  },
  {
    name: 'recorder_record',
    description: 'Record a camera from now for some minutes, for a camera that does not record all the time. For «запиши двор на десять минут».',
    parameters: {
      type: 'object',
      properties: { camera: CAMERA, minutes: { type: 'integer', minimum: 1, maximum: 120, description: 'Default 5.' } },
      required: ['camera'],
      additionalProperties: false,
    },
    grant: false,
    optIn: true,
  },
  {
    name: 'recorder_quiet',
    description:
      'Stop the notifications of a camera, or of all of them, for some minutes; VION turns them on again by itself, urgent ones still come. `on: true` ' +
      'turns them on now. For «не присылай с улицы два часа». VION may first ask to confirm on the phone; say what it answers.',
    parameters: {
      type: 'object',
      properties: {
        camera: { ...CAMERA, description: `${CAMERA.description} Omit for all cameras.` },
        minutes: { type: 'integer', minimum: 1, maximum: 1440, description: 'Default 60.' },
        on: { type: 'boolean', description: 'true: turn the notifications on again now.' },
      },
      additionalProperties: false,
    },
    grant: true,
    optIn: true,
  },
  {
    name: 'recorder_run',
    description:
      'Run an automation of VION now, by its name (recorder_automations lists them). Only when it was asked for. VION may first ask to confirm on the ' +
      'phone; say what it answers.',
    parameters: { type: 'object', properties: { automation: { type: 'string' } }, required: ['automation'], additionalProperties: false },
    grant: true,
    optIn: true,
  },
];

const ACTION: Record<string, RecorderRequest['action']> = {
  recorder_ask: 'ask',
  recorder_guard: 'guard',
  recorder_automations: 'automations',
  recorder_guard_on: 'guard_on',
  recorder_guard_off: 'guard_off',
  recorder_record: 'record',
  recorder_quiet: 'quiet',
  recorder_run: 'run',
};

export function isRecorderCommand(name: string): boolean {
  return Object.hasOwn(ACTION, name);
}

/** The arguments as they go to VION, which checks them whole; here what a person must be able to read before they allow it. */
export function recorderArgs(name: string, args: Record<string, unknown>, lang: Lang): { args: Record<string, unknown> } | { error: string } {
  const t = texts(lang);
  const minutes = args.minutes === undefined || args.minutes === null ? undefined : Math.round(Number(args.minutes));
  const camera = str(args.camera).trim();
  switch (name) {
    case 'recorder_ask': {
      const question = str(args.question).trim();
      return question ? { args: { question } } : { error: t.questionRequired };
    }
    case 'recorder_guard_on':
      return { args: str(args.mode).trim() ? { mode: str(args.mode).trim() } : {} };
    case 'recorder_record':
      if (!camera) return { error: t.cameraRequired };
      if (minutes !== undefined && !(minutes >= 1 && minutes <= 120)) return { error: t.upToMinutes(120) };
      return { args: { camera, ...(minutes ? { minutes } : {}) } };
    case 'recorder_quiet':
      if (args.on === true) return { args: { ...(camera ? { camera } : {}), on: true } };
      if (minutes !== undefined && !(minutes >= 1 && minutes <= 1440)) return { error: t.upToMinutes(1440) };
      return { args: { ...(camera ? { camera } : {}), minutes: minutes ?? 60 } };
    case 'recorder_run': {
      const automation = str(args.automation).trim();
      return automation ? { args: { automation } } : { error: t.automationRequired };
    }
    default:
      return { args: {} };
  }
}

/** What a command that waits for an answer does, for NIKA to say and the person to read before they allow it. */
export function recorderSummary(name: string, args: Record<string, unknown>, lang: Lang): string {
  const t = texts(lang);
  if (name === 'recorder_guard_off') return t.guardOff;
  if (name === 'recorder_run') return t.runAutomation(str(args.automation));
  if (name === 'recorder_quiet') return args.on === true ? t.loud(str(args.camera)) : t.quiet(str(args.camera), Number(args.minutes));
  return name;
}

/**
 * What is about to wait for a person, looked at by VION first: «складе» becomes the camera «Склад», and an automation
 * VION does not have is refused at once — nobody is asked to allow what cannot be done.
 */
export async function checkRecorder(
  port: RecorderPort | undefined,
  name: string,
  args: Record<string, unknown>,
  lang: Lang,
): Promise<{ args: Record<string, unknown> } | { error: string; code: string }> {
  const answer = await port?.({ action: ACTION[name], args, language: lang, check: true });
  if (!answer) return { error: texts(lang).recorderOld, code: 'unavailable' };
  if (!answer.ok) return { error: answer.message, code: answer.code };
  return { args: (answer.data as { args?: Record<string, unknown> } | undefined)?.args ?? args };
}

export async function runRecorder(port: RecorderPort | undefined, name: string, args: Record<string, unknown>, lang: Lang, timezone?: string): Promise<CallResult> {
  const t = texts(lang);
  const answer = await port?.({ action: ACTION[name], args, language: lang, ...(timezone ? { timezone } : {}) });
  if (!answer) return { ok: false, code: 'unavailable', error: t.recorderOld };
  if (!answer.ok) return { ok: false, code: answer.code, error: answer.message };
  return { ok: true, ...(answer.text ? { text: answer.text } : {}), data: answer.data };
}
