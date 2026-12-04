/**
 * The Gwell source: the panel's own frames on the P2P session — a calling frame is the button of the doorbell
 * and a device message rings on its command. The sign-in happens here, once, from the credentials in the
 * options; the client factory is injectable, so the specs run the source against a fake client.
 */
import {
  APP_KEYS,
  GwellClient,
  LOGIN_URL,
  buildLoginRequest,
  parseLoginResponse,
  phoneUuid,
  type GwellListener as SdkListener,
  type P2PAccount,
} from '@vionvision/gwell';

import type { RingSourceHandle } from './ring.js';
import type { GwellLike, GwellListener, GwellOptions } from './types.js';

const RETRY_MS = 5000;

export class GwellRingSource implements RingSourceHandle {
  private client: GwellLike | null = null;
  private stopped = true;
  private retryTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly options: GwellOptions,
    private readonly onRing: (info?: string) => void,
    private readonly onCalling: (devId: number) => void,
    private readonly onOnline: (ok: boolean, reason?: string) => void,
  ) {}

  async start(): Promise<void> {
    this.stopped = false;
    try {
      await this.connect();
    } catch (error) {
      this.onOnline(false, message(error));
      this.scheduleRetry();
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const client = this.client;
    this.client = null;
    if (client) await client.stop();
  }

  private async connect(): Promise<void> {
    const account = this.options.account ?? (await this.login());
    const listener: GwellListener = {
      mesg: (_devId, payload) => this.mesg(payload),
      calling: (devId) => {
        this.onCalling(devId);
        this.onRing(`calling ${devId}`);
      },
      online: (ok, reason) => this.onOnline(ok, reason),
    };
    const factory = this.options.clientFactory ?? defaultFactory;
    const client = factory(account, this.options.devId, this.options.devPassword, listener);
    this.client = client;
    await client.start();
    this.onOnline(true);
  }

  private mesg(payload: Uint8Array): void {
    if (!payload.length) return;
    const cmd = payload[0];
    const wanted = this.options.mesgCmds ?? [];
    if (wanted.length && !wanted.includes(cmd)) return;
    this.onRing(`mesg 0x${cmd.toString(16)}`);
  }

  private scheduleRetry(): void {
    if (this.stopped || this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.connect().catch((error: unknown) => {
        this.onOnline(false, message(error));
        this.scheduleRetry();
      });
    }, RETRY_MS);
    this.retryTimer.unref();
  }

  private async login(): Promise<P2PAccount> {
    const o = this.options;
    if (!o.email || !o.password) throw new Error('the gwell source needs an account or the credentials');
    const region = o.region ?? 'RU';
    const { headers, body } = buildLoginRequest(APP_KEYS, o.email, o.password, {
      uniqueId: phoneUuid(`vion-ring-${o.email.trim().toLowerCase()}`),
      loginRegion: region,
      language: 'en',
      region,
      area: region,
    });
    const res = await fetch(LOGIN_URL, { method: 'POST', headers, body: Buffer.from(body) });
    return parseLoginResponse((await res.json()));
  }
}

function defaultFactory(account: P2PAccount, devId: number, devPassword: string, listener: SdkListener): GwellLike {
  return new GwellClient(account, devId, devPassword, { listener });
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
