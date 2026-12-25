import { spawn } from 'node:child_process';
import { chmodSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

import type { ChildProcessWithoutNullStreams } from 'node:child_process';

export type Brand = 'Hikvision' | 'Dahua';
export interface Connection {
  brand: Brand;
  mode: 'cloud' | 'lan' | 'discover';
  target: string;
  username: string;
  password: string;
  port: number;
  /** Where the vendor account was registered (ISO code). Absent in connections saved before 0.2.0. */
  country?: string;
  /** The vendor's server for that country. Derived at start, so an updated list also serves saved connections. */
  server?: string;
}

export interface Found {
  Serial: string;
  DeviceName: string;
  DeviceType: string;
  Channel: number;
  Subtype: string;
  Online: boolean;
}

interface Reply {
  id: number;
  url?: string;
  codec?: string;
  error?: string;
  /** The vendor's own number of a refusal: for the log, never shown as a text. */
  code?: number;
  streams?: Found[];
}

export const reasons = {
  input: 'Check the address, account, port and channel.',
  busy: 'A check is in progress. Try again shortly.',
  auth: 'Sign-in failed. Check the account and password in the vendor app.',
  pick: 'Choose the country of the Hik-Connect account.',
  country: 'Sign-in failed. Check the country, account and password. The country is the one chosen when the account was registered.',
  captcha: 'Hik-Connect asks for a picture code after failed sign-ins. Try again later or connect by IP.',
  terminal: 'Hik-Connect asks to confirm a new device. Turn off terminal binding in the Hik-Connect app and try again.',
  encrypted: 'The device encrypts its video for Hik-Connect. Turn off video encryption for it in the Hik-Connect app or connect by IP.',
  connection: 'Connection failed. Check the network, channel, P2P or RTSP settings and device access.',
  codec: 'No usable H.264 or H.265 video track. Check the video profile.',
  video: 'No video packets arrived. Check the selected channel and stream.',
  bridge: 'The video service could not start. Check the plugin installation on the NVR.',
  timeout: 'The camera did not respond in time. Check its network and try again.',
  storage: 'Could not read or save connections. Check the plugin storage on the NVR.',
  stale: 'This channel is no longer available. Refresh the list.',
  limit: 'Too many saved connections or channels. Remove an unused connection first.',
  missing: 'Add a connection first.',
  duplicate: 'This camera is already added.',
  account: 'A device is already linked to another Hik-Connect account. Disconnect its channels before switching accounts.',
};

export class LinkError extends Error {
  constructor(
    public readonly reason: keyof typeof reasons,
    public readonly code?: number,
  ) {
    super(reasons[reason]);
  }
}

export function asLinkError(error: unknown): LinkError {
  return error instanceof LinkError ? error : new LinkError('bridge');
}

export function binaryPath(): string {
  // cui bundles CommonJS in dist/ and copies binaries into dist/binary/.
  const path = join(__dirname, 'binary', process.platform + '-' + process.arch + (process.platform === 'win32' ? '.exe' : ''));
  if (process.platform !== 'win32') chmodSync(path, 0o700);
  return path;
}

/** One child per device. A Dahua recorder shares its P2P session across channels.
 * stdin is private, not a command line or a REST endpoint. Never forward raw
 * child output, upstream messages, target IDs or credentials to a caller. */
export class Bridge {
  private child: ChildProcessWithoutNullStreams;
  private waiting = new Map<number, { done: (reply: Reply) => void; timer: NodeJS.Timeout }>();
  private sequence = 0;
  closed = false;

  constructor(config: Connection, onClose: () => void, executable = binaryPath()) {
    this.child = spawn(executable, [], { stdio: 'pipe', windowsHide: true });
    const close = () => {
      if (this.closed) return;
      this.closed = true;
      for (const [id, item] of this.waiting) {
        clearTimeout(item.timer);
        item.done({ id, error: 'bridge' });
      }
      this.waiting.clear();
      onClose();
    };
    this.child.once('error', close);
    this.child.once('close', close);
    this.child.stdin.on('error', close);
    this.child.stderr.resume();
    createInterface({ input: this.child.stdout }).on('line', (line) => {
      try {
        const reply = JSON.parse(line) as Reply;
        const item = this.waiting.get(reply.id);
        if (!item) return;
        this.waiting.delete(reply.id);
        clearTimeout(item.timer);
        item.done(reply);
      } catch {
        this.stop();
      }
    });
    this.child.stdin.write(JSON.stringify(config) + '\n');
  }

  private async read(command?: object): Promise<Reply> {
    if (this.closed || !this.child.stdin.writable) throw new LinkError('bridge');
    if (this.waiting.size >= 32) throw new LinkError('busy');
    const id = command ? ++this.sequence : 0;
    const reply = await new Promise<Reply>((done) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        done({ id, error: 'timeout' });
        if (!command) this.stop();
      }, 24000);
      this.waiting.set(id, { done, timer });
      if (command) this.child.stdin.write(JSON.stringify({ ...command, id }) + '\n');
    });
    if (reply.error) {
      throw new LinkError(Object.hasOwn(reasons, reply.error) ? (reply.error as keyof typeof reasons) : 'bridge', Number.isInteger(reply.code) ? reply.code : undefined);
    }
    return reply;
  }

  async discover(): Promise<Found[]> {
    try {
      return (await this.read()).streams ?? [];
    } finally {
      this.stop();
    }
  }

  async probe(channel: number, sub: boolean): Promise<string> {
    const { codec } = await this.read({ channel, sub, probe: true });
    if (codec !== 'H264' && codec !== 'H265') throw new LinkError('video');
    return codec;
  }

  async revoke(channel: number): Promise<void> {
    await this.read({ channel, revoke: true });
  }

  async stream(channel: number, sub: boolean): Promise<string> {
    const { url } = await this.read({ channel, sub });
    if (!url || !/^rtsp:\/\/127\.0\.0\.1:\d{1,5}\/[0-9a-f]{48}$/.test(url)) throw new LinkError('bridge');
    return url;
  }

  stop(): void {
    if (this.closed) return;
    if (!this.child.stdin.writable) return;
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill(), 1500);
    timer.unref();
    this.child.once('close', () => clearTimeout(timer));
  }
}
