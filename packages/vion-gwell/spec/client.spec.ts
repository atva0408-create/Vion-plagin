// The whole session against a fake cloud and a fake panel: the meeting, the certify with its RSA key exchange,
// the heartbeat, the device queries with their answers, the pushed messages and calls, and the stop. The fake is
// the TS twin of the Python suite's fake_gwell.py server side. Run: npx tsx spec/client.spec.ts
import assert from 'node:assert/strict';
import { createSocket, type RemoteInfo, type Socket } from 'node:dgram';

import { hex, putU16, putU32, u16, u32 } from '../src/bytes.js';
import { GwellClient, type GwellListener } from '../src/client.js';
import { RC5, guteDecrypt, guteEncrypt, gwEncodePassword } from '../src/crypto.js';
import * as C from '../src/cloud.js';
import { buildVideoColorSet, buildVideoQualitySet, EXT_VIDEO_COLOR_SET, EXT_VIDEO_QUALITY_REPLY, EXT_VIDEO_QUALITY_SET } from '../src/commands.js';
import * as G from '../src/gute.js';
import { buildSetSetting, CMD_SET_SETTINGS, CMD_SETTINGS_REPLY } from '../src/settings.js';
import { flush, runTests, test } from './helpers.js';

const DEV_ID = 7000123;
const DEV_PW = '864213579';
const ACCOUNT: C.P2PAccount = {
  userId: -1500000123, sessionId1: 31337, sessionId2: 424242, code1: 987654, code2: 1357911,
  cloudUserId: '1234567890', cloudSessionId: 'sess-abc', accessId: 'acc-1', accessToken: 'tok', area: 'de', regRegion: 'RU',
};
const N = 0xda16789a925cb21e6a712bb3e8bd43b36996b19a8b0f2e3ca312da63ed29f1ea5ee676c0895c0e9d9a88608ce277e4502bc88318c8143126010b902f14a1eb69n;
const D = 0x916450670c3dcc1446f61d229b28d7ccf10f2111b20a1ed31761e6ed48c6a145aee11a29a714e8c4a590e091dc93df7be56030104ec16938e1bff41683b1558bn;
const TOKEN = 0xac71ac69;
const CAMERA_PORT = 41234;

const fixedRand = (n: number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => ((i * 13 + 7) % 251) || 1);

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n;
  let b = base % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return result;
}

function beOf(n: bigint, len: number): Uint8Array {
  const out = new Uint8Array(len);
  for (let i = len - 1; i >= 0; i--) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return out;
}

/** The fake cloud and panel in one: answers the meeting, certifies, keeps the session, answers the queries,
 *  and pushes the messages and calls the panel would push on a press. */
class FakeServer {
  readonly socket: Socket;
  port = 0;
  private key: RC5 | null = null;
  private fid = 0x5100;
  private peer: RemoteInfo | null = null;
  readonly seen: number[] = [];
  readonly mesgPayloads: Uint8Array[] = [];
  calls = 0;
  readonly records = [
    { at: new Date(2026, 10, 17, 9, 33, 10), duration: 60 },
    { at: new Date(2026, 10, 17, 8, 46, 51), duration: 236 },
  ];

  constructor(private readonly passwordEnc: number) {
    this.socket = createSocket('udp4');
  }

  async start(): Promise<void> {
    this.socket.on('message', (msg: Buffer, rinfo: RemoteInfo) => {
      this.peer = rinfo;
      this.onMessage(Uint8Array.from(msg), rinfo);
    });
    await new Promise<void>((res) => this.socket.bind(0, '127.0.0.1', () => res()));
    const info = this.socket.address();
    this.port = typeof info === 'object' ? info.port : 0;
  }

  stop(): void {
    this.socket.close();
  }

  // ---- the frames ----

  private frame(sub: number, body: Uint8Array, opt: number, word10?: number): Uint8Array {
    const plain = G.buildPlainFrame(sub, body, {
      senderId: C.termId(ACCOUNT),
      frameId: ++this.fid,
      opt: opt | 1, // mode 1: the frame subkey, as the Python fake builds its answers
      chk: word10,
    });
    return guteEncrypt(plain, null);
  }

  private frameSession(sub: number, body: Uint8Array, opt: number, word10?: number): Uint8Array {
    const plain = G.buildPlainFrame(sub, body, {
      senderId: C.termId(ACCOUNT),
      frameId: ++this.fid,
      opt: opt | 2, // mode 2: the session key
      chk: word10,
    });
    return guteEncrypt(plain, this.key);
  }

  private ack(plain: Uint8Array): void {
    const p = new Uint8Array(24);
    p.set(plain.subarray(0, 2), 0);
    putU16(p, 2, 24);
    p.set(plain.subarray(4, 16), 4);
    p[0x14] = (plain[0x14] & 3) | G.OPT_ACK;
    putU32(p, 0x10, G.checksum(p));
    this.send(guteEncrypt(p, this.key));
  }

  private send(data: Uint8Array): void {
    this.socket.send(data, this.peer?.port ?? 0, this.peer?.address ?? '127.0.0.1');
  }

  private decrypt(wire: Uint8Array): Uint8Array {
    const mode = wire[0x14] & 3;
    if (mode === 0) return wire;
    return guteDecrypt(wire, mode === 2 ? this.key : null);
  }

  private onMessage(data: Uint8Array, rinfo: RemoteInfo): void {
    const sub = data[1];
    this.seen.push(sub);
    if (sub === C.ST_LISTSRV) {
      const body = new Uint8Array(24);
      body[0] = 0x50;
      body[1] = 0x47;
      body[6] = 1;
      body[7] = 1;
      body[12] = 127;
      body[15] = 1;
      body[16] = (this.port >> 8) & 0xff; // the port of the server list is big-endian, as the protocol has it
      body[17] = this.port & 0xff;
      this.socket.send(this.frame(C.ST_LISTSRV_RESP, body, 0), rinfo.port, rinfo.address);
      return;
    }
    if (sub === C.ST_DETECT) {
      const dec = G.decodeFrame(data);
      const body = new Uint8Array(12);
      body.set(dec.body.subarray(0, 8), 0);
      putU16(body, 8, 6);
      putU16(body, 10, 6);
      this.socket.send(this.frame(C.ST_DETECT_RESP, body, G.OPT_RESP), rinfo.port, rinfo.address);
      return;
    }
    const p = this.decrypt(data);
    if (p[0x14] & G.OPT_ACK) return;
    if ((p[0x14] >> 2) & 1) this.ack(p);
    const body = p.slice(0x18, u16(p, 2));
    const fid = u32(p, 0x0c);
    const resp = (respSub: number, respBody: Uint8Array, session = false): void => {
      const wire = session
        ? this.frameSession(respSub, respBody, G.OPT_RESP | G.OPT_DATA, fid)
        : this.frame(respSub, respBody, G.OPT_RESP | G.OPT_DATA, fid);
      this.send(wire);
    };
    switch (sub) {
      case C.ST_CERTIFY: {
        assert.deepEqual([...body.slice(0, 8)], [...C.codeBytes(ACCOUNT)], 'the certify carries the codes');
        assert.deepEqual([...body.slice(8, 16)], [...C.sessionBytes(ACCOUNT)], 'and the session ids');
        const head = new Uint8Array(8);
        putU32(head, 0, TOKEN);
        putU16(head, 4, 64);
        putU16(head, 6, 512);
        resp(C.ST_CERTIFY_RESP, new Uint8Array([...head, ...beOf(N, 64)]));
        return;
      }
      case C.ST_UPDATE_KEY: {
        const tok = u32(body, 0);
        const hash = u32(body, 4);
        const klen = u16(body, 8);
        const ct = body.slice(10, 10 + klen);
        const m = beOf(modPow(BigInt('0x' + hex(ct)), D, N), 64);
        assert.equal(m[0], 0);
        assert.equal(m[1], 2);
        const nul = m.indexOf(0, 2);
        const material = m.slice(nul + 1);
        assert.equal(material.length, 32, 'the key material is 32 bytes');
        assert.equal(C.materialHash(material), hash, 'the material hash matches');
        assert.equal(tok, TOKEN);
        this.key = new RC5(material);
        resp(C.ST_UPDATE_KEY_RESP, new Uint8Array());
        return;
      }
      case C.ST_HEARTBEAT:
        resp(C.ST_HEARTBEAT_RESP, new Uint8Array(20), this.key !== null);
        return;
      case C.ST_QUERY_FRIENDS: {
        const rep = new Uint8Array(16);
        putU32(rep, 0, DEV_ID);
        putU32(rep, 4, 1);
        resp(C.ST_QUERY_FRIENDS_RESP, rep, true);
        return;
      }
      case C.ST_MESG: {
        const dest = u32(body, 0);
        const src = u32(body, 4);
        assert.equal(dest, DEV_ID);
        assert.ok(p[0x16] & 1, 'the message carries the password flag');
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
        putU32(out, 4, DEV_ID);
        putU16(out, 8, 0);
        putU16(out, 10, 0x48);
        putU32(out, 12, 0x473c);
        out.set(rep, 16);
        this.socket.send(this.frame(C.ST_MESG, out, G.OPT_DATA), rinfo.port, rinfo.address);
        return;
      }
      case C.ST_CALLING: {
        this.calls += 1;
        const link = u32(body, 0);
        const callee = u32(body, 12);
        assert.equal(callee, DEV_ID);
        assert.equal(u32(body, 0x50), this.passwordEnc, 'the call carries the encoded password');
        const cb = new Uint8Array(0x50 + 16);
        putU32(cb, 0, link);
        putU32(cb, 4, C.termId(ACCOUNT));
        putU32(cb, 12, DEV_ID);
        cb[0x34] = (CAMERA_PORT >> 8) & 0xff; // the ends carry their port big-endian, as the protocol has it
        cb[0x35] = CAMERA_PORT & 0xff;
        cb[0x38] = 127;
        cb[0x3b] = 1;
        putU16(cb, 0x4e, 1);
        putU32(cb, 0x50, 5101);
        putU16(cb, 0x5a, CAMERA_PORT + 1); // the relay table's port is little-endian there
        cb[0x5c] = 127;
        cb[0x5f] = 1;
        this.socket.send(this.frame(C.ST_CALL_PARAMS, cb, G.OPT_DATA), rinfo.port, rinfo.address);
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
      .sort((a, b) => b.at.getTime() - a.at.getTime());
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

  /** The settings answer: the ack and the one entry the request carried, echoed back. */
  private settingsReply(payload: Uint8Array): Uint8Array {
    const out = new Uint8Array(12);
    out[0] = CMD_SETTINGS_REPLY;
    out[1] = 1; // the result byte of a taken setting
    out[2] = 1;
    putU32(out, 4, u32(payload, 4));
    putU32(out, 8, u32(payload, 8));
    return out;
  }

  /** The bare result answer: the command byte and the result byte. */
  private simpleReply(cmd: number): Uint8Array {
    const out = new Uint8Array(2);
    out[0] = cmd;
    out[1] = 1;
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

  /** A message the panel pushes on its own — a press or an alarm. */
  pushMesg(cmd: number, payload: Uint8Array): void {
    const body = new Uint8Array(16 + 1 + payload.length);
    putU32(body, 0, C.termId(ACCOUNT));
    putU32(body, 4, DEV_ID);
    putU32(body, 12, 0x473d);
    body[16] = cmd;
    body.set(payload, 17);
    this.socket.send(this.frameSession(C.ST_MESG, body, G.OPT_DATA), this.peer?.port ?? 0, this.peer?.address ?? '127.0.0.1');
  }

  /** A calling frame the panel pushes on its own — the doorbell button. */
  pushCalling(link: number): void {
    const body = new Uint8Array(0x60);
    putU32(body, 0, link);
    putU32(body, 4, C.termId(ACCOUNT));
    putU32(body, 12, DEV_ID);
    body[0x16] |= 1;
    this.socket.send(this.frameSession(C.ST_CALLING, body, G.OPT_DATA), this.peer?.port ?? 0, this.peer?.address ?? '127.0.0.1');
  }
}

test('the whole session: the meeting, the certify, the queries, the pushes and the stop', async () => {
  const fake = new FakeServer(gwEncodePassword(864213579));
  await fake.start();
  const mesgs: [number, string][] = [];
  const calling: number[] = [];
  const online: boolean[] = [];
  const listener: Partial<GwellListener> = {
    mesg: (devId, payload) => mesgs.push([devId, hex(payload)]),
    calling: (devId) => calling.push(devId),
    online: (ok) => online.push(ok),
  };
  const client = new GwellClient(ACCOUNT, DEV_ID, DEV_PW, {
    hosts: ['p2p.test'],
    listsrvPort: fake.port,
    dns: async () => ['127.0.0.1'],
    rand: fixedRand,
    listener,
  });
  await client.start();
  await flush();
  assert.ok(client.alive, 'the session is up');
  assert.deepEqual(online, [true], 'the owner hears the session is up');

  assert.ok(fake.seen.includes(C.ST_LISTSRV));
  assert.ok(fake.seen.includes(C.ST_DETECT));
  assert.ok(fake.seen.includes(C.ST_CERTIFY));
  assert.ok(fake.seen.includes(C.ST_UPDATE_KEY));
  assert.ok(fake.seen.includes(C.ST_HEARTBEAT));
  assert.ok(fake.seen.includes(C.ST_QUERY_FRIENDS));

  const recs = await client.recordList(new Date(2026, 10, 17));
  assert.equal(recs.length, 2, 'both recordings of the day come back');
  assert.equal(recs[0].duration, 60);
  assert.equal(recs[0].recType, 'A');
  assert.equal(recs[1].duration, 236);
  assert.ok(fake.mesgPayloads.length >= 1, 'the query travelled as a device message');

  const days = await client.dayList(new Date(2026, 10, 17));
  assert.equal(days.length, 2);
  assert.equal(days[0].getFullYear(), 2026);
  assert.equal(days[0].getMonth(), 10);
  assert.equal(days[0].getDate(), 16);

  const cp = await client.callParams();
  assert.equal(cp.calleeId, DEV_ID);
  assert.equal(cp.calleePublic.port, CAMERA_PORT);
  assert.equal(cp.relays.length, 1);
  assert.equal(cp.relays[0].serverId, 5101);
  assert.equal(cp.relays[0].endpoint.port, CAMERA_PORT + 1);
  assert.equal(fake.calls, 1);

  fake.pushMesg(0x86, Uint8Array.from([1, 2, 3]));
  fake.pushCalling(0x77);
  // the pushes travel as real datagrams; on Windows they land through the IOCP, not on setImmediate turns
  await new Promise((resolve) => setTimeout(resolve, 120));
  // the query answers travelled through the same listener — the pushed message is the last of them
  assert.ok(mesgs.length >= 3, 'the query answers reached the owner too');
  assert.equal(mesgs[mesgs.length - 1][1], '86010203', 'the pushed message came through');
  assert.deepEqual(calling, [DEV_ID], 'the pushed call reached the owner');

  await client.stop();
  assert.ok(!client.alive, 'the session is down');
  assert.deepEqual(online, [true, false], 'the owner hears both ends of it');
  fake.stop();
});

test('the auto-answer: the panel rings and the client picks up on its own', async () => {
  const fake = new FakeServer(gwEncodePassword(864213579));
  await fake.start();
  const ringing: [number, number | undefined][] = [];
  const answered: number[] = [];
  const client = new GwellClient(ACCOUNT, DEV_ID, DEV_PW, {
    hosts: ['p2p.test'],
    listsrvPort: fake.port,
    dns: async () => ['127.0.0.1'],
    rand: fixedRand,
    autoAnswer: true,
    listener: {
      calling: (devId, channel) => ringing.push([devId, channel]),
      callAnswered: (params) => answered.push(params.linkId),
    },
  });
  await client.start();
  await flush();
  fake.pushCalling(0x77);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(ringing, [[DEV_ID, 0x77]], 'the owner hears the ring with its channel');
  assert.deepEqual(answered, [0x77], 'the auto-answer resolved the call parameters');
  assert.equal(fake.calls, 1, 'the answer travelled as a calling frame');
  await client.stop();
  fake.stop();
});

test('the manual answer: the owner takes the channel from the ring and answers', async () => {
  const fake = new FakeServer(gwEncodePassword(864213579));
  await fake.start();
  let ringed: [number, number | undefined] | null = null;
  const client = new GwellClient(ACCOUNT, DEV_ID, DEV_PW, {
    hosts: ['p2p.test'],
    listsrvPort: fake.port,
    dns: async () => ['127.0.0.1'],
    rand: fixedRand,
    listener: {
      calling: (devId, channel) => {
        ringed = [devId, channel];
      },
    },
  });
  await client.start();
  await flush();
  fake.pushCalling(0x77);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(ringed, [DEV_ID, 0x77], 'the ring carries the channel');
  const params = await client.answerCall(0x77);
  assert.equal(params.linkId, 0x77, 'the parameters come back keyed by the channel');
  assert.equal(params.calleeId, DEV_ID);
  await client.stop();
  fake.stop();
});

test('the volume and the buzzer refuse what the app does not carry', async () => {
  // the validation lives before the wire — an unstarted client throws on the bad values alone
  const client = new GwellClient(ACCOUNT, DEV_ID, DEV_PW, { hosts: ['p2p.test'], dns: async () => ['127.0.0.1'] });
  await assert.rejects(client.setVolume(10), RangeError);
  await assert.rejects(client.setVolume(-1), RangeError);
  await assert.rejects(client.setVolume(1.5), RangeError);
  await assert.rejects(client.setBuzzer(4), RangeError);
  await assert.rejects(client.setBuzzer(-1), RangeError);
});

test('the lamp, the IR LED and the LED status write their settings', async () => {
  const fake = new FakeServer(gwEncodePassword(864213579));
  await fake.start();
  const client = new GwellClient(ACCOUNT, DEV_ID, DEV_PW, {
    hosts: ['p2p.test'],
    listsrvPort: fake.port,
    dns: async () => ['127.0.0.1'],
    rand: fixedRand,
  });
  await client.start();
  await flush();
  await client.setLampStatus(true);
  await client.setIRLed(false);
  await client.setLedStatus(true);
  const wire = fake.mesgPayloads.map((p) => hex(p));
  assert.deepEqual(wire, [hex(buildSetSetting(34, 1)), hex(buildSetSetting(48, 0)), hex(buildSetSetting(49, 1))]);
  await client.stop();
  fake.stop();
});

test('the video quality and the colour write their commands', async () => {
  const fake = new FakeServer(gwEncodePassword(864213579));
  await fake.start();
  const client = new GwellClient(ACCOUNT, DEV_ID, DEV_PW, {
    hosts: ['p2p.test'],
    listsrvPort: fake.port,
    dns: async () => ['127.0.0.1'],
    rand: fixedRand,
  });
  await client.start();
  await flush();
  await client.setVideoQuality(3);
  await client.setVideoColor(true);
  const wire = fake.mesgPayloads.map((p) => hex(p));
  assert.deepEqual(wire, [hex(buildVideoQualitySet(3)), hex(buildVideoColorSet(1))]);
  await client.stop();
  fake.stop();
});

void runTests();
