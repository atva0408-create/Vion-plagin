/**
 * The panel's own LAN port: the Gwell UDP protocol on 51880 — a settings read and a device-info request behind one
 * DES password block. On the RV-3430 the panel answers every request with a small ack and nothing else: no settings
 * dump, no pushes — so what this gives a consumer is the liveness of the panel's LAN side and the shape of its
 * acks; the Sricam-family cameras answer the same reads with their settings dump. The wire format follows the
 * probes of the RV-3430 and the documentation of ha-gwell-ipcam (MIT).
 */
import { randomFillSync } from 'node:crypto';
import { createSocket, type RemoteInfo, type Socket } from 'node:dgram';

import { putU32, u16, u32 } from './bytes.js';
import { desBlock, desKeys, entryPwd } from './crypto.js';

const DES_KEY = Uint8Array.from(Buffer.from('8c270a3eb9ec4d0e', 'hex'));
const DEFAULT_PORT = 51880;
const DEFAULT_TIMEOUT_MS = 2000;

export interface LanPanelOptions {
  /** the port of the panel's protocol; 51880 on every Gwell device so far */
  port?: number;
  /** the local port to speak from; the protocol wants 51880 there, the RV-3430 accepts any */
  bindPort?: number;
  timeoutMs?: number;
  rand?: (n: number) => Uint8Array;
}

/** A request's answer: the ack frame, or null when the panel stayed quiet. */
export type LanAck = Uint8Array | null;

export class LanPanel {
  readonly host: string;
  readonly devicePassword: string;

  private readonly socket: Socket = createSocket('udp4');
  private readonly port: number;
  private readonly bindPort: number | undefined;
  private readonly timeoutMs: number;
  private readonly rand: (n: number) => Uint8Array;
  private readonly block: Uint8Array;
  private readonly dstId: number;
  private msgid = 0;
  private readonly pending = new Map<number, (ack: LanAck) => void>();
  private closed = false;

  constructor(host: string, devicePassword: string, options: LanPanelOptions = {}) {
    this.host = host;
    this.devicePassword = devicePassword;
    this.port = options.port ?? DEFAULT_PORT;
    this.bindPort = options.bindPort;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.rand = options.rand ?? ((n: number) => randomFillSync(new Uint8Array(n)));
    this.dstId = Number(host.split('.').pop() ?? 0) & 0xff;
    this.block = this.passwordBlock();
  }

  /** Binds the local side of the protocol. */
  async start(): Promise<void> {
    this.socket.on('message', (msg: Buffer, _rinfo: RemoteInfo) => {
      const ack = Uint8Array.from(msg);
      const id = ack.length >= 8 ? u32(ack, 4) : ack.length >= 6 ? u16(ack, 4) : -1;
      const resolve = this.pending.get(id);
      if (resolve) {
        this.pending.delete(id);
        resolve(ack);
      }
    });
    await new Promise<void>((res, rej) => {
      this.socket.once('error', rej);
      this.socket.bind(this.bindPort ?? 0, () => res());
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const resolve of this.pending.values()) resolve(null);
    this.pending.clear();
    await new Promise<void>((res) => this.socket.close(() => res()));
  }

  /** The panel is there when the settings read comes back with an ack. */
  ping(timeoutMs?: number): Promise<LanAck> {
    return this.request(0x03, new Uint8Array(4), timeoutMs);
  }

  /** The device info of the protocol: the 0x27 tag, with the 35 zero bytes the cameras want behind it. */
  deviceInfo(timeoutMs?: number): Promise<LanAck> {
    const payload = new Uint8Array(36);
    payload[0] = 0x27;
    return this.request(0x03, payload, timeoutMs);
  }

  private request(subcmd: number, tail: Uint8Array, timeoutMs?: number): Promise<LanAck> {
    if (this.closed) return Promise.resolve(null);
    const id = ++this.msgid;
    const payload = new Uint8Array(8 + tail.length);
    payload.set(this.block, 0);
    payload.set(tail, 8);
    const frame = new Uint8Array(12 + payload.length);
    frame[0] = 0x60;
    frame[1] = subcmd;
    frame[2] = this.dstId;
    frame[3] = 1;
    putU32(frame, 4, id);
    putU32(frame, 8, payload.length);
    frame.set(payload, 12);
    return new Promise<LanAck>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(null);
      }, timeoutMs ?? this.timeoutMs);
      this.pending.set(id, (ack) => {
        clearTimeout(timer);
        resolve(ack);
      });
      this.socket.send(frame, 0, frame.length, this.port, this.host);
    });
  }

  /** The password block of the protocol: the password and a nonce DES-decrypted with the well-known key. */
  private passwordBlock(): Uint8Array {
    const keys = desKeys(DES_KEY);
    const plain = new Uint8Array(8);
    putU32(plain, 0, entryPwd(this.devicePassword));
    putU32(plain, 4, u32(this.rand(4), 0));
    return desBlock(plain, keys, true);
  }
}
