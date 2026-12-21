// One local, opt-in schedule for the recorder. No model calls, notifications, or persistent download tokens.
// i18n-skip-file: the JSON responses below are for the assistant.
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { dateIn, startOfDay } from './assistant.js';
import type { AssistantToolContext, AssistantToolResult } from '@camera.ui/sdk';
import type { ReviewWindow } from './insights.js';
import type { ArchiveCoverage } from './insight-tools.js';
import type { Store } from './store.js';

const KEY = 'daily-recap.v1';
const HOUR = 3600000;
const LIFETIME = 26 * HOUR;
const DAILY_FILE = /^daily-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.mp4$/;
const RETRY = [2, 10, 30, 60];
type Camera = ReviewWindow['cameras'][number];

export interface DailySummary {
  selected: { id: string; cameraId: string; at: number; start: number; reasons: string[] }[];
  events: number;
  unusual: number;
  alerts: number;
  incomplete: boolean;
  coverage?: ArchiveCoverage[];
}

interface Plan {
  revision: string;
  ids: string[];
  timezone: string;
  at: string;
  seconds: number;
  unusualOnly: boolean;
}

interface Report extends DailySummary {
  date: string;
  from: number;
  to: number;
  file?: string;
  bytes?: number;
  masks: (string | null)[];
  created: number;
}

interface State {
  plan?: Plan;
  latest?: Report;
  retry?: { date: string; count: number; next: number; reason: string };
  invalidated?: string;
}

interface Host {
  store: Pick<Store, 'meta' | 'setMeta'>;
  root: string;
  cameras: () => Camera[];
  mask: (id: string) => string | undefined;
  busy: () => boolean;
  render: (query: ReviewWindow, seconds: number, path: string, current: () => boolean) => Promise<DailySummary | 'busy'>;
  download: (path: string, filename: string, ttlMs: number) => Promise<{ token: string; url: string }>;
  warn: (message: string) => void;
}

export function previousDay(now: number, timezone: string) {
  const today = dateIn(now, timezone);
  const to = startOfDay(today, timezone);
  const date = dateIn(to - 1, timezone);
  return { date, from: startOfDay(date, timezone), to };
}

function wallClock(now: number, timezone: string) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }).formatToParts(now);
  return parts.find((p) => p.type === 'hour')!.value + ':' + parts.find((p) => p.type === 'minute')!.value;
}

export class DailyRecaps {
  private timer?: NodeJS.Timeout;
  private running = false;
  private closed = false;
  private changes = 0;

  constructor(private readonly host: Host) {}

  private read(): State {
    return JSON.parse(this.host.store.meta(KEY) ?? '{}') as State;
  }

  private save(state: State) {
    this.host.store.setMeta(KEY, JSON.stringify(state));
  }

  private run = () => void this.tick(Date.now()).catch(() => this.host.warn('Daily recap check failed'));

  start() {
    if (this.timer || this.closed) return;
    this.timer = setInterval(this.run, 60000);
    this.timer.unref?.();
    // An overdue report (especially at 23:59) should not have to wait for the next local day.
    void this.cleanup().catch(() => this.host.warn('Daily recap cleanup failed')).then(this.run);
  }

  stop() {
    this.closed = true;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private async discard(file?: string) {
    if (file && DAILY_FILE.test(file)) await rm(join(this.host.root, file), { force: true });
  }

  private async usable(report: Report): Promise<boolean> {
    if (!report.file || !DAILY_FILE.test(report.file)) return false;
    const info = await lstat(join(this.host.root, report.file)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    // Old reports do not store a byte count. Preserve them until normal rotation.
    return !!info && info.isFile() && info.size > 0 && (report.bytes === undefined || report.bytes === info.size);
  }

  private async cleanup() {
    const files = await readdir(this.host.root).catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return [];
      throw e;
    });
    for (const file of files) {
      if (this.closed || this.running) return;
      if (DAILY_FILE.test(file) && file !== this.read().latest?.file) await this.discard(file);
    }
  }

  private cameras(ids: string[]) {
    const all = this.host.cameras();
    return ids.map((id) => all.find((c) => c.id === id)).filter((c): c is Camera => !!c);
  }

  private masks(ids: string[]) {
    return ids.map((id) => this.host.mask(id) ?? null);
  }

  private valid(plan: Plan, report: Report, now: number) {
    return (
      report.created <= now &&
      now - report.created < LIFETIME &&
      this.cameras(plan.ids).length === plan.ids.length &&
      JSON.stringify(this.masks(plan.ids)) === JSON.stringify(report.masks)
    );
  }

  async invalidate(cameraId: string, from: number, to: number) {
    const state = this.read();
    if (!state.plan?.ids.includes(cameraId)) return;
    this.changes++;
    const report = state.latest;
    if (!report || report.to <= from || report.from >= to) return;
    this.save({ ...state, latest: undefined, invalidated: report.date });
    await this.discard(report.file);
  }

  async tool(name: string, input: Record<string, unknown>, ctx: AssistantToolContext): Promise<AssistantToolResult> {
    if (this.closed || !ctx.userId?.trim() || (ctx.role !== 'admin' && ctx.role !== 'master')) return { error: 'Administrator account required.' };
    const state = this.read();
    const plan = state.plan;
    if (name === 'set_daily_recap') {
      if (typeof input.enabled !== 'boolean') return { error: 'Explicitly enable or disable the daily report.' };
      let next: Plan | undefined;
      if (input.enabled) {
        const { at, seconds = 60, unusualOnly = false } = input;
        if (typeof at !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(at)) return { error: 'Give the local time as HH:mm.' };
        if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 15 || seconds > 120 || typeof unusualOnly !== 'boolean')
          return { error: 'Choose 15-120 seconds and a boolean unusualOnly.' };
        if (!ctx.timezone) return { error: 'Missing time zone.' };
        try {
          wallClock(Date.now(), ctx.timezone);
        } catch {
          return { error: 'Invalid time zone.' };
        }
        if (!Array.isArray(input.cameras) || input.cameras.length < 1 || input.cameras.length > 3) return { error: 'Give one to three cameras.' };
        const ids: string[] = [];
        for (const value of input.cameras) {
          const key = typeof value === 'string' ? value.trim().toLowerCase() : '';
          const matches = this.host.cameras().filter((c) => c.name.toLowerCase() === key || c.id === value);
          if (!key || matches.length !== 1 || ids.includes(matches[0].id)) return { error: 'Use unique exact camera names or ids.' };
          ids.push(matches[0].id);
        }
        next = { revision: randomUUID(), ids, at, seconds, unusualOnly, timezone: ctx.timezone };
      }
      const change = {
        action: name,
        scope: 'recorder administrators',
        enabled: !!next,
        at: next?.at,
        timezone: next?.timezone,
        cameras: next ? this.cameras(next.ids).map((c) => c.name) : [],
        seconds: next?.seconds,
        unusualOnly: next?.unusualOnly,
        replacesPrevious: !!plan,
        removesPreviousMovie: !!state.latest?.file,
      };
      if (input.__preview === true) return { content: { preview: change } };
      this.changes++;
      this.save({ plan: next });
      await this.discard(state.latest?.file);
      if (next && this.timer) this.run();
      return { content: change };
    }
    if (!plan) return { content: { enabled: false } };
    const cameras = this.cameras(plan.ids);
    const status = {
      enabled: true,
      at: plan.at,
      timezone: plan.timezone,
      seconds: plan.seconds,
      unusualOnly: plan.unusualOnly,
      cameras: cameras.map((c) => c.name),
      missingCameras: plan.ids.length - cameras.length,
      running: this.running,
      lastIssue: state.retry?.reason,
      invalidated: state.invalidated,
    };
    const report = state.latest;
    const now = Date.now();
    if (!report || !this.valid(plan, report, now)) return { content: { ...status, reportAvailable: false } };
    const { file, bytes: _bytes, masks: _masks, ...summary } = report;
    if (!file || !DAILY_FILE.test(file)) return { content: { ...status, summary, video: false } };
    const path = join(this.host.root, file);
    const exists = await this.usable(report).catch(() => false);
    if (!exists) return { content: { ...status, summary, video: false, reason: 'Movie missing or incomplete. No download available.' } };
    const label = 'vion-daily-' + report.date + '.mp4';
    const ttlMs = Math.min(3 * HOUR, report.created + LIFETIME - now);
    const available = () => !this.closed && this.read().latest?.file === file && this.valid(plan, report, Date.now());
    if (!available()) return { error: 'Report changed. Ask again.' };
    const { token, url } = await this.host.download(path, label, ttlMs);
    if (!available()) return { error: 'Report changed. Ask again.' };
    if (!token || !/^\/api\/download\/[0-9a-f-]+$/i.test(url))
      return { content: { ...status, summary, video: true, downloadAttached: false, reason: 'No usable download button was supplied.' } };
    return {
      content: { ...status, summary, video: true, downloadAttached: true, expiresAtLatest: new Date(now + ttlMs).toISOString() },
      references: [
        { kind: 'download', id: token, url, label },
        ...report.selected
          .slice(0, 4)
          .map((s) => ({
            kind: 'event' as const,
            id: s.id,
            cameraId: s.cameraId,
            timestamp: s.start,
            label: cameras.find((c) => c.id === s.cameraId)?.name + ' · ' + wallClock(s.at, plan.timezone),
          })),
      ],
    };
  }

  async tick(now: number) {
    if (this.running || this.closed) return;
    this.running = true;
    try {
      await this.check(now);
    } finally {
      this.running = false;
    }
  }

  private async check(now: number) {
    const state = this.read();
    const plan = state.plan;
    if (!plan) return;
    const generation = this.changes;
    const current = () => !this.closed && generation === this.changes;
    if (state.latest && !this.valid(plan, state.latest, now)) {
      const old = state.latest;
      state.latest = undefined;
      this.save(state);
      await this.discard(old.file);
      if (!current()) return;
    }
    if (wallClock(now, plan.timezone) < plan.at) return;
    const range = previousDay(now, plan.timezone);
    if (state.invalidated === range.date) return;
    const retry = state.retry?.date === range.date ? state.retry : undefined;
    if ((retry && retry.next > now) || this.host.busy()) return;
    const failed = (reason: string) => {
      if (!current()) return;
      const count = (retry?.count ?? 0) + 1;
      const delay = RETRY[Math.min(count - 1, RETRY.length - 1)];
      this.save({ ...state, retry: { date: range.date, count, next: now + delay * 60000, reason } });
      if (count === 1) this.host.warn('Daily recap: ' + reason);
    };
    // A previous result with no selected events deliberately has no movie. Only retry
    // a completed export that has since disappeared or been truncated, under the same plan.
    if (state.latest?.date === range.date) {
      if (!state.latest.file) return;
      try {
        if (await this.usable(state.latest)) return;
      } catch {
        failed('Daily movie could not be checked');
        return;
      }
      if (!current() || this.host.busy()) return;
    }
    const cameras = this.cameras(plan.ids);
    if (cameras.length !== plan.ids.length) {
      failed('Camera unavailable');
      return;
    }
    const masks = this.masks(plan.ids);
    const safe = () => current() && this.cameras(plan.ids).length === cameras.length && JSON.stringify(masks) === JSON.stringify(this.masks(plan.ids));
    const file = 'daily-' + randomUUID() + '.mp4';
    const path = join(this.host.root, file);
    let published = false;
    try {
      await mkdir(this.host.root, { recursive: true });
      if (!safe()) return;
      const report = await this.host.render({ ...range, cameras, timezone: plan.timezone, unusualOnly: plan.unusualOnly }, plan.seconds, path, safe);
      if (report === 'busy' || !safe()) return;
      const movie = report.selected.length ? await lstat(path) : undefined;
      if (movie && (!movie.isFile() || !movie.size)) throw new Error('Empty daily movie');
      if (!safe()) return;
      const latest: Report = { ...range, ...report, created: now, masks, file: movie ? file : undefined, bytes: movie?.size };
      this.save({ plan, latest });
      published = !!latest.file;
    } catch {
      failed('Archive review or encoding failed');
      return;
    } finally {
      if (!published) await this.discard(file);
    }
    await this.discard(state.latest?.file);
  }
}
