// The gute frame, the device messages, the record and day lists, and the one RSA operation — against the vectors
// the Python implementation produces (spec/gute-vectors.json). Run: npx tsx spec/gute.spec.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { hex, unhex } from '../src/bytes.js';
import {
  buildDayListRequest, buildDescriptor, buildMesg, buildPlainFrame, buildRecordListRequest, checksum,
  decodeFrame, parseDayListReply, parseDescriptor, parseHeader, parseMesg, parseRecordListReply,
  parseRecordListRequest,
} from '../src/gute.js';
import { pkcs1V15Encrypt } from '../src/rsa.js';
import { runTests, test } from './helpers.js';

const vectors = JSON.parse(readFileSync(new URL('./gute-vectors.json', import.meta.url), 'utf8')) as {
  frames: { frame: string; checksum: number; header: [number, number, number, number, number, number, number, number[], number] }[];
  built: { frame: string; body: string; checksumOk: boolean }[];
  mesg: { body: string; env: [number, number, number, number, number]; payload: string }[];
  rec: {
    req: string; reqStart: string; reqEnd: string; reply: string; n: number; subs: [number, number];
    recs: [string, number, string, string][];
  };
  day: { req: string; reply: string; days: string[]; subs: [number, number] };
  desc: { desc: string; start: string; type: string };
  rsa: { modulus: string; data: string; ct: string; len: number };
  rsa2: { data: string; ct: string };
};

const fixedRand = (n: number): Uint8Array =>
  Uint8Array.from({ length: n }, (_, i) => ((i * 7 + 3) % 251) || 1);

test('the checksum and the header parse, byte for byte what the Python one reads', () => {
  for (const v of vectors.frames) {
    const f = unhex(v.frame);
    assert.equal(checksum(f), v.checksum);
    const h = parseHeader(f);
    assert.deepEqual(
      [h.subtype, h.length, h.senderId, h.w2, h.frameId, h.checksum, h.opt, [...h.optTail], h.magic],
      v.header,
    );
  }
});

test('a built frame decodes to its body, and its checksum stands', () => {
  for (const v of vectors.built) {
    const f = unhex(v.frame);
    assert.equal(u32At(f, 0x10), checksum(f), 'the checksum covers the header as built');
    const d = decodeFrame(f);
    assert.equal(hex(d.body), v.body);
    assert.equal(d.checksumOk, v.checksumOk);
  }
});

test('a frame built here parses back to the same header and body', () => {
  const body = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]);
  // mode 0: a plain frame stays as built; the ciphers are the vectors' business above
  const f = buildPlainFrame(0x27, body, { senderId: 0x11223344, frameId: 0x556677, opt: 0x04, optTail: Uint8Array.from([9, 8, 7]), w2: 0xaabbccdd });
  const h = parseHeader(f);
  assert.equal(h.subtype, 0x27);
  assert.equal(h.length, f.length);
  assert.equal(h.senderId, 0x11223344);
  assert.equal(h.frameId, 0x556677);
  assert.equal(h.w2, 0xaabbccdd);
  assert.equal(h.opt, 0x04);
  assert.deepEqual([...h.optTail], [9, 8, 7]);
  const d = decodeFrame(f);
  assert.equal(hex(d.body), hex(body));
});

test('the MESG envelope: built and parsed back, every word where the protocol puts it', () => {
  for (const v of vectors.mesg) {
    const { envelope, payload } = parseMesg(unhex(v.body));
    assert.deepEqual([envelope.devId, envelope.password, envelope.msgId, envelope.flag, envelope.length], v.env);
    assert.equal(hex(payload), v.payload);
    assert.equal(hex(buildMesg(envelope.devId, envelope.password, envelope.msgId, unhex(v.payload), envelope.flag)), v.body);
  }
});

test('the record-list request and reply, as the Python builds and reads them', () => {
  const req = buildRecordListRequest(new Date(vectors.rec.reqStart), new Date(vectors.rec.reqEnd));
  assert.equal(hex(req), vectors.rec.req);
  const back = parseRecordListRequest(unhex(vectors.rec.req));
  assert.equal(localIso(back.start), vectors.rec.reqStart);
  assert.equal(localIso(back.end), vectors.rec.reqEnd);

  const list = parseRecordListReply(unhex(vectors.rec.reply));
  assert.deepEqual([list.subCmd, list.option], vectors.rec.subs);
  assert.equal(list.recordings.length, vectors.rec.n);
  list.recordings.forEach((r, i) => {
    const [start, duration, recType, desc] = vectors.rec.recs[i];
    assert.equal(localIso(r.start), start);
    assert.equal(r.duration, duration);
    assert.equal(r.recType, recType);
    assert.equal(hex(r.descriptor), desc);
  });
});

test('the day-list request and reply', () => {
  assert.equal(hex(buildDayListRequest(new Date(2026, 11, 4), 7)), vectors.day.req);
  const list = parseDayListReply(unhex(vectors.day.reply));
  assert.deepEqual([list.subCmd, list.option], vectors.day.subs);
  assert.deepEqual(list.days.map((d) => localIso(d).slice(0, 10)), vectors.day.days);
});

test('the descriptor round-trips, month flags and all', () => {
  assert.equal(hex(buildDescriptor(new Date(2026, 11, 4, 21, 5, 6))), vectors.desc.desc);
  const back = parseDescriptor(unhex(vectors.desc.desc));
  assert.equal(localIso(back.start), vectors.desc.start);
  assert.equal(back.recType, vectors.desc.type);
});

test('the RSA operation encrypts to the same ciphertext with the same randomness', () => {
  const ct = pkcs1V15Encrypt(unhex(vectors.rsa.data), unhex(vectors.rsa.modulus), 3, fixedRand);
  assert.equal(hex(ct), vectors.rsa.ct);
  assert.equal(ct.length, vectors.rsa.len);
  assert.equal(hex(pkcs1V15Encrypt(unhex(vectors.rsa2.data), unhex(vectors.rsa.modulus), 3, fixedRand)), vectors.rsa2.ct);
});

function u32At(b: Uint8Array, off: number): number {
  return (b[off] | (b[off + 1] << 8) | (b[off + 2] << 16) | (b[off + 3] << 24)) >>> 0;
}

function localIso(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

void runTests();
