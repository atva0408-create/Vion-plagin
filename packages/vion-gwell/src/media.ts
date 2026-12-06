/**
 * The media session — the path to the panel once a call is answered: KCP over the direct connection or a
 * relay, the MTP stream control that opens the live stream (start → accept → ready), and the AV records that
 * flow into the queue for the parser. A port of client.py's MediaSession (ha-yoosee, MIT): the ping search
 * with its burst and period, the two conversations (control and media), the accept retry, the file switch
 * of the playback and the close, are its own. The consumer feeds `read()` into av.ts's AVParser.
 */
import { putU32, u32 } from './bytes.js';
import { Kcp } from './kcp.js';
import {
  CALL_PLAYBACK,
  SC_ACCEPT,
  SC_CLOSE,
  SC_READY,
  SC_START,
  STREAM_CONTROL_LEN,
  TYPE_AV,
  TYPE_STREAM_CONTROL,
  buildRecord,
  buildStreamControl,
  buildSwitchFile,
  buildUserDataRecord,
  parseRecord,
  parseStreamControl,
  type MtpRecord,
  type StreamControl,
} from './mtp.js';
import {
  PING,
  PING_LEN,
  TYPE_DIRECT_CTRL,
  TYPE_DIRECT_DATA,
  TYPE_RELAY_CTRL_OUT,
  TYPE_RELAY_DATA_IN,
  TYPE_RELAY_DATA_OUT,
  buildPing,
  buildRelayFrame,
  controlConv,
  isCtrl,
  mediaConv,
  parsePing,
  parseRelayFrame,
  pongFor,
  type CallParams,
  type Ping,
  type RelayFrame,
} from './relay.js';
import { GwellError, TimedOut, deferred, raceAny, withTimeout, type Deferred, type RemoteAddr } from './util.js';

const PUNCH_TIMEOUT_MS = 9000;
const PING_PERIOD_MS = 2000;
const PING_BURST_MS = [0, 30, 41];
const START_RETRY_MS = 60;
const START_TIMEOUT_MS = 5000;
const KCP_TICK_MS = 15;
const AV_QUEUE = 64;
const PHONE_SIDE_TAG = 0x05fb;
const PHONE_PING_TAIL = 2;
const DIRECT_PING_FLAG = 3;

/** The client side of the session: the socket, the ids and the password word the stream control carries. */
export interface MediaPorts {
  send: (data: Uint8Array, addr: RemoteAddr) => void;
  rand: (n: number) => Uint8Array;
  devId: number;
  termId: number;
  passwordEnc: number;
  onEnd?: () => void;
}

/** The bounded queue of the AV record bodies — `read()` takes them out, the parser takes what comes. */
class AvQueue {
  private items: (Uint8Array | null)[] = [];
  private waiter: ((v: Uint8Array | null) => void) | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  get size(): number {
    return this.items.length;
  }

  push(v: Uint8Array | null): boolean {
    if (this.items.length >= this.limit) {
      if (v === null) this.items = [];
      else return false;
    }
    this.items.push(v);
    const w = this.waiter;
    if (w && this.items.length) {
      this.waiter = null;
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
      w(this.items.shift()!);
    }
    return true;
  }

  drop(): void {
    this.items = [];
  }

  get(timeoutMs: number): Promise<Uint8Array | null> {
    if (this.items.length) return Promise.resolve(this.items.shift()!);
    if (timeoutMs <= 0) return Promise.resolve(null);
    return new Promise((resolve) => {
      this.waiter = resolve;
      this.timer = setTimeout(() => {
        this.waiter = null;
        this.timer = null;
        resolve(null);
      }, timeoutMs);
    });
  }
}

export class MediaSession {
  readonly cp: CallParams;
  private readonly ports: MediaPorts;
  private readonly direct: RemoteAddr;
  private readonly relays: RemoteAddr[];
  private readonly kcpCtrl: Kcp;
  private readonly kcpMedia: Kcp;
  private directOk = false;
  private relayOk: RemoteAddr | null = null;
  private readonly readyFut = deferred<void>();
  private readyDone = false;
  private counter = 0;
  private readonly startClock: number;
  private streamId: number | null = null;
  private acceptFut: Deferred<StreamControl> | null = null;
  private readonly avQ = new AvQueue(AV_QUEUE);
  private timers: NodeJS.Timeout[] = [];
  private tickTimer: NodeJS.Timeout | null = null;
  /** The session is over — its close record went out, the timers are cleared. */
  closed = false;
  private recvPaused = false;

  constructor(ports: MediaPorts, cp: CallParams) {
    this.ports = ports;
    this.cp = cp;
    this.direct = { address: cp.calleePublic.host, port: cp.calleePublic.port };
    this.relays = cp.relays.map((r) => ({ address: r.endpoint.host, port: r.endpoint.port }));
    this.startClock = Date.now() & 0xffffffff;
    this.kcpCtrl = new Kcp(controlConv(cp), (data) => this.out(data));
    this.kcpMedia = new Kcp(mediaConv(cp), (data) => this.out(data));
  }

  /** The stream the session opened, when one is open. */
  get stream(): number | null {
    return this.streamId;
  }

  /** The ping search and the KCP clock up; resolves when a path to the panel is found. */
  async start(): Promise<void> {
    for (const at of PING_BURST_MS) {
      const t = setTimeout(() => this.pingRound(), at);
      t.unref();
      this.timers.push(t);
    }
    const period = setInterval(() => this.pingRound(), PING_PERIOD_MS);
    period.unref();
    this.timers.push(period);
    this.tickTimer = setInterval(() => this.kcpTick(), KCP_TICK_MS);
    this.tickTimer.unref();
    try {
      await withTimeout(this.readyFut.promise, PUNCH_TIMEOUT_MS);
    } catch (error) {
      if (error instanceof TimedOut) throw new GwellError('no path to the camera');
      throw error;
    }
  }

  /** Ends the session: the close record, the timers, the queue and the client's hold on it. */
  async close(): Promise<void> {
    if (this.closed) return;
    if (this.streamId !== null) {
      this.sendCtrl(this.closeRecord());
      this.kcpCtrl.flush();
    }
    this.closed = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = null;
    this.avQ.drop();
    this.avQ.push(null);
    this.ports.onEnd?.();
  }

  private pingRound(): void {
    this.counter += 1;
    this.ports.send(this.ping(true), this.direct);
    for (const r of this.relays) this.ports.send(this.ping(false), r);
  }

  private ping(direct: boolean): Uint8Array {
    const p: Ping = {
      sub: PING,
      linkId: this.cp.linkId,
      srcId: this.ports.termId,
      dstId: this.ports.devId,
      counter: this.counter,
      clockMs: Date.now(),
      directFlag: direct ? DIRECT_PING_FLAG : 0,
      probeSize: PING_LEN,
      rtt: 0,
      sideTag: PHONE_SIDE_TAG,
      startClock: this.startClock,
      tail: PHONE_PING_TAIL,
    };
    const inner = buildPing(p);
    return direct ? buildRelayFrame(TYPE_DIRECT_CTRL, inner) : buildRelayFrame(TYPE_RELAY_CTRL_OUT, inner, this.ports.devId);
  }

  /** A datagram from the panel or a relay: the pings find the path, the data frames feed the KCPs. */
  onFrame(data: Uint8Array, addr: RemoteAddr): void {
    if (this.closed) return;
    let f: RelayFrame;
    try {
      f = parseRelayFrame(data);
    } catch {
      return;
    }
    if (isCtrl(f)) {
      const p = parsePing(f.payload);
      if (p?.linkId !== this.cp.linkId) return;
      const viaRelay = f.destId !== null;
      if (p.sub === PING) {
        const pong = buildPing(pongFor(p, this.ports.termId, viaRelay));
        this.ports.send(viaRelay ? buildRelayFrame(TYPE_RELAY_CTRL_OUT, pong, this.ports.devId) : buildRelayFrame(TYPE_DIRECT_CTRL, pong), addr);
      } else if (viaRelay) {
        this.relayOk ??= addr;
      } else {
        this.directOk = true;
      }
      if (!this.readyDone && (this.directOk || this.relayOk)) {
        this.readyDone = true;
        this.readyFut.resolve();
      }
      return;
    }
    if (f.ftype === TYPE_DIRECT_DATA || f.ftype === TYPE_RELAY_DATA_IN) {
      this.kcpCtrl.input(f.payload);
      this.kcpMedia.input(f.payload);
      this.drain();
    }
  }

  private out(data: Uint8Array): void {
    if (this.directOk) this.ports.send(buildRelayFrame(TYPE_DIRECT_DATA, data), this.direct);
    else if (this.relayOk) this.ports.send(buildRelayFrame(TYPE_RELAY_DATA_OUT, data, this.ports.devId), this.relayOk);
  }

  private kcpTick(): void {
    const now = Date.now() & 0xffffffff;
    this.kcpCtrl.update(now);
    this.kcpMedia.update(now);
    this.drain();
    if (this.kcpCtrl.dead || this.kcpMedia.dead) void this.close();
  }

  private drain(): void {
    for (;;) {
      const m = this.kcpCtrl.recv();
      if (m === null) break;
      this.onRecord(m, true);
    }
    while (this.avQ.size < AV_QUEUE) {
      const m = this.kcpMedia.recv();
      if (m === null) break;
      this.onRecord(m, false);
    }
  }

  private onRecord(data: Uint8Array, control: boolean): void {
    let rec: MtpRecord;
    try {
      rec = parseRecord(data);
    } catch {
      return;
    }
    if (rec.type === TYPE_STREAM_CONTROL && rec.body.length === STREAM_CONTROL_LEN) {
      const sc = parseStreamControl(rec.body);
      if (sc.sessionId !== this.streamId) return;
      if (sc.subCmd === SC_ACCEPT) this.acceptFut?.resolve(sc);
      else if (sc.subCmd === SC_CLOSE && control) {
        this.streamId = null;
        this.avQ.push(null);
      }
    } else if (rec.type === TYPE_AV && !control && this.streamId !== null && !this.recvPaused) {
      this.avQ.push(rec.body);
    }
  }

  private sendCtrl(record: Uint8Array): void {
    this.kcpCtrl.send(record);
  }

  private closeRecord(): Uint8Array {
    const body = new Uint8Array(STREAM_CONTROL_LEN);
    putU32(body, 0, this.streamId ?? 0);
    putU32(body, 4, SC_CLOSE);
    return buildRecord(TYPE_STREAM_CONTROL, body);
  }

  /**
   * Opens a stream — the live video and audio when the call carries `CALL_LIVE` and the definition, the
   * playback when it carries `CALL_PLAYBACK` and the file descriptor. The camera answers with the accept;
   * without one inside the timeout the stream fails, the way the app's own session fails.
   */
  async openStream(callType: number, param: Uint8Array): Promise<void> {
    if (this.streamId !== null) this.sendCtrl(this.closeRecord());
    this.avQ.drop();
    const sid = u32(this.ports.rand(4), 0) >>> 0 || 1;
    this.streamId = sid;
    const start = buildRecord(TYPE_STREAM_CONTROL, buildStreamControl(sid, SC_START, callType, param, this.ports.passwordEnc));
    const deadline = Date.now() + START_TIMEOUT_MS;
    for (;;) {
      const accept = deferred<StreamControl>();
      this.acceptFut = accept;
      this.sendCtrl(start);
      await raceAny([accept.promise], START_RETRY_MS * 2);
      if (accept.done) break;
      if (Date.now() > deadline) {
        this.streamId = null;
        throw new GwellError('camera did not accept the stream');
      }
    }
    const init = buildRecord(TYPE_STREAM_CONTROL, buildStreamControl(sid, SC_READY, callType, param, 0));
    this.kcpMedia.send(init);
    this.sendCtrl(start);
  }

  /** Opens the recorded file as a playback stream — its descriptor comes from the record list. */
  async openPlayback(descriptor: Uint8Array): Promise<void> {
    await this.openStream(CALL_PLAYBACK, descriptor);
  }

  /** Jumps a playback file switch to the 8-byte descriptor at the offset in seconds. */
  switchFile(descriptor: Uint8Array, offsetS = 0): void {
    this.sendUserDataRecord(buildSwitchFile(descriptor, offsetS));
  }

  /** Sends a user-data block on the media conversation — the playback commands ride as these records. */
  sendUserDataRecord(userData: Uint8Array): void {
    const nonce = this.ports.rand(1)[0] & 0x0f;
    this.kcpMedia.send(buildUserDataRecord(userData, nonce));
  }

  /** Pauses the data reception — the app's vSetPauseRecvData: the frames stop entering the queue. */
  setRecvPaused(paused: boolean): void {
    this.recvPaused = paused;
  }

  /** Closes the open stream, keeping the session for another one. */
  closeStream(): void {
    if (this.streamId !== null && !this.closed) {
      this.sendCtrl(this.closeRecord());
      this.streamId = null;
    }
    this.avQ.drop();
  }

  /** One AV record body, or null when the timeout passes first or the stream ended. */
  async read(timeoutMs: number): Promise<Uint8Array | null> {
    const item = await this.avQ.get(timeoutMs);
    this.drain();
    return item;
  }
}
