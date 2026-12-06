/**
 * The AV demux — what the media stream is made of: the frames that carry the video (the aux bytes) and the
 * audio slices, the 28-byte header with its slice tables, the user-data blocks squeezed between them, and the
 * resync the parser does when a datagram boundary cuts a frame. A port of the `gwell` package's av.py
 * (ha-yoosee, MIT); the magic, the header layout and the NAL rules are its own.
 */
import { u16, u32 } from './bytes.js';
import { parseUserData, USER_DATA_LEN, type UserData } from './mtp.js';

export const AV_MAGIC = Uint8Array.from([0xff, 0xff, 0xff, 0x88]);
export const AV_HEADER_LEN = 0x1c;
export const MAX_SLICES = 64;
export const MAX_AUX = 0x200000;

export const PTYPE_DATA = 0;
export const PTYPE_HEADER_ONLY = 1;
export const PTYPE_FILE_START = 2;

/** The audio slices are 20 ms each — the step the per-slice timestamps are built from. */
export const AUDIO_SLICE_STEP_US = 20000;

function le64(b: Uint8Array, off: number): number {
  let lo = 0n;
  let hi = 0n;
  for (let i = 7; i >= 4; i--) hi = (hi << 8n) | BigInt(b[off + i] ?? 0);
  for (let i = 3; i >= 0; i--) lo = (lo << 8n) | BigInt(b[off + i] ?? 0);
  const v = (hi << 32n) | lo;
  // the signed 64-bit read: the sign bit folds back through two's complement
  return v >= 1n << 63n ? Number(v - (1n << 64n)) : Number(v);
}

export interface AVFrame {
  /** Where the frame started in the stream — the resync accounting. */
  offset: number;
  version: number;
  ptype: number;
  pts: number;
  pts2: number;
  slices: Uint8Array[];
  sliceTable2: number[] | null;
  video: Uint8Array;
}

export function videoCodecOf(version: number): string {
  return version & 0x10 ? 'hevc' : 'h264';
}

export function slicePtsOf(frame: Pick<AVFrame, 'pts2' | 'sliceTable2'>, i: number): number | null {
  return frame.sliceTable2 !== null ? null : frame.pts2 + i * AUDIO_SLICE_STEP_US;
}

export interface AVUserDataBlock {
  offset: number;
  data: UserData;
}

export type AVItem = AVFrame | AVUserDataBlock;

function isUserDataKind(ptype: number, n: number): boolean {
  return ptype === PTYPE_HEADER_ONLY || (ptype === PTYPE_FILE_START && n > MAX_SLICES);
}

export class AVParser {
  private buf = new Uint8Array(0);
  private base = 0;
  readonly maxAux: number;
  resyncs = 0;
  skipped = 0;

  constructor(maxAux = MAX_AUX) {
    this.maxAux = maxAux;
  }

  /** Feeds datagram bytes in; the frames the buffer now holds whole, come out. */
  feed(data: Uint8Array): AVItem[] {
    const next = new Uint8Array(this.buf.length + data.length);
    next.set(this.buf, 0);
    next.set(data, this.buf.length);
    this.buf = next;
    return this.parse(false);
  }

  /** The frames the stream ended with — whatever is left whole. */
  close(): AVItem[] {
    const out = this.parse(true);
    this.skipped += this.buf.length;
    this.base += this.buf.length;
    this.buf = new Uint8Array(0);
    return out;
  }

  private resyncAt(pos: number, start: number): number | null {
    for (let i = start; i + 4 <= this.buf.length; i++) {
      if (this.buf[i] === AV_MAGIC[0] && this.buf[i + 1] === AV_MAGIC[1] && this.buf[i + 2] === AV_MAGIC[2] && this.buf[i + 3] === AV_MAGIC[3]) {
        this.resyncs += 1;
        this.skipped += i - pos;
        return i;
      }
    }
    return null;
  }

  private parse(final: boolean): AVItem[] {
    const b = this.buf;
    const out: AVItem[] = [];
    let pos = 0;
    for (;;) {
      if (b.length - pos < 4) break;
      if (!(b[pos] === AV_MAGIC[0] && b[pos + 1] === AV_MAGIC[1] && b[pos + 2] === AV_MAGIC[2] && b[pos + 3] === AV_MAGIC[3])) {
        const q = this.resyncAt(pos, pos + 1);
        if (q === null) {
          const keep = Math.max(pos, b.length - 3);
          this.skipped += keep - pos;
          pos = keep;
          break;
        }
        pos = q;
        continue;
      }
      if (pos + AV_HEADER_LEN > b.length) break;
      const ver = b[pos + 4];
      const pt = b[pos + 5];
      const n = u16(b, pos + 6);
      const aux = u32(b, pos + 8);
      const pts = le64(b, pos + 12);
      const pts2 = le64(b, pos + 20);
      if (isUserDataKind(pt, n)) {
        out.push({ offset: this.base + pos, data: parseUserData(b.subarray(pos, pos + USER_DATA_LEN)) });
        pos += USER_DATA_LEN;
        continue;
      }
      if (n > MAX_SLICES) {
        this.skipped += 1;
        pos += 1;
        continue;
      }
      const tbl = pos + AV_HEADER_LEN;
      const end = tbl + 2 * n * (ver & 1 ? 2 : 1);
      let total: number | null = null;
      let lens: number[] = [];
      if (end <= b.length) {
        lens = [];
        for (let i = 0; i < n; i++) lens.push(u16(b, tbl + 2 * i));
        total = end - pos + lens.reduce((a, c) => a + c, 0) + aux;
      } else if (!final) {
        break;
      }
      if (total === null || total <= AV_HEADER_LEN || aux > this.maxAux || (final && pos + total > b.length)) {
        const q = this.resyncAt(pos, pos + 4);
        if (q === null) {
          if (final) break;
          const keep = Math.max(pos + 1, b.length - 3);
          this.skipped += keep - pos;
          pos = keep;
          break;
        }
        pos = q;
        continue;
      }
      if (pos + total > b.length) break;
      let table2: number[] | null = null;
      if (ver & 1) {
        table2 = [];
        for (let i = 0; i < n; i++) table2.push(u16(b, tbl + 2 * n + 2 * i));
      }
      let cur = end;
      const slices: Uint8Array[] = [];
      for (const ln of lens) {
        slices.push(b.slice(cur, cur + ln));
        cur += ln;
      }
      out.push({
        offset: this.base + pos,
        version: ver,
        ptype: pt,
        pts,
        pts2,
        slices,
        sliceTable2: table2,
        video: b.slice(cur, cur + aux),
      });
      pos += total;
    }
    this.buf = b.slice(pos);
    this.base += pos;
    return out;
  }
}

/** The whole stream at once — feed every chunk, then close. */
export function parseStream(chunks: readonly Uint8Array[]): AVItem[] {
  const p = new AVParser();
  const out: AVItem[] = [];
  for (const c of chunks) out.push(...p.feed(c));
  out.push(...p.close());
  return out;
}

/** The NAL type numbers of one access unit, h264 or hevc. */
export function nalTypes(au: Uint8Array, codec = 'h264'): number[] {
  const out: number[] = [];
  const n = au.length;
  let i = 0;
  for (;;) {
    i = au.indexOf(0, i);
    if (i < 0 || i + 3 >= n) return out;
    if (au[i + 1] === 0 && au[i + 2] === 1) {
      const h = au[i + 3];
      out.push(codec === 'hevc' ? (h >> 1) & 0x3f : h & 0x1f);
      i += 3;
    } else {
      i += 1;
    }
  }
}

export function isKeyframe(au: Uint8Array, codec = 'h264'): boolean {
  const t = nalTypes(au, codec);
  if (codec === 'hevc') return t.some((x) => x >= 16 && x <= 21);
  return t.includes(5);
}

export interface VideoUnit {
  pts: number;
  data: Uint8Array;
  keyframe: boolean;
  codec: string;
}

export interface AudioUnit {
  pts: number;
  frames: Uint8Array[];
}

/** The video access units of a parsed stream, with their keyframe marks. */
export function videoUnits(items: readonly AVItem[]): VideoUnit[] {
  const out: VideoUnit[] = [];
  for (const it of items) {
    if ('slices' in it && it.video.length) {
      const codec = videoCodecOf(it.version);
      out.push({ pts: it.pts, data: it.video, keyframe: isKeyframe(it.video, codec), codec });
    }
  }
  return out;
}

/**
 * The audio units of a parsed stream — the frames without video aux, their slices being the 20 ms audio
 * frames. ha-yoosee builds these in its camera; the port keeps the shape the audio encoder feeds from.
 */
export function audioUnits(items: readonly AVItem[]): AudioUnit[] {
  const out: AudioUnit[] = [];
  for (const it of items) {
    if ('slices' in it && !it.video.length && it.slices.length) {
      out.push({ pts: it.pts, frames: it.slices });
    }
  }
  return out;
}
