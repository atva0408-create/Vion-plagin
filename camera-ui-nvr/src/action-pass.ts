// The archive seen by the VION Video service (actions.ts), an event at a time: its pieces are cut out of the recording,
// sent, and their vectors filed (semantic.ts), the newest event first, so what just happened is found first and the
// old recordings fill in behind it. A pass runs beside the recording: one decode at a time, and as long a rest after
// an event as the event took.
// What must hold: a camera whose privacy keeps its pictures from the model is not sent, nor is any while the server
// does not say which those are; an event is looked at once a model; a service that is away loses nothing.

import { ActionService, ActionServiceError, isHomeAddress, PIECES_MAX, planPieces, serviceAddress } from './actions.js';

import type { ActionModel, ActionPiece } from './actions.js';
import type { TextEmbedding } from './semantic.js';
import type { RecordedEvent } from './types.js';
import type { VisitTick } from './visits.js';

/** The cameras whose pictures may not be shown to a model at home and to one outside, as the server tells them. */
export interface KeptFrom {
  home: string[];
  cloud: string[];
}

export interface ActionProgress {
  /** ended events the service has seen, and all there are */
  seen: number;
  all: number;
  /** pieces filed */
  pieces: number;
}

export interface ActionPassDeps {
  settings(): { address: unknown; key: unknown };
  /** undefined: a server that does not know the privacy of cameras for this yet */
  kept(): Promise<KeptFrom | undefined>;
  /** the ended events begun before a time that the model has not seen, newest first */
  unseen(model: string, limit: number, before: number): { id: string; startMs: number; cameraId: string }[];
  event(id: string): RecordedEvent | undefined;
  trace(id: string): VisitTick[];
  /** the piece as a sheet of frames; undefined when there is no recording of it */
  sheet(cameraId: string, piece: ActionPiece): Promise<Uint8Array | undefined>;
  file(event: RecordedEvent, model: string, pieces: { piece: ActionPiece; vector: number[] }[]): void;
  progress(model: string, without: string[]): ActionProgress;
  log(level: 'log' | 'warn' | 'debug', message: string): void;
  now?(): number;
  rest?(ms: number): Promise<void>;
  service?(address: string, key: string): ActionService;
}

/** The recorder writes the file an event ends in for up to a minute more, and its trace a few seconds. */
const SETTLED_MS = 90_000;
/** A pass is this long, the next one begins with the newest events again: those of a day are not left behind an old archive. */
const PASS_MS = 10 * 60_000;
const PAGE = 50;
/** The rest after an event is as long as the event took, this at most. */
const REST_MAX_MS = 10_000;
/** A phrase is not asked of a service that did not answer this recently: a search of the archive would wait for it each time. */
const AWAY_MS = 60_000;
const PHRASES_KEPT = 50;

export type ActionProblem = 'address' | 'insecure' | 'server' | ActionServiceError['reason'];

export class ActionPass {
  private busy = false;
  private stopped = false;
  /** events whose recording could not be read, or no piece of it by the service: passed over until a restart */
  private readonly passed = new Set<string>();
  private problem?: { what: ActionProblem; message: string };
  private model?: ActionModel & { cards: string[] };
  private away?: { until: number; address: string };
  private readonly phrases = new Map<string, TextEmbedding>();

  constructor(private readonly deps: ActionPassDeps) {}

  public stop(): void {
    this.stopped = true;
  }

  /** The service as it is set; undefined when none is. Throws what is wrong with the address. */
  private service(): { client: ActionService; home: boolean } | undefined {
    const { address, key } = this.deps.settings();
    if (typeof address !== 'string' || !address.trim()) return undefined;
    const url = serviceAddress(address);
    if (!url) throw new PassProblem('address', 'the address is not one of a web service');
    const home = isHomeAddress(url);
    if (!home && !url.startsWith('https:'))
      throw new PassProblem('insecure', 'outside the home network only https is used: the key and the pictures would go in the clear');
    const secret = typeof key === 'string' ? key.trim() : '';
    return { client: this.deps.service?.(url, secret) ?? new ActionService(url, secret), home };
  }

  /** The cameras not to be sent to the service. A server that does not say which they are gets none sent. */
  private async without(home: boolean): Promise<string[]> {
    const kept = await this.deps.kept();
    if (!kept) throw new PassProblem('server', 'this version of VION does not say which cameras are private');
    return home ? kept.home : kept.cloud;
  }

  /** The events not seen yet, for PASS_MS at most. Never throws; answers how many were seen. */
  public async run(): Promise<number> {
    if (this.busy || this.stopped) return 0;
    this.busy = true;
    let seen = 0;
    try {
      const service = this.service();
      if (!service) {
        this.problem = undefined;
        this.model = undefined;
        return 0;
      }
      const { client } = service;
      const status = await client.status();
      if (!status.ready) throw new ActionServiceError('busy', 'the service is loading its models');
      this.model = { model: status.model, scoreBand: status.scoreBand, cards: status.cards };
      this.away = undefined;
      const now = () => this.deps.now?.() ?? Date.now();
      const { address, key } = this.deps.settings();
      const until = now() + PASS_MS;
      const over = () => {
        const set = this.deps.settings();
        return this.stopped || now() > until || set.address !== address || set.key !== key;
      };
      let without = await this.without(service.home);
      for (let before = now() - SETTLED_MS; !over();) {
        const page = this.deps.unseen(status.model, PAGE, before);
        if (!page.length) break;
        before = page[page.length - 1].startMs;
        for (const { id, cameraId } of page) {
          if (over()) break;
          if (this.passed.has(id) || without.includes(cameraId)) continue;
          const event = this.deps.event(id);
          if (!event || (event.endTime ?? event.startTime) > now() - SETTLED_MS) continue;
          // asked before each event: a camera made private a minute ago is not sent any more
          without = await this.without(service.home);
          if (without.includes(event.cameraId)) continue;
          const started = now();
          if (await this.look(client, status.model, event)) seen++;
          const took = Math.min(REST_MAX_MS, Math.max(0, now() - started));
          if (took) await (this.deps.rest?.(took) ?? new Promise((resolve) => setTimeout(resolve, took).unref()));
        }
        // an archive of a private camera is gone through a page at a time, the recorder goes on in between
        await new Promise((resolve) => setImmediate(resolve));
      }
      if (this.problem) this.deps.log('log', 'Search by actions: the service answers again');
      this.problem = undefined;
    } catch (error) {
      this.fail(error);
    } finally {
      this.busy = false;
    }
    return seen;
  }

  /** One event: cut, sent, filed. False when it is passed over; a service that failed throws, the event stays for later. */
  private async look(client: ActionService, model: string, event: RecordedEvent): Promise<boolean> {
    const pieces = planPieces(event, this.deps.trace(event.id)).slice(0, PIECES_MAX);
    const cut: { piece: ActionPiece; sheet: Uint8Array }[] = [];
    let unread: Error | undefined;
    for (const piece of pieces) {
      try {
        const sheet = await this.deps.sheet(event.cameraId, piece);
        if (sheet) cut.push({ piece, sheet });
      } catch (error) {
        unread = error as Error;
      }
    }
    if (unread && !cut.length) {
      this.passed.add(event.id);
      this.deps.log('debug', `Search by actions: the recording of event ${event.id} could not be read: ${unread.message}`);
      return false;
    }
    // nobody followed, or nothing recorded: filed as seen, there is nothing to come back for
    if (!cut.length) {
      this.deps.file(event, model, []);
      return true;
    }
    const answer = await client.pieces(cut.map(({ sheet }) => sheet));
    // its model was changed meanwhile: the vectors are of the new one, the next pass begins with it
    if (answer.model !== model) throw new ActionServiceError('busy', 'the model of the service has changed');
    const filed = cut.flatMap(({ piece }, i) => (answer.vectors[i] ? [{ piece, vector: answer.vectors[i] }] : []));
    if (!filed.length) {
      this.passed.add(event.id);
      this.deps.log('debug', `Search by actions: the service could not read any piece of event ${event.id}`);
      return false;
    }
    this.deps.file(event, model, filed);
    return true;
  }

  private fail(error: unknown): void {
    const what: ActionProblem = error instanceof PassProblem || error instanceof ActionServiceError ? error.reason : 'failed';
    const message = (error as Error).message;
    if (this.problem?.what !== what || this.problem.message !== message) this.deps.log('warn', `Search by actions: events are not being added: ${message}`);
    this.problem = { what, message };
  }

  /** The vector of a phrase for the search; undefined without a service, or when it does not answer. Never throws. */
  public async phrase(text: string, language?: string): Promise<TextEmbedding | undefined> {
    const words = text.trim();
    if (!words) return undefined;
    let address = '';
    try {
      const service = this.service();
      if (!service) return undefined;
      address = service.client.address;
      const now = this.deps.now?.() ?? Date.now();
      if (this.away?.address === address && now < this.away.until) return undefined;
      const key = `${address}\n${language ?? ''}\n${words}`;
      const known = this.phrases.get(key);
      // a phrase of a model the service has no more finds nothing of what is filed now
      if (known && (!this.model || known.embeddingModel === this.model.model)) return known;
      const { embedding, model, scoreBand } = await service.client.phrase(words, language);
      const answer: TextEmbedding = { embedding, embeddingModel: model, scoreBand };
      this.phrases.delete(key);
      this.phrases.set(key, answer);
      while (this.phrases.size > PHRASES_KEPT) this.phrases.delete(this.phrases.keys().next().value!);
      return answer;
    } catch (error) {
      if (address) this.away = { address, until: (this.deps.now?.() ?? Date.now()) + AWAY_MS };
      this.deps.log('warn', `Search by actions: the phrase was not understood by the service: ${(error as Error).message}`);
      return undefined;
    }
  }

  /** What the settings page says of it: asked of the service now, not remembered. */
  public async state(): Promise<{ problem?: ActionProblem; message?: string; model?: string; cards?: string[]; home?: boolean; progress?: ActionProgress } | undefined> {
    try {
      const service = this.service();
      if (!service) return undefined;
      const status = await service.client.status();
      const without = await this.without(service.home);
      const progress = this.deps.progress(status.model, without);
      if (!status.ready) return { problem: 'busy', model: status.model, cards: status.cards, home: service.home, progress };
      return { model: status.model, cards: status.cards, home: service.home, progress };
    } catch (error) {
      const what: ActionProblem = error instanceof PassProblem || error instanceof ActionServiceError ? error.reason : 'failed';
      return { problem: what, message: (error as Error).message };
    }
  }
}

class PassProblem extends Error {
  constructor(
    public readonly reason: ActionProblem,
    message: string,
  ) {
    super(message);
  }
}
