/**
 * KCP — the reliable-UDP ARQ the media rides on: the panel and the client talk over it through the direct
 * path or a relay, in ordered segments with retransmission, RTT estimation and window probing. A port of the
 * `gwell` package's kcp.py (ha-yoosee, MIT); the header, the window constants and the retransmission rules
 * are its own, byte for byte.
 */
import { putU16, putU32, u16, u32 } from './bytes.js';

export const CMD_PUSH = 81;
export const CMD_ACK = 82;
export const CMD_WASK = 83;
export const CMD_WINS = 84;

/** The segment header: conv, cmd, frg, wnd, ts, sn, una, len — 24 bytes. */
export const OVERHEAD = 24;
export const MTU = 1032;
export const MSS = MTU - OVERHEAD;
export const WND = 64;
export const INTERVAL = 15;
const RTO_MIN = 30;
const RTO_DEF = 200;
const RTO_MAX = 60000;
const FAST_RESEND = 2;
const DEAD_LINK = 20;

const M = 0xffffffff;

function mask(v: number): number {
  return v >>> 0;
}

/** The signed distance of two sequence numbers across the wrap, as the protocol's own diff has it. */
export function diff(a: number, b: number): number {
  const d = ((a >>> 0) - (b >>> 0)) >>> 0;
  return d & 0x80000000 ? d - 0x100000000 : d;
}

function putLe32(buf: Uint8Array, off: number, v: number): void {
  putU32(buf, off, v);
}

export interface KcpSegment {
  conv: number;
  cmd: number;
  frg: number;
  wnd: number;
  ts: number;
  sn: number;
  una: number;
  data: Uint8Array;
}

export function encodeSegment(s: KcpSegment): Uint8Array {
  const out = new Uint8Array(OVERHEAD + s.data.length);
  putLe32(out, 0, s.conv);
  out[4] = s.cmd;
  out[5] = s.frg;
  putU16(out, 6, s.wnd);
  putLe32(out, 8, s.ts);
  putLe32(out, 12, s.sn);
  putLe32(out, 16, s.una);
  putLe32(out, 20, s.data.length);
  out.set(s.data, OVERHEAD);
  return out;
}

/** One decoded segment of a datagram: everything after the header is its payload. */
export interface DecodedSegment {
  conv: number;
  cmd: number;
  frg: number;
  wnd: number;
  ts: number;
  sn: number;
  una: number;
  data: Uint8Array;
}

export function *iterSegments(buf: Uint8Array): Generator<DecodedSegment> {
  let pos = 0;
  while (pos + OVERHEAD <= buf.length) {
    const conv = u32(buf, pos);
    const cmd = buf[pos + 4];
    const frg = buf[pos + 5];
    const wnd = u16(buf, pos + 6);
    const ts = u32(buf, pos + 8);
    const sn = u32(buf, pos + 12);
    const una = u32(buf, pos + 16);
    const ln = u32(buf, pos + 20);
    pos += OVERHEAD;
    if (ln > buf.length - pos) return;
    if (cmd !== CMD_PUSH && cmd !== CMD_ACK && cmd !== CMD_WASK && cmd !== CMD_WINS) return;
    yield { conv, cmd, frg, wnd, ts, sn, una, data: buf.slice(pos, pos + ln) };
    pos += ln;
  }
}

/** The conversation id a datagram belongs to, when it is long enough to hold a header. */
export function firstConv(buf: Uint8Array): number | null {
  return buf.length >= OVERHEAD ? u32(buf, 0) : null;
}

interface SndEntry {
  seg: KcpSegment;
  resendts: number;
  rto: number;
  fastack: number;
  xmit: number;
}

export interface KcpOptions {
  mtu?: number;
  sndWnd?: number;
  rcvWnd?: number;
  rcvQueueLimit?: number;
}

export class Kcp {
  readonly conv: number;
  readonly mtu: number;
  readonly mss: number;
  private readonly output: (data: Uint8Array) => void;
  private readonly sndWnd: number;
  private readonly rcvWnd: number;
  private rmtWnd = WND;
  private readonly rcvQueueLimit: number;
  private sndUna = 0;
  private sndNxt = 0;
  private rcvNxt = 0;
  private readonly sndQueue: Uint8Array[] = [];
  private sndBuf: SndEntry[] = [];
  private readonly rcvBuf = new Map<number, Uint8Array>();
  private readonly rcvQueue: Uint8Array[] = [];
  private readonly acklist: [number, number][] = [];
  private rxSrtt = 0;
  private rxRttval = 0;
  private rxRto = RTO_DEF;
  private current = 0;
  private tsFlush = 0;
  private probeWins = false;
  /** Set when a segment outlives DEAD_LINK transmissions — the link is gone. */
  dead = false;
  duplicates = 0;

  constructor(conv: number, output: (data: Uint8Array) => void, options: KcpOptions = {}) {
    this.conv = mask(conv);
    this.output = output;
    this.mtu = options.mtu ?? MTU;
    this.mss = this.mtu - OVERHEAD;
    this.sndWnd = options.sndWnd ?? WND;
    this.rcvWnd = options.rcvWnd ?? WND;
    this.rcvQueueLimit = options.rcvQueueLimit ?? WND;
  }

  /** Queues one message — larger than a segment it does not fit, the way the protocol has it. */
  send(msg: Uint8Array): void {
    if (msg.length > this.mss) throw new Error('message larger than one KCP segment');
    this.sndQueue.push(msg);
  }

  /** The next whole message the sender delivered, or null when the queue is empty. */
  recv(): Uint8Array | null {
    if (!this.rcvQueue.length) return null;
    const full = this.rcvQueue.length >= this.rcvWnd;
    const msg = this.rcvQueue.shift()!;
    this.moveToQueue();
    if (full && this.rcvQueue.length < this.rcvWnd) this.probeWins = true;
    return msg;
  }

  pendingMessages(): number {
    return this.rcvQueue.length;
  }

  /** The messages waiting in the send queue — the backpressure guard of a fast sender. */
  sendQueueLength(): number {
    return this.sndQueue.length;
  }

  private moveToQueue(): void {
    while (this.rcvBuf.has(this.rcvNxt) && this.rcvQueue.length < this.rcvQueueLimit) {
      this.rcvQueue.push(this.rcvBuf.get(this.rcvNxt)!);
      this.rcvBuf.delete(this.rcvNxt);
      this.rcvNxt = (this.rcvNxt + 1) & M;
    }
  }

  private wndUnused(): number {
    return Math.max(0, this.rcvWnd - this.rcvQueue.length);
  }

  private updateAck(rtt: number): void {
    if (this.rxSrtt === 0) {
      this.rxSrtt = rtt;
      this.rxRttval = Math.floor(rtt / 2);
    } else {
      const delta = Math.abs(rtt - this.rxSrtt);
      this.rxRttval = Math.floor((3 * this.rxRttval + delta) / 4);
      this.rxSrtt = Math.max(1, Math.floor((7 * this.rxSrtt + rtt) / 8));
    }
    const rto = this.rxSrtt + Math.max(INTERVAL, 4 * this.rxRttval);
    this.rxRto = Math.min(Math.max(RTO_MIN, rto), RTO_MAX);
  }

  private parseUna(una: number): void {
    this.sndBuf = this.sndBuf.filter((s) => diff(una, s.seg.sn) > 0);
    this.shrink();
  }

  private shrink(): void {
    this.sndUna = this.sndBuf.length ? this.sndBuf[0].seg.sn : this.sndNxt;
  }

  private parseAck(sn: number): void {
    if (diff(sn, this.sndUna) < 0 || diff(sn, this.sndNxt) >= 0) return;
    for (let i = 0; i < this.sndBuf.length; i++) {
      const s = this.sndBuf[i];
      if (s.seg.sn === sn) {
        this.sndBuf.splice(i, 1);
        break;
      }
      if (diff(sn, s.seg.sn) > 0) s.fastack += 1;
    }
    this.shrink();
  }

  /** Feeds one datagram in; the count of segments it held. */
  input(data: Uint8Array): number {
    let n = 0;
    for (const seg of iterSegments(data)) {
      if (seg.conv !== this.conv) continue;
      n += 1;
      this.rmtWnd = seg.wnd;
      this.parseUna(seg.una);
      if (seg.cmd === CMD_ACK) {
        const rtt = diff(this.current, seg.ts);
        if (rtt >= 0) this.updateAck(rtt);
        this.parseAck(seg.sn);
      } else if (seg.cmd === CMD_PUSH) {
        if (diff(seg.sn, (this.rcvNxt + this.rcvWnd) & M) < 0) {
          this.acklist.push([seg.sn, seg.ts]);
          if (diff(seg.sn, this.rcvNxt) >= 0 && !this.rcvBuf.has(seg.sn)) {
            this.rcvBuf.set(seg.sn, seg.data);
            this.moveToQueue();
          } else {
            this.duplicates += 1;
          }
        }
      } else if (seg.cmd === CMD_WASK) {
        this.probeWins = true;
      }
    }
    return n;
  }

  private seg(cmd: number, sn = 0, ts = 0, data: Uint8Array = new Uint8Array(0)): KcpSegment {
    return { conv: this.conv, cmd, frg: 0, wnd: this.wndUnused(), ts, sn, una: this.rcvNxt, data };
  }

  /** Puts the pending acknowledgements, window probes and retransmissions on the wire. */
  flush(): void {
    const chunks: Uint8Array[] = [];
    let buf: number[] = [];
    const emit = (raw: Uint8Array): void => {
      if (buf.length + raw.length > this.mtu && buf.length) {
        chunks.push(Uint8Array.from(buf));
        buf = [];
      }
      buf.push(...raw);
    };
    for (const [sn, ts] of this.acklist) emit(encodeSegment(this.seg(CMD_ACK, sn, ts)));
    this.acklist.length = 0;
    if (this.probeWins) {
      emit(encodeSegment(this.seg(CMD_WINS)));
      this.probeWins = false;
    }
    const cwnd = Math.min(this.sndWnd, this.rmtWnd);
    while (this.sndQueue.length && diff(this.sndNxt, (this.sndUna + cwnd) & M) < 0) {
      const msg = this.sndQueue.shift()!;
      const s = this.seg(CMD_PUSH, this.sndNxt, 0, msg);
      this.sndNxt = (this.sndNxt + 1) & M;
      this.sndBuf.push({ seg: s, resendts: 0, rto: 0, fastack: 0, xmit: 0 });
    }
    for (const entry of this.sndBuf) {
      let fire = false;
      if (entry.xmit === 0) {
        fire = true;
        entry.rto = this.rxRto;
        entry.resendts = (this.current + entry.rto) & M;
      } else if (diff(this.current, entry.resendts) >= 0) {
        fire = true;
        entry.rto += Math.floor(this.rxRto / 2);
        entry.resendts = (this.current + entry.rto) & M;
      } else if (entry.fastack >= FAST_RESEND) {
        fire = true;
        entry.fastack = 0;
        entry.resendts = (this.current + entry.rto) & M;
      }
      if (fire) {
        entry.xmit += 1;
        entry.seg.ts = this.current;
        entry.seg.wnd = this.wndUnused();
        entry.seg.una = this.rcvNxt;
        emit(encodeSegment(entry.seg));
        if (entry.xmit >= DEAD_LINK) this.dead = true;
      }
    }
    if (buf.length) chunks.push(Uint8Array.from(buf));
    for (const c of chunks) this.output(c);
  }

  /** One tick of the clock — the flush happens every INTERVAL ms, as the protocol's own timer has it. */
  update(nowMs: number): void {
    this.current = mask(nowMs);
    const d = diff(this.current, this.tsFlush);
    if (d >= 0 || d < -10000) {
      this.tsFlush = (this.current + INTERVAL) & M;
      this.flush();
    }
  }
}
