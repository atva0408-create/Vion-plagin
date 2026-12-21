// i18n-skip-file: the schema and errors are inputs for the assistant, not UI copy.
import type { AssistantToolContext, AssistantToolResult, AssistantToolSpec } from '@camera.ui/sdk';

const DAY = 86400000;
export const TOOL: AssistantToolSpec = {
  name: 'review_shift',
  adminOnly: true,
  timeoutMs: 240000,
  description: 'For an explicit shift review («обзор смены»), compare the same local hours with the previous day or prepare one silent MP4. ' +
    'Start date and hours must be given. An end earlier than start means the following morning. Never guess cameras, create a schedule or speak. ' +
    'Use compare for statistics only. Only request video or comparison when the administrator asked for it. Report gaps. ' +
    'When video.downloadAttached is true, the MP4 button is already in chat. Never write a URL.',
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

type ShiftWindow = ReturnType<typeof shiftWindow>;

function totals(result: AssistantToolResult, expected: ShiftWindow, count: number) {
  const data = result.content as { profiles?: unknown; coverage?: unknown; from?: string; to?: string } | undefined;
  if (result.error || data?.from !== expected.from || data.to !== expected.to) return;
  const { profiles, coverage } = data;
  if (!Array.isArray(profiles) || !Array.isArray(coverage) || profiles.length !== count || coverage.length !== count) return;
  const names = new Set(profiles.map((row) => row?.camera));
  const recorded = new Set(coverage.map((row) => row?.camera));
  if (names.size !== count || recorded.size !== count) return;
  for (const name of names) if (typeof name !== 'string' || !name.trim() || !recorded.has(name)) return;
  return { names, summary: { ...expected, profiles, coverage } };
}

// Failure to resolve the previous local time (DST) or a recorder disconnect must not
// discard a successful current result. Never retry the movie to get a comparison.
async function comparePrevious(
  recorder: Recorder, scope: { camera: string; also: string[] }, ctx: AssistantToolContext,
  present: AssistantToolResult, current: ShiftWindow, date: string, start: string, end: string,
) {
  let previous;
  try {
    previous = shiftWindow(date, start, end, ctx.timezone, true);
  } catch {
    return { unavailable: true, reason: 'invalid_local_time' };
  }
  const unavailable = { ...previous, unavailable: true };
  const count = 1 + scope.also.length;
  const actual = totals(present, current, count);
  if (!actual) return unavailable;
  try {
    const result = await recorder.callAssistantTool('unusual_events', { ...scope, ...previous }, ctx);
    const prior = totals(result, previous, count);
    if (!prior || [...actual.names].some((name) => !prior.names.has(name))) return unavailable;
    return prior.summary;
  } catch {
    return unavailable;
  }
}

// The server sends references to the chat separately. Tell the model what the user
// can click, but never include the private download URL or ID in the model content.
function withDelivery(result: AssistantToolResult): AssistantToolResult {
  const data = result.content as { video?: { created?: boolean } } | undefined;
  if (result.error || typeof data?.video?.created !== 'boolean') return result;
  // Match emitReferences in the server, including its limit and local URL allowlist.
  const downloadAttached = data.video.created && !!result.references?.slice(0, 12).some((ref) =>
    ref?.kind === 'download' && typeof ref.id === 'string' && /^\/api\/download\/[0-9a-f-]+$/i.test(ref.url ?? ''),
  );
  const delivery = downloadAttached
    ? 'VION has attached the silent MP4 as a download button under this answer. Tell the user to click it. ' +
    'The URL is intentionally hidden from you. Do not write a link or repeat the export.'
    : data.video.created
      ? 'The recorder created a file but no download button was supplied. Do not invent a link.'
      : 'No video was created. Do not promise a file or a link.';
  return { ...result, content: { ...data, video: { ...data.video, downloadAttached, delivery } } };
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
    let current;
    try {
      current = shiftWindow(date, start, end, ctx.timezone);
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
        : withDelivery(await recorder.callAssistantTool('smart_recap', { ...scope, ...current, seconds: Math.min(duration, seconds), unusualOnly }, ctx));
      if (present.error || mode === 'video') return present;
      const comparison = await comparePrevious(recorder, scope, ctx, present, current, date, start, end);
      return {
        ...present,
        content: {
          current: present.content,
          comparison,
          guidance: 'Compare per-camera reviewed, unusualCount and alerts. Mention unrecordedSeconds, partial results and short baselines. ' +
            'If comparison.unavailable is true, report only the current shift and say no comparison is available. ' +
            'Do not treat gaps as zero activity or infer cause. For video, follow current.video.delivery and never write a URL.',
        },
      };
    } catch {
      return { error: 'Recorder did not complete the request. Check the connection and the recorder version.' };
    } finally {
      this.busy = false;
    }
  }
}
