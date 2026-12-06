/**
 * The cloudlinks server — the TS twin of the Python suite's fake_gwell.py: the cloud side that answers the
 * clients (the listsrv, the detect, the certify with its RSA key exchange, the update key, the heartbeat, the
 * friends query, the device messages and the calls) and the panel side the clients reach through it (the KCP
 * control and media conversations, the MTP stream control and the AV). VION runs this as its own cloud — the
 * path-B seed: the DNS points the panel's p2p*.cloudlinks.cn here, the server answers the clients, and the
 * panel streams to them. The names and the flow are fake_gwell.py's; the production relay to a real panel and
 * the multi-client sessions are the next step — the session map is here, the relay is not.
 */
import { randomFillSync } from 'node:crypto';
import { createSocket, type RemoteInfo, type Socket } from 'node:dgram';

import { putU16, putU32, u16, u32 } from './bytes.js';
import * as C from './cloud.js';
import { RC5, guteDecrypt, guteEncrypt } from './crypto.js';
import { EXT_VIDEO_COLOR_SET, EXT_VIDEO_QUALITY_REPLY, EXT_VIDEO_QUALITY_SET } from './commands.js';
import * as G from './gute.js';
import { Kcp } from './kcp.js';
import {
  CALL_LIVE,
  CHANNEL_PLAYBACK,
  SC_ACCEPT,
  SC_CLOSE,
  SC_START,
  TYPE_AV,
  TYPE_STREAM_CONTROL,
  buildRecord,
  buildStreamControl,
  buildUserData,
  parseRecord,
  parseStreamControl,
  parseSwitchFile,
  parseUserData,
  type MtpRecord,
  type StreamControl,
} from './mtp.js';
import {
  PING,
  TYPE_DIRECT_CTRL,
  TYPE_DIRECT_DATA,
  TYPE_RELAY_CTRL_OUT,
  buildPing,
  buildRelayFrame,
  isCtrl,
  parsePing,
  parseRelayFrame,
  pongFor,
} from './relay.js';
import { rsaDecrypt, rsaKeyPair } from './rsa.js';
import { CMD_SET_SETTINGS, CMD_SETTINGS_REPLY } from './settings.js';
import type { RemoteAddr } from './util.js';

/** The protocol's fixed token — the certify's, which the update key must echo. */
const TOKEN = 0xac71ac69;

/** The reply result byte of a taken setting — 1, as the settings vectors carry it (9997 is the app's own
 *  ACK.SUCCESS, a different constant of the wider protocol). */
const RESULT_OK = 1;

const cat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

const beOf = (n: bigint, len: number): Uint8Array => {
  const out = new Uint8Array(len);
  for (let i = len - 1; i >= 0; i--) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return out;
};

const ipToBytes = (ip: string): Uint8Array => {
  const parts = ip.split('.').map((p) => Number(p) & 0xff);
  return parts.length === 4 ? Uint8Array.from(parts) : new Uint8Array(4);
};

/**
 * The AV source of a fake panel — the units it streams and the switch-file marks it prepends. The marks are
 * the user-data blocks the real panel sends before the frames of a new file: the switch marker (channel 3,
 * subCmd 10, the count and the descriptor) and the file push (channel 3, subCmd 1, twenty zero bytes).
 */
export class GwellAvSource {
  private readonly units: Uint8Array[];
  private idx = 0;
  private cur: Uint8Array | null = null;
  private pending: Uint8Array | null = null;

  constructor(units: readonly Uint8Array[] = []) {
    this.units = units.map((u) => Uint8Array.from(u));
  }

  /** Points the source at a file: the marks when there is an offset, none for a live stream. */
  open(descriptor: Uint8Array | null, off: number): void {
    this.idx = 0;
    this.cur = null;
    if (descriptor === null) {
      this.pending = null;
      return;
    }
    const marks: Uint8Array[] = [];
    if (off > 0) {
      const payload = new Uint8Array(4 + descriptor.length);
      putU32(payload, 0, 1);
      payload.set(descriptor, 4);
      marks.push(buildUserData(CHANNEL_PLAYBACK, 10, payload));
    }
    marks.push(buildUserData(CHANNEL_PLAYBACK, 1, new Uint8Array(20)));
    this.pending = cat(...marks);
  }

  /** The next n bytes — the marks first, then the units, cut at n like the real panel cuts its records. */
  read(n: number): Uint8Array {
    if (!this.cur || this.cur.length === 0) {
      if (this.pending) {
        this.cur = this.pending;
        this.pending = null;
      } else if (this.idx < this.units.length) {
        this.cur = this.units[this.idx];
        this.idx += 1;
      }
    }
    if (!this.cur || this.cur.length === 0) return new Uint8Array(0);
    const out = this.cur.subarray(0, n);
    this.cur = this.cur.length > n ? Uint8Array.from(this.cur.subarray(n)) : null;
    return Uint8Array.from(out);
  }
}

/**
 * The panel's side — a standalone endpoint with its own KCP control and media conversations: the pings are
 * answered, the stream control accepted and closed, the switch-file honoured, and the AV streamed from the
 * source. It is the protocol reference the real panel also follows; a fake in the tests, a real panel in
 * production.
 */
export class GwellPanel {
  private readonly socket: Socket;
  private ctrl: Kcp | null = null;
  private media: Kcp | null = null;
  private peer: RemoteInfo | null = null;
  private stream: number | null = null;
  private task: ReturnType<typeof setInterval> | null = null;
  readonly streams: StreamControl[] = [];
  readonly switches: { descriptor: Uint8Array; offsetS: number }[] = [];
  closedStreams = 0;
  sent = 0;
  port = 0;

  constructor(
    private readonly devId: number,
    private readonly av: GwellAvSource,
  ) {
    this.socket = createSocket('udp4');
  }

  async start(): Promise<void> {
    this.socket.on('message', (msg: Buffer, rinfo: RemoteInfo) => this.on(Uint8Array.from(msg), rinfo));
    await new Promise<void>((res) => this.socket.bind(0, '127.0.0.1', () => res()));
    const info = this.socket.address();
    this.port = typeof info === 'object' && info ? info.port : 0;
    this.task = setInterval(() => this.tick(), 5);
  }

  close(): void {
    if (this.task !== null) clearInterval(this.task);
    this.task = null;
    this.socket.close();
  }

  get address(): RemoteAddr {
    return { address: '127.0.0.1', port: this.port };
  }

  private out(data: Uint8Array): void {
    if (this.peer) this.socket.send(buildRelayFrame(TYPE_DIRECT_DATA, data), this.peer.port, this.peer.address);
  }

  private on(data: Uint8Array, addr: RemoteInfo): void {
    const f = parseRelayFrame(data);
    if (isCtrl(f)) {
      const p = parsePing(f.payload);
      if (p !== null && p.sub === PING) {
        this.peer = addr;
        if (this.ctrl === null) {
          this.ctrl = new Kcp((p.linkId | 0x80000000) >>> 0, (d) => this.out(d));
          this.media = new Kcp(p.linkId & 0x7fffffff, (d) => this.out(d));
        }
        const viaRelay = f.destId !== null;
        const pong = buildPing(pongFor(p, this.devId, viaRelay));
        this.socket.send(buildRelayFrame(viaRelay ? TYPE_RELAY_CTRL_OUT : TYPE_DIRECT_CTRL, pong, f.destId), addr.port, addr.address);
      }
      return;
    }
    this.ctrl?.input(f.payload);
    this.media?.input(f.payload);
  }

  private tick(): void {
    const now = Date.now();
    for (const k of [this.ctrl, this.media]) {
      if (k === null) continue;
      for (;;) {
        const m = k.recv();
        if (m === null) break;
        this.handle(parseRecord(m), k === this.ctrl);
      }
    }
    if (this.stream !== null && this.media !== null && this.media.sendQueueLength() < 32) {
      const chunk = this.av.read(1000);
      if (chunk.length > 0) {
        this.media.send(buildRecord(TYPE_AV, chunk));
        this.sent += chunk.length;
      }
    }
    this.ctrl?.update(now);
    this.media?.update(now);
  }

  private handle(rec: MtpRecord, ctrl: boolean): void {
    if (rec.type === TYPE_STREAM_CONTROL) {
      const sc = parseStreamControl(rec.body);
      this.streams.push(sc);
      if (sc.subCmd === SC_START && ctrl) {
        const acc = buildStreamControl(sc.sessionId, SC_ACCEPT, sc.callType, Uint8Array.from([0, 0, 0, 0, 0x64, 0, 0, 0]), 0);
        this.ctrl?.send(buildRecord(TYPE_STREAM_CONTROL, acc));
        if (this.stream === null) {
          this.stream = sc.sessionId;
          this.av.open(sc.callType === CALL_LIVE ? null : sc.param, 0);
        }
      } else if (sc.subCmd === SC_CLOSE) {
        this.closedStreams += 1;
        this.stream = null;
      }
    } else if (rec.type === TYPE_AV) {
      try {
        const { descriptor, offsetS } = parseSwitchFile(parseUserData(rec.body));
        this.switches.push({ descriptor, offsetS });
        this.av.open(descriptor, offsetS);
      } catch {
        // not a switch-file user-data — the source keeps its place
      }
    }
  }
}

interface ClientSession {
  peer: RemoteInfo;
  key: RC5 | null;
  fid: number;
}

export interface GwellServerOptions {
  /** the terminal id the server's frames carry as their sender */
  termId: number;
  /** the device the clients address */
  devId: number;
  /** the encoded device password a call must carry */
  passwordEnc: number;
  /** the panel's address the call parameters point the clients at */
  panel: RemoteAddr;
  host?: string;
  port?: number;
  /** the recordings the record-list query answers from */
  records?: { at: Date; duration: number }[];
  rsaBits?: number;
  rand?: (n: number) => Uint8Array;
}

/**
 * The cloud side — one UDP endpoint answering many clients: the listsrv and the detect, the certify with the
 * RSA modulus, the update key that turns a sealed block into the session RC5, the heartbeat, the friends
 * query, the device messages (the record and day lists, the settings and the quality/colour answers) and the
 * calls (the call parameters that point the client at the panel). The session map keys every client by its
 * address; the production relay to a real panel is the next step.
 */
export class GwellServer {
  private readonly socket: Socket;
  private readonly sessions = new Map<string, ClientSession>();
  private readonly keyPair: { n: bigint; d: bigint };
  private readonly records: { at: Date; duration: number }[];
  readonly seen: number[] = [];
  readonly mesgPayloads: Uint8Array[] = [];
  calls = 0;
  port = 0;

  constructor(private readonly opts: GwellServerOptions) {
    this.socket = createSocket('udp4');
    this.records = opts.records ?? [
      { at: new Date(2026, 10, 17, 9, 33, 10), duration: 60 },
      { at: new Date(2026, 10, 17, 8, 46, 51), duration: 236 },
    ];
    this.keyPair = rsaKeyPair(opts.rsaBits ?? 256, opts.rand ?? ((n) => randomFillSync(new Uint8Array(n))));
  }

  async start(): Promise<void> {
    this.socket.on('message', (msg: Buffer, rinfo: RemoteInfo) => this.onMessage(Uint8Array.from(msg), rinfo));
    await new Promise<void>((res) => this.socket.bind(this.opts.port ?? 0, this.opts.host ?? '127.0.0.1', () => res()));
    const info = this.socket.address();
    this.port = typeof info === 'object' && info ? info.port : 0;
  }

  stop(): void {
    this.socket.close();
    this.sessions.clear();
  }

  // ---- the frames ----

  private session(rinfo: RemoteInfo): ClientSession {
    const k = `${rinfo.address}:${rinfo.port}`;
    let s = this.sessions.get(k);
    if (!s) {
      s = { peer: rinfo, key: null, fid: 0x5100 };
      this.sessions.set(k, s);
    }
    return s;
  }

  private frame(s: ClientSession, sub: number, body: Uint8Array, opt: number, word10?: number): Uint8Array {
    const plain = G.buildPlainFrame(sub, body, { senderId: this.opts.termId, frameId: ++s.fid, opt: opt | 1, chk: word10 });
    return guteEncrypt(plain, null);
  }

  private frameSession(s: ClientSession, sub: number, body: Uint8Array, opt: number, word10?: number): Uint8Array {
    const plain = G.buildPlainFrame(sub, body, { senderId: this.opts.termId, frameId: ++s.fid, opt: opt | 2, chk: word10 });
    return guteEncrypt(plain, s.key);
  }

  private ack(s: ClientSession, plain: Uint8Array): void {
    const p = new Uint8Array(24);
    p.set(plain.subarray(0, 2), 0);
    putU16(p, 2, 24);
    p.set(plain.subarray(4, 16), 4);
    p[0x14] = (plain[0x14] & 3) | G.OPT_ACK;
    putU32(p, 0x10, G.checksum(p));
    this.sendTo(s, guteEncrypt(p, s.key));
  }

  private sendTo(s: ClientSession, data: Uint8Array): void {
    this.socket.send(data, s.peer.port, s.peer.address);
  }

  private decrypt(s: ClientSession, wire: Uint8Array): Uint8Array {
    const mode = wire[0x14] & 3;
    if (mode === 0) return wire;
    return guteDecrypt(wire, mode === 2 ? s.key : null);
  }

  // ---- the protocol ----

  private onMessage(data: Uint8Array, rinfo: RemoteInfo): void {
    const sub = data[1];
    this.seen.push(sub);
    if (sub === C.ST_LISTSRV) {
      const s = this.session(rinfo);
      const body = new Uint8Array(24);
      body[0] = 0x50;
      body[1] = 0x47;
      body[6] = 1;
      body[7] = 1;
      body.set(ipToBytes(this.opts.panel.address), 12);
      body[16] = (this.port >> 8) & 0xff;
      body[17] = this.port & 0xff;
      this.sendTo(s, this.frame(s, C.ST_LISTSRV_RESP, body, 0));
      return;
    }
    if (sub === C.ST_DETECT) {
      const s = this.session(rinfo);
      const dec = G.decodeFrame(data);
      const body = new Uint8Array(12);
      body.set(dec.body.subarray(0, 8), 0);
      putU16(body, 8, 6);
      putU16(body, 10, 6);
      this.sendTo(s, this.frame(s, C.ST_DETECT_RESP, body, G.OPT_RESP));
      return;
    }
    const s = this.session(rinfo);
    const p = this.decrypt(s, data);
    if (p[0x14] & G.OPT_ACK) return;
    if ((p[0x14] >> 2) & 1) this.ack(s, p);
    const body = p.slice(0x18, u16(p, 2));
    const fid = u32(p, 0x0c);
    const resp = (respSub: number, respBody: Uint8Array, session = false): void => {
      const wire = session
        ? this.frameSession(s, respSub, respBody, G.OPT_RESP | G.OPT_DATA, fid)
        : this.frame(s, respSub, respBody, G.OPT_RESP | G.OPT_DATA, fid);
      this.sendTo(s, wire);
    };
    switch (sub) {
      case C.ST_CERTIFY: {
        const head = new Uint8Array(8);
        putU32(head, 0, TOKEN);
        putU16(head, 4, 64);
        putU16(head, 6, 512);
        resp(C.ST_CERTIFY_RESP, cat(head, beOf(this.keyPair.n, 64)));
        return;
      }
      case C.ST_UPDATE_KEY: {
        const tok = u32(body, 0);
        const hash = u32(body, 4);
        const klen = u16(body, 8);
        const m = rsaDecrypt(body.slice(10, 10 + klen), this.keyPair.n, this.keyPair.d);
        if (m[0] !== 0 || m[1] !== 2) throw new Error('the sealed block is not PKCS#1 v1.5');
        const material = m.slice(m.indexOf(0, 2) + 1);
        if (material.length !== 32) throw new Error('the key material is not 32 bytes');
        if (C.materialHash(material) !== hash) throw new Error('the material hash does not match');
        if (tok !== TOKEN) throw new Error('the token does not match the certify');
        s.key = new RC5(material);
        resp(C.ST_UPDATE_KEY_RESP, new Uint8Array());
        return;
      }
      case C.ST_HEARTBEAT:
        resp(C.ST_HEARTBEAT_RESP, new Uint8Array(20), s.key !== null);
        return;
      case C.ST_QUERY_FRIENDS: {
        const rep = new Uint8Array(16);
        putU32(rep, 0, this.opts.devId);
        putU32(rep, 4, 1);
        resp(C.ST_QUERY_FRIENDS_RESP, rep, true);
        return;
      }
      case C.ST_MESG: {
        const src = u32(body, 4);
        const payload = body.slice(20);
        this.mesgPayloads.push(Uint8Array.from(payload));
        const rep =
          payload[0] === G.CMD_RECORD_LIST
            ? this.recordReply(payload)
            : payload[0] === CMD_SET_SETTINGS
              ? this.settingsReply(payload)
              : payload[0] === EXT_VIDEO_QUALITY_SET
                ? this.simpleReply(EXT_VIDEO_QUALITY_REPLY)
                : payload[0] === EXT_VIDEO_COLOR_SET
                  ? this.simpleReply(EXT_VIDEO_COLOR_SET)
                  : this.dayReply();
        const out = new Uint8Array(16 + rep.length);
        putU32(out, 0, src);
        putU32(out, 4, this.opts.devId);
        putU16(out, 8, 0);
        putU16(out, 10, 0x48);
        putU32(out, 12, 0x473c);
        out.set(rep, 16);
        this.sendTo(s, this.frame(s, C.ST_MESG, out, G.OPT_DATA));
        return;
      }
      case C.ST_CALLING: {
        this.calls += 1;
        const link = u32(body, 0);
        const callee = u32(body, 12);
        if (callee !== this.opts.devId) throw new Error('the call is not for this device');
        if (u32(body, 0x50) !== this.opts.passwordEnc) throw new Error('the call carries the wrong password');
        const cb = new Uint8Array(0x50 + 16);
        putU32(cb, 0, link);
        putU32(cb, 4, this.opts.termId);
        putU32(cb, 12, this.opts.devId);
        cb[0x34] = (this.opts.panel.port >> 8) & 0xff;
        cb[0x35] = this.opts.panel.port & 0xff;
        cb.set(ipToBytes(this.opts.panel.address), 0x38);
        putU16(cb, 0x4e, 1);
        putU32(cb, 0x50, 5101);
        putU16(cb, 0x5a, this.opts.panel.port + 1);
        cb.set(ipToBytes(this.opts.panel.address), 0x5c);
        this.sendTo(s, this.frame(s, C.ST_CALL_PARAMS, cb, G.OPT_DATA));
        return;
      }
      default:
        return;
    }
  }

  private recordReply(payload: Uint8Array): Uint8Array {
    const req = G.parseRecordListRequest(payload);
    const until = new Date(req.end.getTime() + 60_000);
    const page = this.records
      .filter((r) => r.at >= req.start && r.at < until)
      .sort((a, b) => b.at.getTime() - a.at.getTime())
      .slice(0, 64);
    const descs = page.map((r) => G.buildDescriptor(r.at));
    const out = new Uint8Array(4 + descs.reduce((s, d) => s + d.length, 0) + 2 * page.length);
    out[0] = G.CMD_RECORD_LIST_REPLY;
    out[1] = 1;
    out[2] = 0;
    out[3] = page.length;
    let o = 4;
    for (const d of descs) {
      out.set(d, o);
      o += d.length;
    }
    for (const r of page) {
      putU16(out, o, r.duration);
      o += 2;
    }
    return out;
  }

  private settingsReply(payload: Uint8Array): Uint8Array {
    const out = new Uint8Array(12);
    out[0] = CMD_SETTINGS_REPLY;
    out[1] = RESULT_OK;
    out[2] = 1;
    putU32(out, 4, u32(payload, 4));
    putU32(out, 8, u32(payload, 8));
    return out;
  }

  private simpleReply(cmd: number): Uint8Array {
    const out = new Uint8Array(2);
    out[0] = cmd;
    out[1] = RESULT_OK;
    return out;
  }

  private dayReply(): Uint8Array {
    const out = new Uint8Array(4 + 14 + 12);
    out[0] = G.CMD_DAY_LIST;
    out[1] = 25;
    out[2] = 1;
    out[3] = 2;
    putU16(out, 4, 2026);
    out[6] = 11;
    out[7] = 16;
    putU16(out, 8, 2026);
    out[10] = 11;
    out[11] = 17;
    return out;
  }
}
