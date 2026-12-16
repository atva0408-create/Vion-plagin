// The player surface — the vocabulary tables, the playback file push, the seek records and the controls.
// Run: npx tsx spec/player.spec.ts
import assert from 'node:assert/strict';

import { putU64, u64 } from '../src/bytes.js';
import { CALL_LIVE, CHANNEL_PLAYBACK, DEF_HD, buildUserData, liveParam, parseUserData } from '../src/mtp.js';
import type { MediaSession } from '../src/media.js';
import {
  GwPlayer,
  PLAYBACK_CMD,
  PLAYBACK_SUBCMD,
  PLAYER_STATUS,
  PLAYER_STATUS_NAMES,
  REC_OPTION,
  buildJumpRecord,
  buildPositionRecord,
  parsePlaybackFile,
  recOption,
} from '../src/player.js';
import { runTests, test } from './helpers.js';

/** The recording session — the calls the player makes, with their arguments. */
class FakeSession {
  readonly calls: [string, unknown[]][] = [];
  readonly records: Uint8Array[] = [];
  private recvPaused = false;

  openStream(callType: number, param: Uint8Array): Promise<void> {
    this.calls.push(['openStream', [callType, param]]);
    return Promise.resolve();
  }

  openPlayback(descriptor: Uint8Array): Promise<void> {
    this.calls.push(['openPlayback', [descriptor]]);
    return Promise.resolve();
  }

  switchFile(descriptor: Uint8Array, offsetS = 0): void {
    this.calls.push(['switchFile', [descriptor, offsetS]]);
  }

  sendUserDataRecord(userData: Uint8Array): void {
    this.records.push(userData);
  }

  setRecvPaused(paused: boolean): void {
    this.recvPaused = paused;
    this.calls.push(['setRecvPaused', [paused]]);
  }

  closeStream(): void {
    this.calls.push(['closeStream', []]);
  }

  get recv(): boolean {
    return this.recvPaused;
  }
}

test('the playback commands and the statuses are the app’s own', () => {
  assert.deepEqual({ ...PLAYBACK_CMD }, { PAUSE: 2, RESUME: 3, SEEK: 4, NEXT: 5, SPEED: 8, SPEED_ALT: 9 });
  assert.deepEqual({ ...PLAYER_STATUS }, { IDLE: 0, INITIALIZED: 1, PREPARING: 2, READY: 3, LOADING: 4, PLAY: 5, PAUSE: 6, STOP: 7, SEEKING: 8 });
  assert.equal(PLAYER_STATUS_NAMES.length, 9);
  assert.equal(PLAYER_STATUS_NAMES[PLAYER_STATUS.PLAY], 'play');
  assert.equal(PLAYER_STATUS_NAMES[PLAYER_STATUS.SEEKING], 'seeking');
  assert.deepEqual({ ...REC_OPTION }, { FILE: 1, PREPARING: 2, IDLE: 8, NOTIFY: 14, INITIALIZED: 16, IDLE_END: 18 });
  assert.deepEqual({ ...PLAYBACK_SUBCMD }, { SWITCH_FILE: 9, JUMP: 15, POSITION: 17 });
});

test('the playback file push reads its two 64-bit boundaries', () => {
  const payload = new Uint8Array(16);
  putU64(payload, 0, 1234567890123n);
  putU64(payload, 8, 98765432109n);
  const parsed = parseUserData(buildUserData(CHANNEL_PLAYBACK, REC_OPTION.FILE, payload));
  assert.equal(recOption(parsed), REC_OPTION.FILE);
  assert.deepEqual(parsePlaybackFile(parsed), { startPos: 1234567890123n, endPos: 98765432109n });
  const other = parseUserData(buildUserData(CHANNEL_PLAYBACK, REC_OPTION.PREPARING, payload));
  assert.equal(parsePlaybackFile(other), null, 'only the option-1 block is the file push');
  const wrongChannel = parseUserData(buildUserData(1, REC_OPTION.FILE, payload));
  assert.equal(parsePlaybackFile(wrongChannel), null, 'only the playback channel carries it');
  const short = parseUserData(buildUserData(CHANNEL_PLAYBACK, REC_OPTION.FILE, new Uint8Array(12)));
  assert.equal(parsePlaybackFile({ ...short, payload: short.payload.subarray(0, 12) }), null, 'a short payload is not a file');
});

test('the jump and the position records carry the 64-bit position', () => {
  const pts = 0x0102030405060708n;
  const jump = parseUserData(buildJumpRecord(pts));
  assert.equal(jump.channel, CHANNEL_PLAYBACK);
  assert.equal(jump.subCmd, PLAYBACK_SUBCMD.JUMP);
  assert.equal(u64(jump.payload, 0), pts);
  const pos = parseUserData(buildPositionRecord(pts));
  assert.equal(pos.subCmd, PLAYBACK_SUBCMD.POSITION);
  assert.equal(u64(pos.payload, 0), pts);
});

test('the player drives the session — the live, the playback, the seek, the pause and the stop', async () => {
  const fake = new FakeSession();
  const player = new GwPlayer(fake as unknown as MediaSession);
  const desc = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]);

  await player.playLive(DEF_HD);
  assert.deepEqual(fake.calls[0], ['openStream', [CALL_LIVE, liveParam(DEF_HD)]]);
  assert.equal(player.status, PLAYER_STATUS.PLAY);

  await player.playPlayback(desc);
  assert.deepEqual(fake.calls[1], ['openPlayback', [desc]]);
  assert.equal(player.status, PLAYER_STATUS.LOADING);

  player.seek(desc, 30, 90000n);
  assert.deepEqual(fake.calls[2], ['switchFile', [desc, 30]]);
  assert.equal(fake.records.length, 2);
  assert.equal(parseUserData(fake.records[0]).subCmd, PLAYBACK_SUBCMD.JUMP);
  assert.equal(parseUserData(fake.records[1]).subCmd, PLAYBACK_SUBCMD.POSITION);
  assert.equal(player.status, PLAYER_STATUS.SEEKING);

  player.pause();
  assert.ok(player.isPaused);
  assert.ok(fake.recv, 'the pause stops the data');
  assert.equal(player.status, PLAYER_STATUS.PAUSE);
  player.resume();
  assert.ok(!player.isPaused);
  assert.ok(!fake.recv);
  assert.equal(player.status, PLAYER_STATUS.PLAY);

  player.stop();
  assert.deepEqual(fake.calls.at(-1), ['closeStream', []]);
  assert.equal(player.status, PLAYER_STATUS.STOP);
});

test('the device pushes feed the player — the file and the statuses', () => {
  const fake = new FakeSession();
  const files: string[] = [];
  const statuses: number[] = [];
  const player = new GwPlayer(fake as unknown as MediaSession, {
    onPlaybackFile: (f) => files.push(`${f.startPos}-${f.endPos}`),
    onStatus: (s) => statuses.push(s),
  });
  const payload = new Uint8Array(16);
  putU64(payload, 0, 100n);
  putU64(payload, 8, 900n);
  player.feedUserData(buildUserData(CHANNEL_PLAYBACK, REC_OPTION.FILE, payload));
  assert.deepEqual(player.playbackFile, { startPos: 100n, endPos: 900n });
  assert.deepEqual(files, ['100-900']);

  player.feedUserData(buildUserData(CHANNEL_PLAYBACK, REC_OPTION.PREPARING, new Uint8Array(8)));
  assert.equal(player.status, PLAYER_STATUS.PREPARING);
  player.feedUserData(buildUserData(CHANNEL_PLAYBACK, REC_OPTION.INITIALIZED, new Uint8Array(8)));
  assert.equal(player.status, PLAYER_STATUS.INITIALIZED);
  player.feedUserData(buildUserData(CHANNEL_PLAYBACK, REC_OPTION.IDLE, new Uint8Array(8)));
  assert.equal(player.status, PLAYER_STATUS.IDLE);
  player.feedUserData(buildUserData(CHANNEL_PLAYBACK, REC_OPTION.NOTIFY, new Uint8Array(8)));
  assert.equal(player.status, PLAYER_STATUS.IDLE, 'the notify leaves the status alone');
  assert.deepEqual(statuses, [PLAYER_STATUS.PREPARING, PLAYER_STATUS.INITIALIZED, PLAYER_STATUS.IDLE]);
});

void runTests();