/**
 * The player surface — the app's own GwVideoPlayer vocabulary on top of the media session: the playback
 * commands and the statuses, the playback file the device pushes with its start and end, and the seek wire.
 * The wire: the seek travels as the switch-file record at the offset and the jump of the scaled position
 * (the app's REC_PLAYING_CMD_JUMP with its uJump2PTS — the subCmds 9, 15 and 17 of the playback channel),
 * the device answers the playback file with its boundaries (the user-data option 1 with its two 64-bit
 * words), and the status changes arrive as the notifies (the options 2, 8, 16 and 18). The talk, the speed,
 * the PTZ and the screenshot ride the player's own queue workers — their bytes stay inside the native, the
 * shapes are the app's. The names and the numbers are the app's own: PlayerStatus, GwPlaybackPlayer's
 * playbackControl commands and the onRecPlaybackStatus switch of libgwmediaplayer.so.
 */
import { putU64, u64 } from './bytes.js';
import {
  CALL_LIVE,
  CHANNEL_PLAYBACK,
  DEF_HD,
  buildUserData,
  liveParam,
  parseUserData,
  type UserData,
} from './mtp.js';
import type { MediaSession } from './media.js';

/** The playback commands of the app's own player — GwPlaybackPlayer's codes to nativePlaybackControl. */
export const PLAYBACK_CMD = { PAUSE: 2, RESUME: 3, SEEK: 4, NEXT: 5, SPEED: 8, SPEED_ALT: 9 } as const;

/** The player statuses — PlayerStatus of the app, 0 through 8. */
export const PLAYER_STATUS = {
  IDLE: 0,
  INITIALIZED: 1,
  PREPARING: 2,
  READY: 3,
  LOADING: 4,
  PLAY: 5,
  PAUSE: 6,
  STOP: 7,
  SEEKING: 8,
} as const;

/** The status names, in the order of the numbers. */
export const PLAYER_STATUS_NAMES: readonly string[] = ['idle', 'initialized', 'preparing', 'ready', 'loading', 'play', 'pause', 'stop', 'seeking'];

/** The user-data options of onRecPlaybackStatus — the device's playback pushes by their command byte. */
export const REC_OPTION = { FILE: 1, PREPARING: 2, IDLE: 8, NOTIFY: 14, INITIALIZED: 16, IDLE_END: 18 } as const;

/** The playback commands of the client — the subCmds the app's playbackControl writes on the playback channel. */
export const PLAYBACK_SUBCMD = { SWITCH_FILE: 9, JUMP: 15, POSITION: 17 } as const;

/** The playback file the device pushes: its start and end as the file's own 64-bit words. */
export interface PlaybackFile {
  startPos: bigint;
  endPos: bigint;
}

/** The command option of a user-data block — the byte at 7 the device's switch dispatches on. */
export function recOption(ud: UserData): number {
  return ud.subCmd;
}

/** The playback file push — null when the block is not the option-1 record on the playback channel. */
export function parsePlaybackFile(ud: UserData): PlaybackFile | null {
  if (ud.channel !== CHANNEL_PLAYBACK || ud.subCmd !== REC_OPTION.FILE) return null;
  const p = ud.payload;
  if (p.length < 16) return null;
  return { startPos: u64(p, 0), endPos: u64(p, 8) };
}

/** The jump of a seek — the app scales its position and writes it as the 64-bit PTS the player jumps to. */
export function buildJumpRecord(pts: bigint): Uint8Array {
  const payload = new Uint8Array(8);
  putU64(payload, 0, pts);
  return buildUserData(CHANNEL_PLAYBACK, PLAYBACK_SUBCMD.JUMP, payload);
}

/** The position record that follows the jump — the same scaled position the app writes with it. */
export function buildPositionRecord(pos: bigint): Uint8Array {
  const payload = new Uint8Array(8);
  putU64(payload, 0, pos);
  return buildUserData(CHANNEL_PLAYBACK, PLAYBACK_SUBCMD.POSITION, payload);
}

/** The events of the player — the status changes, the playback file and the errors. */
export interface PlayerEvents {
  onStatus?: (status: number) => void;
  onPlaybackFile?: (file: PlaybackFile) => void;
  onError?: (option: number, code: number) => void;
}

/**
 * The player over a media session: the live and the playback streams, the seek with its jump, the pause and
 * the resume, and the device's playback pushes. The talk, the speed, the PTZ and the screenshot ride the
 * app's own queue workers — their bytes are inside the native; this is the control surface the SDK has.
 */
export class GwPlayer {
  private readonly session: MediaSession;
  private readonly events: PlayerEvents;
  private statusValue: number = PLAYER_STATUS.IDLE;
  private file: PlaybackFile | null = null;
  private paused = false;

  constructor(session: MediaSession, events: PlayerEvents = {}) {
    this.session = session;
    this.events = events;
  }

  /** The player status — PLAYER_STATUS, fed by the device's pushes and the controls. */
  get status(): number {
    return this.statusValue;
  }

  /** The playback file the device pushed — its boundaries, when one came. */
  get playbackFile(): PlaybackFile | null {
    return this.file;
  }

  get isPaused(): boolean {
    return this.paused;
  }

  /** The live stream at the definition — the app's live param is the definition and its zero. */
  async playLive(definition: number = DEF_HD): Promise<void> {
    await this.session.openStream(CALL_LIVE, liveParam(definition));
    this.setStatus(PLAYER_STATUS.PLAY);
  }

  /** The recorded file — its descriptor comes from the record list; the file boundaries follow as a push. */
  async playPlayback(descriptor: Uint8Array): Promise<void> {
    this.file = null;
    await this.session.openPlayback(descriptor);
    this.setStatus(PLAYER_STATUS.LOADING);
  }

  /**
   * Seeks within the file — the switch at the offset, then the jump and the position of the scaled position
   * the app writes with it. The consumer scales its position the way the app does (mul, udiv, add).
   */
  seek(descriptor: Uint8Array, offsetS: number, pts?: bigint): void {
    this.session.switchFile(descriptor, offsetS);
    if (pts !== undefined) {
      this.session.sendUserDataRecord(buildJumpRecord(pts));
      this.session.sendUserDataRecord(buildPositionRecord(pts));
    }
    this.setStatus(PLAYER_STATUS.SEEKING);
  }

  /** Pauses the playback — the app's vSetPauseRecvData: the data stops entering the queue. */
  pause(): void {
    this.paused = true;
    this.session.setRecvPaused(true);
    this.setStatus(PLAYER_STATUS.PAUSE);
  }

  /** Resumes the playback. */
  resume(): void {
    this.paused = false;
    this.session.setRecvPaused(false);
    this.setStatus(PLAYER_STATUS.PLAY);
  }

  /** Stops the stream and the player. */
  stop(): void {
    this.session.closeStream();
    this.setStatus(PLAYER_STATUS.STOP);
  }

  /** Feeds a user-data body — the AV records the session queues carry the playback pushes inside them. */
  feedUserData(body: Uint8Array): void {
    const ud = parseUserData(body);
    const file = parsePlaybackFile(ud);
    if (file) {
      this.file = file;
      this.events.onPlaybackFile?.(file);
      return;
    }
    switch (ud.subCmd) {
      case REC_OPTION.PREPARING:
        this.setStatus(PLAYER_STATUS.PREPARING);
        break;
      case REC_OPTION.IDLE:
      case REC_OPTION.IDLE_END:
        this.setStatus(PLAYER_STATUS.IDLE);
        break;
      case REC_OPTION.INITIALIZED:
        this.setStatus(PLAYER_STATUS.INITIALIZED);
        break;
      default:
        break; // the notify (14) the app swallows, and the rest of the options
    }
  }

  private setStatus(status: number): void {
    if (status === this.statusValue) return;
    this.statusValue = status;
    this.events.onStatus?.(status);
  }
}
