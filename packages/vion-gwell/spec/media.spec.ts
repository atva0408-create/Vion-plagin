// The media session end to end against a fake panel: the ping search, the stream control with its accept,
// the AV records, the file switch and the close. Run: npx tsx spec/media.spec.ts
import assert from 'node:assert/strict';

import { AVParser, videoUnits } from '../src/av.js';
import { putU16, putU32 } from '../src/bytes.js';
import { Kcp } from '../src/kcp.js';
import {
  CALL_LIVE,
  CHANNEL_PLAYBACK,
  SC_ACCEPT,
  SC_CLOSE,
  SC_READY,
  SC_START,
  STREAM_CONTROL_LEN,
  SUBCMD_SWITCH_FILE,
  TYPE_AV,
  TYPE_STREAM_CONTROL,
  buildRecord,
  buildStreamControl,
  liveParam,
  parseRecord,
  parseStreamControl,
  parseSwitchFile,
  parseUserData,
} from '../src/mtp.js';
import { MediaSession, type MediaPorts } from '../src/media.js';
import {
  PING,
  TYPE_DIRECT_CTRL,
  TYPE_DIRECT_DATA,
  TYPE_RELAY_CTRL_OUT,
  TYPE_RELAY_DATA_IN,
  buildPing,
  buildRelayFrame,
  controlConv,
  isCtrl,
  mediaConv,
  parsePing,
  parseRelayFrame,
  pongFor,
  type CallParams,
} from '../src/relay.js';
import { GwellError, type RemoteAddr } from '../src/util.js';
import { runTests, test } from './helpers.js';

const DEV_ID = 5752186;
const TERM_ID = 111;
const SID = 0x39;

const CP: CallParams = {
  linkId: 0x77,
  callerId: TERM_ID,
  calleeId: DEV_ID,
  callerPublic: { host: '10.0.0.1', port: 9000 },
  calleePublic: { host: '192.168.1.184', port: 8000 },
  relays: [{ serverId: 5, endpoint: { host: '1.2.3.4', port: 7000 } }],
};
const DIRECT: RemoteAddr = { address: '192.168.1.184', port: 8000 };

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function putLe64(b: Uint8Array, off: number, v: number): void {
  let x = BigInt(Math.trunc(v));
  for (let i = 0; i < 8; i++) {
    b[off + i] = Number(x & 0xffn);
    x >>= 8n;
  }
}

/** A video access unit: the magic, the 24-byte header, one slice and the NAL in the aux. */
function videoFrame(pts: number): Uint8Array {
  const slice = Uint8Array.from([1, 2, 3]);
  const aux = Uint8Array.from([0, 0, 0, 1, 0x65, 1]);
  const out = new Uint8Array(0x1c + 2 + slice.length + aux.length);
  out.set(Uint8Array.from([0xff, 0xff, 0xff, 0x88]), 0);
  out[4] = 0;
  out[5] = 0;
  putU16(out, 6, 1);
  putU32(out, 8, aux.length);
  putLe64(out, 12, pts);
  putLe64(out, 20, pts);
  putU16(out, 0x1c, slice.length);
  out.set(slice, 0x1e);
  out.set(aux, 0x1e + slice.length);
  return out;
}

/** The panel's side: the pings answered, the stream controlled, the records sent. */
class FakePeer {
  readonly ctrl: Kcp;
  readonly media: Kcp;
  session: MediaSession | null = null;
  readonly avBodies: Uint8Array[] = [];
  readySeen = false;
  closedSid: number | null = null;
  lastStartSid: number | null = null;
  switchSeen: { descriptor: Uint8Array; offsetS: number } | null = null;

  constructor() {
    this.ctrl = new Kcp(controlConv(CP), (d) => this.sendRaw(d));
    this.media = new Kcp(mediaConv(CP), (d) => this.sendRaw(d));
  }

  private sendRaw(data: Uint8Array): void {
    this.session?.onFrame(buildRelayFrame(TYPE_DIRECT_DATA, data), DIRECT);
  }

  /** What the session sent: a ping is answered, a data frame feeds the conversations. */
  feed(frame: Uint8Array): void {
    const f = parseRelayFrame(frame);
    if (isCtrl(f)) {
      const p = parsePing(f.payload);
      if (p !== null && p.sub === PING) {
        const viaRelay = f.destId !== null;
        const pong = buildPing(pongFor(p, TERM_ID, viaRelay));
        this.session?.onFrame(buildRelayFrame(viaRelay ? TYPE_RELAY_CTRL_OUT : TYPE_DIRECT_CTRL, pong, f.destId), DIRECT);
        return;
      }
      this.ctrl.input(f.payload);
    } else if (f.ftype === TYPE_DIRECT_DATA || f.ftype === TYPE_RELAY_DATA_IN) {
      this.ctrl.input(f.payload);
      this.media.input(f.payload);
    }
    this.pump();
  }

  private pump(): void {
    for (;;) {
      const m = this.ctrl.recv();
      if (m === null) break;
      this.onCtrlRecord(m);
    }
    for (;;) {
      const m = this.media.recv();
      if (m === null) break;
      this.onMediaRecord(m);
    }
    this.ctrl.update(Date.now());
    this.media.update(Date.now());
  }

  private onCtrlRecord(m: Uint8Array): void {
    let rec;
    try {
      rec = parseRecord(m);
    } catch {
      return;
    }
    if (rec.type !== TYPE_STREAM_CONTROL || rec.body.length !== STREAM_CONTROL_LEN) return;
    const sc = parseStreamControl(rec.body);
    if (sc.subCmd === SC_START) {
      this.lastStartSid = sc.sessionId;
      this.ctrl.send(buildRecord(TYPE_STREAM_CONTROL, buildStreamControl(sc.sessionId, SC_ACCEPT, sc.callType, sc.param, 0)));
    } else if (sc.subCmd === SC_CLOSE) {
      this.closedSid = sc.sessionId;
    }
  }

  private onMediaRecord(m: Uint8Array): void {
    let rec;
    try {
      rec = parseRecord(m);
    } catch {
      return;
    }
    if (rec.type === TYPE_STREAM_CONTROL) {
      const sc = parseStreamControl(rec.body);
      if (sc.subCmd === SC_READY) this.readySeen = true;
    } else if (rec.type === TYPE_AV) {
      try {
        const ud = parseUserData(rec.body);
        if (ud.channel === CHANNEL_PLAYBACK && ud.subCmd === SUBCMD_SWITCH_FILE) {
          this.switchSeen = parseSwitchFile(ud);
          return;
        }
      } catch {
        // not a user-data block — the AV frame body below
      }
      this.avBodies.push(rec.body);
    }
  }

  sendAv(body: Uint8Array): void {
    this.media.send(buildRecord(TYPE_AV, body, 0));
    this.pump();
  }

  sendClose(sid: number): void {
    this.ctrl.send(buildRecord(TYPE_STREAM_CONTROL, buildStreamControl(sid, SC_CLOSE, CALL_LIVE, new Uint8Array(8), 0)));
    this.pump();
  }
}

test('the session finds the path, opens the stream, reads the frames, switches and closes', async () => {
  const peer = new FakePeer();
  const session = new MediaSession(
    {
      send: (data) => peer.feed(data),
      rand: () => Uint8Array.from([SID, 0, 0, 0]),
      devId: DEV_ID,
      termId: TERM_ID,
      passwordEnc: 0xabcd,
    },
    CP,
  );
  peer.session = session;
  await session.start();
  assert.equal(peer.lastStartSid, null, 'only the pings went out');

  await session.openStream(CALL_LIVE, liveParam());
  assert.equal(session.stream, SID);
  assert.equal(peer.lastStartSid, SID);
  await sleep(60);
  assert.ok(peer.readySeen, 'the ready confirmation travelled');

  const body = videoFrame(42);
  peer.sendAv(body);
  const got = await session.read(2000);
  assert.ok(got, 'the frame arrived');
  const [item] = new AVParser().feed(got);
  assert.ok(item && 'slices' in item);
  const units = videoUnits([item]);
  assert.equal(units.length, 1);
  assert.ok(units[0].keyframe);
  assert.equal(units[0].pts, 42);

  const desc = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]);
  session.switchFile(desc, 30);
  await sleep(60);
  assert.ok(peer.switchSeen, 'the file switch travelled');
  assert.deepEqual([...peer.switchSeen.descriptor], [...desc]);
  assert.equal(peer.switchSeen.offsetS, 30);

  peer.sendClose(SID);
  const end = await session.read(2000);
  assert.equal(end, null, 'the close ended the stream');
  await session.close();
  assert.ok(session.closed);
});

test('the stream that is never accepted fails', async () => {
  const session = new MediaSession(
    {
      send: () => undefined,
      rand: () => Uint8Array.from([1, 0, 0, 0]),
      devId: DEV_ID,
      termId: TERM_ID,
      passwordEnc: 0,
    },
    CP,
  );
  await assert.rejects(session.openStream(CALL_LIVE, liveParam()), (error: unknown) => {
    assert.ok(error instanceof GwellError);
    assert.match(error.message, /did not accept the stream/);
    return true;
  });
  assert.equal(session.stream, null);
  await session.close();
});

void runTests();