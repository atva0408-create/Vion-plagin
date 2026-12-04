/**
 * The shapes of the ring watch: what a ring is, who says it, and what the watcher is configured with.
 */
import type { P2PAccount } from '@vionvision/gwell';

/** Who said the ring. */
export type RingSourceId = 'sound' | 'gwell' | 'hook' | 'manual';

/** One button press, as the watcher saw it. */
export interface RingEvent {
  source: RingSourceId;
  /** milliseconds since the epoch */
  at: number;
  /** what the source added: the RMS of a sound, the command of a device message, the caller of a hook */
  info?: string;
}

/** What the watcher tells its owner. */
export interface RingListener {
  /** a button was pressed (a ring, a doorbell, a call starting) */
  ring(event: RingEvent): void;
  /** the panel is calling right now — its own Gwell frames, when it is awake on the P2P side */
  calling?(devId: number): void;
  /** the P2P session is up or down */
  online?(ok: boolean, reason?: string): void;
}

/** The sound source: the panel's microphone through go2rtc and ffmpeg. */
export interface SoundOptions {
  /** the go2rtc base, e.g. https://127.0.0.1:2000 */
  go2rtc?: string;
  /** the go2rtc stream carrying the panel's microphone — its talk stream */
  stream?: string;
  /** the ffmpeg binary */
  ffmpeg?: string;
  /** the shell that runs the pipeline (it is a pipe of two processes) */
  shell?: string;
  /** the absolute RMS floor a sound must pass (s16le 8 kHz scale) */
  thresholdFloor?: number;
  /** the factor over the adaptive baseline (the median of the last seconds) */
  thresholdFactor?: number;
  /** how many 100 ms windows the baseline keeps */
  levels?: number;
  /** the baseline before enough windows are in */
  baseDefault?: number;
  /** how long the sound must stay loud to count as a ring */
  sustainMs?: number;
  /** the spawner of the pipeline — injectable for the specs */
  spawn?: (command: string) => { stdout: AsyncIterable<Buffer> | NodeJS.ReadableStream; kill(): void };
}

/** The Gwell source: the panel's own frames on the P2P session. */
export interface GwellOptions {
  /** a ready account, or the credentials to sign in with on start */
  account?: P2PAccount;
  email?: string;
  password?: string;
  region?: string;
  /** the Gwell device id of the panel */
  devId: number;
  /** the device password */
  devPassword: string;
  /** the device messages that ring, by their command byte; empty means every message from the panel rings */
  mesgCmds?: number[];
  /** the client factory — injectable for the specs */
  clientFactory?: (account: P2PAccount, devId: number, devPassword: string, listener: GwellListener) => GwellLike;
}

/** The slice of GwellClient the ring source uses. */
export interface GwellLike {
  start(): Promise<void>;
  stop(): Promise<void>;
  readonly alive: boolean;
}

/** The Gwell listener the ring source passes to its client. */
export interface GwellListener {
  mesg(devId: number, payload: Uint8Array): void;
  calling(devId: number): void;
  forward?(devId: number, body: Uint8Array): void;
  online(ok: boolean, reason?: string): void;
}

/** The hook source: an HTTP endpoint the panel's scripts (or anything) press. */
export interface HookOptions {
  port: number;
  /** when set, POST /ring must carry ?token=… equal to it */
  token?: string;
}

export interface RingWatcherOptions {
  listener: RingListener;
  /** a ring suppresses the next ones for this long — the call lasts (door_session's COOLDOWN_S was 90 s) */
  holdOffMs?: number;
  sound?: SoundOptions | false;
  gwell?: GwellOptions | false;
  hook?: HookOptions | false;
  /** the clock — injectable for the specs */
  now?: () => number;
}
