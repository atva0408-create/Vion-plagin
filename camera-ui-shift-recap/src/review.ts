// i18n-skip-file: the schema and errors are inputs for the assistant, not UI copy.
import type { AssistantToolContext, AssistantToolResult, AssistantToolSpec } from '@camera.ui/sdk';

const DAY = 86400000;
export const TOOL: AssistantToolSpec = {
  name: 'review_shift',
  adminOnly: true,
  timeoutMs: 240000,
  description: 'For an explicit shift review («обзор смены»), compare the same local hours with the previous day or prepare one silent MP4. ' +
    'Start date and hours must be given. An end earlier than start means the following morning. Never guess cameras, create a schedule or speak. ' +
    'Use compare for statistics only. Only request video or comparison when the administrator asked for it. Report gaps.',
  inputSchema: {
    type: 'object',
    properties: {
      camera: { type: 'string', description: 'Exact camera name or id' },
      also: { type: 'array', items: { type: 'string' }, maxItems: 2 },
      date: { type: 'string', description: 'Local shift start date YYYY-MM-DD' },
      start: { type: 'string', description: 'Local time HH:mm, 24-hour clock' },
      end: { type: 'string', description: 'Local time HH:mm, exclusive' },
      mode: { type: 'string', enum: ['compare', 'video', 'video_and_compare'] },
      seconds: { type: 'integer', minimum: 15, maximum: 120 },
      unusualOnly: { type: 'boolean', description: 'Limit the video to unusual events and alerts.' },
    },
    required: ['camera', 'date', 'start', 'end', 'mode'],
  },
};

export interface Recorder {
  callAssistantTool(name: string, input: Record<string, unknown>, ctx: AssistantToolContext): Promise<AssistantToolResult>;
}

function localEpoch(utc: number, clock: Intl.DateTimeFormat): number {
  const values = Object.fromEntries(clock.formatToParts(utc).map(({ type, value }) => [type, Number(value)]));
  return Date.UTC(values.year, values.month - 1, values.day, values.hour, values.minute);
}

/** Convert a local label only if it represents exactly one instant. DST gaps and repeated
 * times require clarification. Subtracting 24 hours would select the wrong previous shift. */
function instant(label: number, clock: Intl.DateTimeFormat): number {
  const choices = new Set<number>();
  for (const delta of [-DAY, 0, DAY]) {
    const probe = label + delta;
    const candidate = label - (localEpoch(probe, clock) - probe);
    if (localEpoch(candidate, clock) === label) choices.add(candidate);
  }
  if (choices.size !== 1) throw new RangeError();
  return [...choices][0];
}

export function shiftWindow(date: string, start: string, end: string, timezone: string, previous = false) {
  const valid = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
  if (!timezone || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !valid.test(start) || !valid.test(end) || start === end) throw new RangeError();
  const day = Date.parse(date + 'T00:00:00Z');
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== date) throw new RangeError();
  const clock = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const offset = previous ? -DAY : 0;
  const from = instant(Date.parse(date + 'T' + start + ':00Z') + offset, clock);
  const to = instant(Date.parse(date + 'T' + end + ':00Z') + offset + (end < start ? DAY : 0), clock);
  if (from < 0 || from >= to) throw new RangeError();
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString() };
}

function totals(result: AssistantToolResult) {
  const data = result.content as { profiles?: unknown; coverage?: unknown; from?: string; to?: string } | undefined;
  if (!data || !Array.isArray(data.profiles) || !Array.isArray(data.coverage)) return undefined;
  return { from: data.from, to: data.to, profiles: data.profiles, coverage: data.coverage };
}

export class ShiftReview {
  private busy = false;

  constructor(private readonly connect: () => Promise<Recorder | undefined>) {}

  async run(name: string, input: Record<string, unknown>, ctx: AssistantToolContext, duration: number, now = Date.now()): Promise<AssistantToolResult> {
    if (!ctx?.userId?.trim() || (ctx.role !== 'master' && ctx.role !== 'admin')) return { error: 'Administrator account required.' };
    if (name !== TOOL.name || !input || input.__preview !== undefined) return { error: 'Invalid shift request.' };
    const { camera, also = [], mode, date, start, end, seconds = duration, unusualOnly = false } = input;
    if (mode !== 'compare' && mode !== 'video' && mode !== 'video_and_compare') return { error: 'Choose video, compare or video_and_compare.' };
    if (!Array.isArray(also) || also.length > 2 || ![camera, ...also].every((v) => typeof v === 'string' && v.trim() && v.length <= 256))
      return { error: 'Specify one to three cameras by name or id.' };
    const names = [camera as string, ...also as string[]].map((v) => v.trim());
    if (new Set(names.map((s) => s.toLowerCase())).size !== names.length) return { error: 'Do not repeat a camera.' };
    if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 15 || seconds > 120 || typeof unusualOnly !== 'boolean')
      return { error: 'Choose 15 to 120 seconds and a boolean unusualOnly.' };
    if (typeof date !== 'string' || typeof start !== 'string' || typeof end !== 'string') return { error: 'Specify a start date and both local times.' };
    let current, previous;
    try {
      current = shiftWindow(date, start, end, ctx.timezone);
      if (mode !== 'video') previous = shiftWindow(date, start, end, ctx.timezone, true);
    } catch {
      return { error: 'Invalid or ambiguous local date, time or timezone. Check both shift boundaries and daylight saving time.' };
    }
    if (Date.parse(current.to) > now) return { error: 'Wait until the shift has finished or give an earlier end.' };
    if (this.busy) return { error: 'A shift review is already running. Retry later.' };
    this.busy = true;
    try {
      const recorder = await this.connect();
      if (!recorder) return { error: 'VION NVR is unavailable. Check the installed recorder.' };
      const scope = { camera: names[0], also: names.slice(1) };
      const present = mode === 'compare'
        ? await recorder.callAssistantTool('unusual_events', { ...scope, ...current }, ctx)
        : await recorder.callAssistantTool('smart_recap', { ...scope, ...current, seconds: Math.min(duration, seconds), unusualOnly }, ctx);
      if (present.error || !previous) return present;
      // Do not lose a successful movie or generate a second one if the older window is unavailable.
      const prior = await recorder.callAssistantTool('unusual_events', { ...scope, ...previous }, ctx).catch(() => undefined);
      const baseline = prior && !prior.error ? totals(prior) : undefined;
      return {
        ...present,
        content: {
          current: present.content,
          comparison: baseline ?? { ...previous, unavailable: true },
          guidance: 'Compare per-camera reviewed, unusualCount and alerts. Mention unrecordedSeconds, partial results and short baselines. ' +
            'Do not treat gaps as zero activity or infer cause. Only link the actual video returned for the requested shift.',
        },
      };
    } catch {
      return { error: 'Recorder did not complete the request. Check the connection and the recorder version.' };
    } finally {
      this.busy = false;
    }
  }
}
