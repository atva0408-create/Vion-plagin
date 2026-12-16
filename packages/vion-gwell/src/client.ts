/**
 * The P2P session of one panel: the meeting with the servers, the certify and its key exchange, the heartbeat,
 * the device messages (queries with their answers, the presses and alarms the panel pushes), the call
 * handshake and the media session over it. A port of the `gwell` package's client.py (ha-yoosee, MIT) on
 * node:dgram; the media path lives in media.ts and kcp.ts/mtp.ts/av.ts.
 */
import { randomFillSync } from 'node:crypto';
import { createSocket, type RemoteInfo, type Socket } from 'node:dgram';
import { lookup } from 'node:dns/promises';

import { entryPwd, gwEncodePassword } from './crypto.js';
import { GwellError, SessionExpired, TimedOut, deferred, raceAny, withTimeout, type Deferred, type RemoteAddr } from './util.js';
import { MediaSession } from './media.js';
import {
  HEARTBEAT_INTERVAL_MS,
  LISTSRV_PORT,
  P2P_HOSTS,
  ST_CALLING,
  ST_CALL_PARAMS,
  ST_CERTIFY_RESP,
  ST_DETECT_RESP,
  ST_HEARTBEAT_RESP,
  ST_LISTSRV_RESP,
  ST_MESG,
  ST_QUERY_FRIENDS_RESP,
  ST_SRV_FORWARD,
  ST_UPDATE_KEY_RESP,
  GuteCodec,
  buildCalling,
  buildCertify,
  buildDetect,
  buildHeartbeat,
  buildInitInfo,
  buildKeyMaterial,
  buildListsrf,
  buildMesgAck,
  buildQueryFriends,
  buildRemoteMsg,
  buildUpdateKey,
  isAck,
  isResp,
  parseCertifyResp,
  parseDetectReply,
  parseListsrfReply,
  parseQueryFriendsResp,
  parseRemoteMsg,
  termId,
  type Frame,
  type FriendStatus,
  type P2PAccount,
  type Rand,
} from './cloud.js';
import {
  CMD_DAY_LIST,
  CMD_RECORD_LIST_REPLY,
  HEADER_LEN,
  MODE_STATIC,
  buildDayListRequest,
  buildRecordListRequest,
  parseDayListReply,
  parseRecordListReply,
  type Recording,
} from './gute.js';
import { parseCallParams, type CallParams } from './relay.js';
import {
  EXT_ALARM_CENTRE_REPLY,
  EXT_DELETE_ALARM_ID_REPLY,
  EXT_GPIO_REPLY,
  EXT_LANGUAGE_REPLY,
  EXT_SD_FORMAT,
  EXT_SD_INFO,
  EXT_SENSOR,
  EXT_VIDEO_COLOR_SET,
  EXT_VIDEO_QUALITY_REPLY,
  buildAlarmCentreGet,
  buildAlarmCentreSet,
  buildCustomCommand,
  buildDoorOpen,
  buildGpioGet,
  buildGpioSet,
  buildLanguageGet,
  buildLanguageSet,
  buildMessage,
  buildSensorSwitches,
  buildSetReceiveDoorbell,
  buildSdFormat,
  buildSdInfo,
  buildVideoColorSet,
  buildVideoQualitySet,
  parseAlarmCentreReply,
  parseDeleteAlarmIdReply,
  parseGpioReply,
  parseLanguageReply,
  parseSensorReply,
  parseSdInfo,
  type AlarmCentreReply,
  type LanguageReply,
  type SdInfo,
} from './commands.js';
import { COLOR_MODE } from './light.js';
import {
  BUZZER,
  SETTING_TYPE,
  VOLUME_MAX,
  VOLUME_MIN,
  buildCancelUpdate,
  buildCheckUpdate,
  buildClearDefenceGroup,
  buildDoUpdate,
  buildGetAlarmAccounts,
  buildGetDefence,
  buildGetEmail,
  buildGetSettings,
  buildGetTime,
  buildGetVersion,
  buildGetWifiList,
  buildSetAlarmAccounts,
  buildSetDefence,
  buildSetEmail,
  buildSetSetting,
  buildSetTime,
  buildSetWifi,
  deviceStatusFromReply,
  parseAlarmAccountsReply,
  parseCustomCmd,
  parseDefenceReply,
  parseEmailReply,
  parseMessagePush,
  parseSettingsReply,
  parseSimpleResult,
  parseTimeReply,
  parseUpdateCheckReply,
  parseUpdateDoReply,
  parseVersionReply,
  parseWifiListReply,
  CMD_ALARM_ACCOUNTS_REPLY,
  CMD_CANCEL_UPDATE_REPLY,
  CMD_DEFENCE_REPLY,
  CMD_CHECK_UPDATE_REPLY,
  CMD_CUSTOM_REPLY,
  CMD_DO_UPDATE_REPLY,
  CMD_EMAIL_REPLY,
  CMD_MESSAGE_PUSH,
  CMD_SETTINGS_REPLY,
  CMD_TIME_REPLY,
  CMD_VERSION_REPLY,
  CMD_WIFI_LIST_REPLY,
  type AlarmAccountsReply,
  type DefenceReply,
  type DeviceStatus,
  type DeviceTime,
  type EmailReply,
  type MessagePush,
  type SettingsReply,
  type UpdateCheckReply,
  type UpdateDoReply,
  type VersionReply,
  type WifiListReply,
} from './settings.js';

const RETRY_MS = 1000;
const MESG_TIMEOUT_MS = 8000;
const CALL_TIMEOUT_MS = 10_000;
const RECORD_PAGE = 64;
const RECORD_MAX_PAGES = 30;

export { GwellError, SessionExpired } from './util.js';
export type { RemoteAddr } from './util.js';

const u32At = (b: Uint8Array, off: number): number => (b[off] | (b[off + 1] << 8) | (b[off + 2] << 16) | ((b[off + 3] << 24) >>> 0)) >>> 0;

const hexOf = (b: Uint8Array): string => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('hex');

const key = (sub: number, fid: number): string => `${sub}:${fid}`;

/** What the session tells its owner: the presses and alarms of the panel, the calls it starts, and the link itself. */
export interface GwellListener {
  /** A message the panel pushed: payload[0] is its command byte. The query answers arrive here too. */
  mesg(devId: number, payload: Uint8Array): void;
  /**
   * The panel is calling — the doorbell button usually arrives as this. `channel` is the link the panel
   * assigned to the call; `answerCall` picks the call up with it.
   */
  calling(devId: number, channel?: number): void;
  /** The answer to an incoming call arrived with the media parameters — the auto-answer path ends here. */
  callAnswered?(params: CallParams): void;
  /** A frame the server forwarded from the panel (SRV_FORWARD), the raw body. */
  forward?(devId: number, body: Uint8Array): void;
  /** The session is up or down again. */
  online(ok: boolean, reason?: string): void;
}

export interface GwellClientOptions {
  listener?: Partial<GwellListener>;
  hosts?: readonly string[];
  listsrvPort?: number;
  bindPort?: number;
  heartbeatMs?: number;
  rand?: Rand;
  dns?: (host: string) => Promise<string[]>;
  log?: (message: string) => void;
  /** When the panel calls on its own — the doorbell — answer for it instead of waiting for the owner. */
  autoAnswer?: boolean;
}

export interface ReliableOptions {
  needAck?: boolean;
  needResp?: number;
  tries?: number;
}

/**
 * The live session with one panel: it meets the P2P servers, keeps itself certified and alive, and turns the
 * frames into the queries and the events above. One panel per session; the media is not part of it yet.
 */
export class GwellClient {
  readonly account: P2PAccount;
  readonly devId: number;
  readonly codec: GuteCodec;

  private readonly entry: number;
  private readonly passwordEnc: number;
  private readonly hosts: readonly string[];
  private readonly listsrvPort: number;
  private readonly bindPort: number;
  private readonly heartbeatMs: number;
  private readonly rand: Rand;
  private readonly dnsFn: (host: string) => Promise<string[]>;
  private readonly logFn: (message: string) => void;
  private readonly autoAnswer: boolean;
  private readonly listener: GwellListener;

  private server: RemoteAddr | null = null;
  private serverTag = new Uint8Array(2);
  private readonly startTime = Math.floor(Date.now() / 1000);
  private socket: Socket | null = null;
  private readonly acks = new Map<string, Deferred<Frame>>();
  private readonly resps = new Map<string, Deferred<Frame>>();
  private listsrvFut: Deferred<Uint8Array> | null = null;
  private detectFut: Deferred<RemoteAddr> | null = null;
  private readonly mesgWaiters = new Map<number, Deferred<Uint8Array>>();
  private readonly callWaiters = new Map<number, Deferred<CallParams>>();
  private media: MediaSession | null = null;
  private mesgTail: Promise<unknown> = Promise.resolve();
  private heartbeat: Promise<void> | null = null;
  private sleepWake: (() => void) | null = null;
  private stopped = true;
  private registered = false;

  constructor(account: P2PAccount, devId: number, devicePassword: string, options: GwellClientOptions = {}) {
    this.account = account;
    this.devId = devId;
    this.entry = entryPwd(devicePassword);
    this.passwordEnc = gwEncodePassword(this.entry);
    this.hosts = options.hosts ?? P2P_HOSTS;
    this.listsrvPort = options.listsrvPort ?? LISTSRV_PORT;
    this.bindPort = options.bindPort ?? 0;
    this.heartbeatMs = options.heartbeatMs ?? HEARTBEAT_INTERVAL_MS;
    this.rand = options.rand ?? ((n: number) => randomFillSync(new Uint8Array(n)));
    this.dnsFn = options.dns ?? (async (host: string) => (await lookup(host, { family: 4, all: true })).map((a) => a.address));
    this.logFn = options.log ?? (() => undefined);
    this.autoAnswer = options.autoAnswer ?? false;
    const noop = (): void => undefined;
    this.listener = {
      mesg: options.listener?.mesg ?? noop,
      calling: options.listener?.calling ?? noop,
      callAnswered: options.listener?.callAnswered ?? noop,
      forward: options.listener?.forward ?? noop,
      online: options.listener?.online ?? noop,
    };
    this.codec = new GuteCodec(account, this.rand);
  }

  get alive(): boolean {
    return this.socket !== null && this.registered;
  }

  /** Binds the socket, meets the servers, certifies the session and starts the heartbeat. */
  async start(): Promise<void> {
    this.stopped = false;
    const socket = createSocket('udp4');
    socket.on('message', (msg: Buffer, rinfo: RemoteInfo) => {
      try {
        this.onDatagram(Uint8Array.from(msg), { address: rinfo.address, port: rinfo.port });
      } catch (error) {
        this.logFn(`dropping a datagram: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
    socket.on('error', (error: Error) => this.logFn(`socket: ${error.message}`));
    await new Promise<void>((res) => {
      socket.bind(this.bindPort, () => res());
    });
    this.socket = socket;
    try {
      await this.bootstrap();
    } catch (error) {
      await this.stop();
      throw error;
    }
    this.setRegistered(true);
    this.heartbeat = this.heartbeatLoop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.setRegistered(false);
    const wake = this.sleepWake;
    this.sleepWake = null;
    wake?.();
    const hb = this.heartbeat;
    this.heartbeat = null;
    await hb?.catch(() => undefined);
    const media = this.media;
    this.media = null;
    await media?.close().catch(() => undefined);
    this.acks.clear();
    this.resps.clear();
    this.mesgWaiters.clear();
    this.callWaiters.clear();
    this.socket?.close();
    this.socket = null;
    this.server = null;
  }

  // ---- the meeting ----

  private async bootstrap(): Promise<void> {
    const ips: string[] = [];
    for (const host of this.hosts) {
      try {
        for (const ip of await this.dnsFn(host)) if (!ips.includes(ip)) ips.push(ip);
      } catch {
        // a host that does not resolve is simply not a server today
      }
    }
    if (!ips.length) throw new GwellError('no p2p bootstrap host resolved');

    this.listsrvFut = deferred<Uint8Array>();
    const listsrf = buildListsrf(this.codec);
    let body: Uint8Array | null = null;
    for (let round = 0; round < 3 && body === null; round++) {
      for (const ip of ips) this.sendto(listsrf, { address: ip, port: this.listsrvPort });
      try {
        body = await withTimeout(this.listsrvFut.promise, RETRY_MS * 2);
      } catch {
        if (round === 2) throw new GwellError('no p2p server list');
      }
    }
    if (!body) throw new GwellError('no p2p server list');
    const servers = parseListsrfReply(body);
    this.serverTag = body.slice(0, 2);
    if (!servers.length) throw new GwellError('empty p2p server list');

    this.detectFut = deferred<RemoteAddr>();
    for (let round = 0; round < 3 && !this.detectFut.done; round++) {
      const detect = buildDetect(this.codec, Date.now());
      for (const s of servers) this.sendto(detect[1], { address: s.host, port: s.port });
      try {
        this.server = await withTimeout(this.detectFut.promise, RETRY_MS * 2);
      } catch {
        if (round === 2) throw new GwellError('no p2p server answered');
      }
    }

    // the certify runs beside the init info and the first heartbeat, as in the Python client
    const certify = this.certify();
    const initInfo = buildInitInfo(this.codec);
    await this.sendReliable(initInfo[0], initInfo[1], { needAck: false });
    const beat = buildHeartbeat(this.codec, this.serverTag);
    await this.sendReliable(beat[0], beat[1], { needResp: ST_HEARTBEAT_RESP });
    await certify;
    const friends = buildQueryFriends(this.codec, [this.devId]);
    void this.sendReliable(friends[0], friends[1], { needResp: ST_QUERY_FRIENDS_RESP, tries: 2 }).catch((error: unknown) =>
      this.logFn(`query friends: ${error instanceof Error ? error.message : String(error)}`),
    );
  }

  private async certify(): Promise<void> {
    this.codec.mode = MODE_STATIC;
    this.codec.sessionKey = null;
    const cf = buildCertify(this.codec);
    const respF = await this.sendReliable(cf[0], cf[1], { needAck: true, needResp: ST_CERTIFY_RESP });
    if (!respF) throw new GwellError('certify got no answer');
    const resp = parseCertifyResp(respF);
    if (resp.result === 3 || resp.result === 4) throw new SessionExpired();
    if (!resp.modulus.length) throw new GwellError('CertifyResp without RSA key');
    const material = buildKeyMaterial(this.account, this.startTime, Math.floor(Date.now() / 1000));
    const uk = buildUpdateKey(this.codec, resp, material, this.rand);
    const upd = await this.sendReliable(uk[0], uk[1], { needAck: true, needResp: ST_UPDATE_KEY_RESP });
    if (!upd || (upd.flags & 0xffff) !== 0) throw new GwellError('UpdateEncKey refused');
    this.codec.setSessionKey(material);
  }

  private async heartbeatLoop(): Promise<void> {
    while (!this.stopped) {
      await this.sleep(this.heartbeatMs);
      if (this.stopped) break;
      try {
        const beat = buildHeartbeat(this.codec, this.serverTag);
        const f = await this.sendReliable(beat[0], beat[1], { needResp: ST_HEARTBEAT_RESP });
        const flags = f?.flags ?? 0;
        try {
          if (flags & 8) await this.certify();
          if (flags & 4) {
            const initInfo = buildInitInfo(this.codec);
            await this.sendReliable(initInfo[0], initInfo[1], { needAck: false });
          }
        } catch (error) {
          this.logFn(`heartbeat follow-up: ${error instanceof Error ? error.message : String(error)}`);
          this.setRegistered(false);
          continue;
        }
      } catch (error) {
        this.logFn(`heartbeat lost: ${error instanceof Error ? error.message : String(error)}`);
        this.setRegistered(false);
        continue;
      }
      this.setRegistered(true);
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise<void>((res) => {
      const timer = setTimeout(() => {
        this.sleepWake = null;
        res();
      }, ms);
      this.sleepWake = () => {
        clearTimeout(timer);
        res();
      };
    });
  }

  private setRegistered(ok: boolean, reason?: string): void {
    if (this.registered === ok) return;
    this.registered = ok;
    this.listener.online(ok, reason);
  }

  // ---- the wire ----

  private sendto(data: Uint8Array, addr: RemoteAddr): void {
    this.socket?.send(data, 0, data.length, addr.port, addr.address);
  }

  private async sendReliable(fid: number, wire: Uint8Array, options: ReliableOptions = {}): Promise<Frame | null> {
    if (!this.server) throw new GwellError('not connected');
    const sub = wire[1];
    const ackF = options.needAck ? deferred<Frame>() : null;
    const respF = options.needResp !== undefined ? deferred<Frame>() : null;
    if (ackF) this.acks.set(key(sub, fid), ackF);
    if (respF && options.needResp !== undefined) this.resps.set(key(options.needResp, fid), respF);
    try {
      const tries = options.tries ?? 5;
      for (let attempt = 0; attempt < tries; attempt++) {
        this.sendto(wire, this.server);
        const waits = [ackF, respF].filter((d): d is Deferred<Frame> => d !== null && !d.done);
        if (!waits.length) break;
        await raceAny(
          waits.map((d) => d.promise),
          RETRY_MS,
        );
        if (respF?.done || (!respF && ackF?.done)) break;
      }
      if (respF) {
        if (!respF.done) throw new GwellError(`no response to 0x${(options.needResp ?? 0).toString(16)}`);
        return await respF.promise;
      }
      if (ackF && !ackF.done) throw new GwellError(`no ack for 0x${sub.toString(16)}`);
      return null;
    } finally {
      this.acks.delete(key(sub, fid));
      if (options.needResp !== undefined) this.resps.delete(key(options.needResp, fid));
    }
  }

  private onDatagram(data: Uint8Array, addr: RemoteAddr): void {
    if (!data.length) return;
    if (data[0] === 0x7f) this.onGute(data, addr);
    else if (data[0] & 0x80 && this.media) this.media.onFrame(data, addr);
  }

  private onGute(data: Uint8Array, addr: RemoteAddr): void {
    if (data.length < HEADER_LEN) return;
    if (data[1] === ST_DETECT_RESP) {
      const tick = parseDetectReply(data);
      if (tick !== null && this.detectFut && !this.detectFut.done) this.detectFut.resolve(addr);
      return;
    }
    let f: Frame;
    try {
      f = this.codec.decode(data);
    } catch {
      this.logFn(`undecodable gute frame 0x${data[1].toString(16)}`);
      return;
    }
    if (this.codec.needsAck(f)) this.sendto(this.codec.ack(f), addr);
    if (isAck(f)) {
      const d = this.acks.get(key(f.subtype, f.frameId));
      if (d && !d.done) d.resolve(f);
      return;
    }
    if (isResp(f)) {
      const d = this.resps.get(key(f.subtype, f.word10));
      if (d && !d.done) d.resolve(f);
      return;
    }
    if (f.subtype === ST_LISTSRV_RESP) {
      if (this.listsrvFut && !this.listsrvFut.done) this.listsrvFut.resolve(f.body);
      return;
    }
    if (f.subtype === ST_MESG) {
      this.onMesg(f, addr);
      return;
    }
    if (f.subtype === ST_CALL_PARAMS) {
      let cp: CallParams;
      try {
        cp = parseCallParams(f.body);
      } catch {
        return;
      }
      const d = this.callWaiters.get(cp.linkId);
      if (d && !d.done) d.resolve(cp);
      return;
    }
    if (f.subtype === ST_CALLING) {
      // a calling frame from the device is the button press of a doorbell: its first word is the channel
      // the panel assigned to the call — answerCall picks the call up with it
      const channel = f.body.length >= 16 ? u32At(f.body, 0) : 0;
      const devId = f.body.length >= 16 ? u32At(f.body, 12) : f.termId;
      this.listener.calling(devId, channel);
      if (this.autoAnswer && channel) {
        this.answerCall(channel, devId)
          .then((params) => this.listener.callAnswered?.(params))
          .catch((error: unknown) => this.logFn(`auto-answer: ${error instanceof Error ? error.message : String(error)}`));
      }
      return;
    }
    if (f.subtype === ST_SRV_FORWARD) this.listener.forward?.(f.termId, f.body);
  }

  private onMesg(f: Frame, addr: RemoteAddr): void {
    let m;
    try {
      m = parseRemoteMsg(f);
    } catch {
      return;
    }
    if (m.srcId === this.devId) {
      const ack = buildMesgAck(this.codec, m);
      this.sendto(ack[1], addr);
    }
    if (m.srcId !== this.devId || !m.payload.length) return;
    const d = this.mesgWaiters.get(m.payload[0]);
    if (d && !d.done) d.resolve(m.payload);
    this.listener.mesg(m.srcId, m.payload);
  }

  // ---- the device ----

  private withMesgLock<T>(run: () => Promise<T>): Promise<T> {
    const next = this.mesgTail.then(run, run);
    this.mesgTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async query(payload: Uint8Array, replyCmd: number): Promise<Uint8Array> {
    return this.withMesgLock(async () => {
      const d = deferred<Uint8Array>();
      this.mesgWaiters.set(replyCmd, d);
      try {
        const msg = buildRemoteMsg(this.codec, this.devId, this.rand31(), this.entry, payload);
        await this.sendReliable(msg[0], msg[1], { needAck: true, tries: 3 });
        return await withTimeout(d.promise, MESG_TIMEOUT_MS);
      } catch (error) {
        if (error instanceof TimedOut) throw new GwellError('camera did not answer');
        throw error;
      } finally {
        this.mesgWaiters.delete(replyCmd);
      }
    });
  }

  private rand31(): number {
    return u32At(this.rand(4), 0) & 0x7fffffff || 1;
  }

  /** The days the panel has recordings on; searchDays 0 is the day itself. */
  async dayList(around: Date, searchDays = 0): Promise<Date[]> {
    const rep = await this.query(buildDayListRequest(around, searchDays), CMD_DAY_LIST);
    return parseDayListReply(rep).days;
  }

  /** The recordings of one day, page by page, deduplicated by their descriptors. */
  async recordList(day: Date): Promise<Recording[]> {
    const start = new Date(day.getFullYear(), day.getMonth(), day.getDate());
    const end = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 23, 59);
    const found = new Map<string, Recording>();
    let rangeEnd = end;
    for (let page = 0; page < RECORD_MAX_PAGES; page++) {
      const rep = await this.query(buildRecordListRequest(start, rangeEnd), CMD_RECORD_LIST_REPLY);
      const list = parseRecordListReply(rep);
      const fresh = list.recordings.filter((r) => !found.has(hexOf(r.descriptor)));
      for (const r of fresh) found.set(hexOf(r.descriptor), r);
      if (list.recordings.length < RECORD_PAGE || !fresh.length) break;
      rangeEnd = new Date(Math.min(...list.recordings.map((r) => r.start.getTime())));
    }
    return [...found.values()];
  }

  // ---- the settings and the device commands (settings.ts, commands.ts) ----

  /**
   * One raw device query: the payload out, the answer back keyed by its command byte. Public so a consumer can
   * drive a command this file does not wrap yet — the tables of settings.ts and commands.ts name every one.
   */
  send(payload: Uint8Array, replyCmd: number): Promise<Uint8Array> {
    return this.query(payload, replyCmd);
  }

  /** Everything the device answers about its settings, by name; `raw` keeps the rest by type number. */
  async getDeviceStatus(): Promise<DeviceStatus> {
    return deviceStatusFromReply(await this.query(buildGetSettings(), CMD_SETTINGS_REPLY));
  }

  /** One setting by its number — the ack carries the result code (ACK.SUCCESS when it took). */
  async setSetting(type: number, value: number): Promise<SettingsReply> {
    return parseSettingsReply(await this.query(buildSetSetting(type, value), CMD_SETTINGS_REPLY));
  }

  /** The speaker volume — VOLUME_MIN (silent) through VOLUME_MAX (the loudest); getDeviceStatus reads it back. */
  async setVolume(level: number): Promise<SettingsReply> {
    if (!Number.isInteger(level) || level < VOLUME_MIN || level > VOLUME_MAX) {
      throw new RangeError(`the volume is ${VOLUME_MIN}..${VOLUME_MAX}, got ${level}`);
    }
    return this.setSetting(SETTING_TYPE.VOLUME, level);
  }

  /** The buzzer of the alarm control — BUZZER.OFF for silence, or the ring of one, two or three minutes. */
  async setBuzzer(state: number): Promise<SettingsReply> {
    if (!Number.isInteger(state) || state < BUZZER.OFF || state > BUZZER.THREE_MIN) {
      throw new RangeError(`the buzzer state is ${BUZZER.OFF}..${BUZZER.THREE_MIN}, got ${state}`);
    }
    return this.setSetting(SETTING_TYPE.BUZZER, state);
  }

  /** The lamp — the light control state; the app's vsetLampStatus writes it as the LAMP setting (34). */
  async setLampStatus(on: boolean): Promise<SettingsReply> {
    return this.setSetting(SETTING_TYPE.LAMP, on ? 1 : 0);
  }

  /** The IR LED — the manual night light; the app's setIRLed writes the value as the IRLED setting (48). */
  async setIRLed(on: boolean): Promise<SettingsReply> {
    return this.setSetting(SETTING_TYPE.IRLED_SUPPORT, on ? 1 : 0);
  }

  /** The LED status — the indicator light; the app's setLedStatus writes it as the LED setting (49, the
   *  LED_TYPE after the old SDK's table). */
  async setLedStatus(on: boolean): Promise<SettingsReply> {
    return this.setSetting(SETTING_TYPE.LED_TYPE, on ? 1 : 0);
  }

  /** The video quality — RECORD_QUALITY 0 through 4 (TopSpeed to SuperDefinition); the answer is the
   *  quality reply (241) of the extended command. */
  async setVideoQuality(level: number): Promise<{ result: number }> {
    return parseSimpleResult(
      await this.query(buildVideoQualitySet(level), EXT_VIDEO_QUALITY_REPLY),
      EXT_VIDEO_QUALITY_REPLY,
      'a video quality',
    );
  }

  /** The video colour — black-and-white (the IR LED on) or colour (it off); the app's colour mode. */
  async setVideoColor(colorful: boolean): Promise<{ result: number }> {
    return parseSimpleResult(
      await this.query(buildVideoColorSet(colorful ? COLOR_MODE.COLORFUL : COLOR_MODE.BLACK_WHITE), EXT_VIDEO_COLOR_SET),
      EXT_VIDEO_COLOR_SET,
      'a video colour',
    );
  }

  /** The friends of the device — who it is shared with: the query-friends answer, parsed. */
  async friends(): Promise<FriendStatus[]> {
    const f = buildQueryFriends(this.codec, [this.devId]);
    const resp = await this.sendReliable(f[0], f[1], { needResp: ST_QUERY_FRIENDS_RESP, tries: 2 });
    return resp !== null ? parseQueryFriendsResp(resp) : [];
  }

  /** The device's clock. */
  async getDeviceTime(): Promise<DeviceTime & { result: number }> {
    return parseTimeReply(await this.query(buildGetTime(), CMD_TIME_REPLY));
  }

  /** Sets the device's clock; the answer carries the result of the write. */
  async setDeviceTime(when: Date): Promise<number> {
    const p = await this.query(
      buildSetTime({ year: when.getFullYear(), month: when.getMonth() + 1, day: when.getDate(), hour: when.getHours(), minute: when.getMinutes() }),
      CMD_TIME_REPLY,
    );
    return parseTimeReply(p).result;
  }

  /** The alarm email the device sends its snapshots to. */
  async getAlarmEmail(): Promise<EmailReply> {
    return parseEmailReply(await this.query(buildGetEmail(), CMD_EMAIL_REPLY));
  }

  async setAlarmEmail(address: string): Promise<EmailReply> {
    return parseEmailReply(await this.query(buildSetEmail(address), CMD_EMAIL_REPLY));
  }

  /** The wifi networks around the device and the one it joined. */
  async getWifiList(): Promise<WifiListReply> {
    return parseWifiListReply(await this.query(buildGetWifiList(), CMD_WIFI_LIST_REPLY));
  }

  /** Joins the device to a wifi — the same reply shape the list answer uses. */
  async setWifi(wifiType: number, ssid: string, pass: string): Promise<WifiListReply> {
    return parseWifiListReply(await this.query(buildSetWifi(wifiType, ssid, pass), CMD_WIFI_LIST_REPLY));
  }

  /** The defence areas: the membership key and one byte per area. */
  async getDefenceAreas(): Promise<DefenceReply> {
    return parseDefenceReply(await this.query(buildGetDefence(), CMD_DEFENCE_REPLY));
  }

  /** Sets (or learns) the defence areas — the pairs of group and item numbers. */
  async setDefenceArea(type: number, op: number, areas: readonly [number, number][]): Promise<DefenceReply> {
    return parseDefenceReply(await this.query(buildSetDefence(type, op, areas), CMD_DEFENCE_REPLY));
  }

  async clearDefenceGroup(group: number): Promise<{ result: number }> {
    return parseSimpleResult(await this.query(buildClearDefenceGroup(group), 0x2a), 0x2a, 'a defence-group clear');
  }

  /** The accounts the device pushes its alarms to. */
  async getAlarmAccounts(): Promise<AlarmAccountsReply> {
    return parseAlarmAccountsReply(await this.query(buildGetAlarmAccounts(), CMD_ALARM_ACCOUNTS_REPLY));
  }

  async setAlarmAccounts(ids: readonly number[]): Promise<AlarmAccountsReply> {
    return parseAlarmAccountsReply(await this.query(buildSetAlarmAccounts(ids), CMD_ALARM_ACCOUNTS_REPLY));
  }

  /** The firmware the device runs and the one the server offers. */
  async getDeviceVersion(): Promise<VersionReply> {
    return parseVersionReply(await this.query(buildGetVersion(), CMD_VERSION_REPLY));
  }

  async checkUpdate(): Promise<UpdateCheckReply> {
    return parseUpdateCheckReply(await this.query(buildCheckUpdate(), CMD_CHECK_UPDATE_REPLY));
  }

  async doUpdate(): Promise<UpdateDoReply> {
    return parseUpdateDoReply(await this.query(buildDoUpdate(), CMD_DO_UPDATE_REPLY));
  }

  async cancelUpdate(): Promise<{ result: number }> {
    return parseSimpleResult(await this.query(buildCancelUpdate(), CMD_CANCEL_UPDATE_REPLY), CMD_CANCEL_UPDATE_REPLY, 'an update cancel');
  }

  /** The text message to the device — the panel's messages come back through the message push (cmd 5). */
  async sendMessage(text: string): Promise<MessagePush> {
    return parseMessagePush(await this.query(buildMessage(text), CMD_MESSAGE_PUSH), this.devId);
  }

  /** The custom command to the device; its answer is the custom-command reply (cmd 0x1c). */
  async sendCustomCommand(command: string | Uint8Array): Promise<{ srcId: number; data: Uint8Array }> {
    return parseCustomCmd(await this.query(buildCustomCommand(command), CMD_CUSTOM_REPLY), this.devId);
  }

  /** The SD card: whether it is there, its kind and its totals. */
  async getSdCardInfo(): Promise<SdInfo> {
    return parseSdInfo(await this.query(buildSdInfo(), EXT_SD_INFO));
  }

  async formatSdCard(sdId: number): Promise<{ result: number }> {
    return parseSimpleResult(await this.query(buildSdFormat(sdId), EXT_SD_FORMAT), EXT_SD_FORMAT, 'an SD format');
  }

  /** One GPIO pin: the read when asked, the write result when set. */
  async getGpio(group: number, pin: number): Promise<{ mode: 'set' | 'get'; value: number }> {
    return parseGpioReply(await this.query(buildGpioGet(group, pin), EXT_GPIO_REPLY));
  }

  async setGpio(group: number, pin: number, values: readonly number[]): Promise<{ mode: 'set' | 'get'; value: number }> {
    return parseGpioReply(await this.query(buildGpioSet(group, pin, values), EXT_GPIO_REPLY));
  }

  /** Opens the door — the doorbell's lock pulse on GPIO 1.0, the app's own open-button command. */
  async openDoor(): Promise<{ mode: 'set' | 'get'; value: number }> {
    return parseGpioReply(await this.query(buildDoorOpen(), EXT_GPIO_REPLY));
  }

  /** The sensor switches — one byte per eight slots, MSB first. */
  async getSensorSwitches(): Promise<{ op: number; switches: number[] }> {
    return parseSensorReply(await this.query(buildSensorSwitches(1), EXT_SENSOR));
  }

  /** The alarm centre the device reports to: its state, address, port and user. */
  async getAlarmCentre(): Promise<AlarmCentreReply> {
    return parseAlarmCentreReply(await this.query(buildAlarmCentreGet(), EXT_ALARM_CENTRE_REPLY));
  }

  async setAlarmCentre(state: number, ip: string, port: number, userId: number): Promise<AlarmCentreReply> {
    return parseAlarmCentreReply(await this.query(buildAlarmCentreSet(state, ip, port, userId), EXT_ALARM_CENTRE_REPLY));
  }

  /** The device's languages and which one it speaks. */
  async getLanguage(): Promise<LanguageReply> {
    return parseLanguageReply(await this.query(buildLanguageGet(), EXT_LANGUAGE_REPLY));
  }

  async setLanguage(index: number): Promise<LanguageReply> {
    return parseLanguageReply(await this.query(buildLanguageSet(index), EXT_LANGUAGE_REPLY));
  }

  /** Tells the device to ring the bell for this account — the doorbell receive of the app. */
  async setReceiveDoorbell(): Promise<{ result: number; flag: number }> {
    return parseDeleteAlarmIdReply(await this.query(buildSetReceiveDoorbell(), EXT_DELETE_ALARM_ID_REPLY));
  }

  /** Calls the panel and returns the parameters it answers with — the way to the media, before the media itself. */
  async callParams(): Promise<CallParams> {
    const link = u32At(this.rand(4), 0) >>> 0 || 1;
    return this.callWait(link, this.devId, 'camera did not accept the call');
  }

  /**
   * Calls the panel and returns the media session on its parameters — the way to the video and the audio.
   * The path search runs inside `start`; the consumer then opens the stream — `openStream(CALL_LIVE,
   * liveParam())` for the live one, `openPlayback(descriptor)` for a recording.
   */
  async call(): Promise<MediaSession> {
    if (this.media && !this.media.closed) return this.media;
    const cp = await this.callParams();
    const media = new MediaSession(
      {
        send: (data, addr) => this.sendto(data, addr),
        rand: (n) => this.rand(n),
        devId: this.devId,
        termId: termId(this.account),
        passwordEnc: this.passwordEnc,
        onEnd: () => {
          if (this.media === media) this.media = null;
        },
      },
      cp,
    );
    this.media = media;
    try {
      await media.start();
    } catch (error) {
      await media.close();
      this.media = null;
      throw error;
    }
    return media;
  }

  /**
   * Answers an incoming call with the channel the panel assigned it: the same CALLING frame the outgoing
   * call sends, with the panel's channel in its link word — the answer vP2PLinkAcceptCalling raises in the
   * old library. The parameters arrive as the ST_CALL_PARAMS answer, keyed by the channel.
   */
  async answerCall(channel: number, devId: number = this.devId): Promise<CallParams> {
    return this.callWait(channel >>> 0 || 1, devId, 'the panel did not confirm the answer');
  }

  private async callWait(link: number, devId: number, why: string): Promise<CallParams> {
    const d = deferred<CallParams>();
    this.callWaiters.set(link, d);
    try {
      const calling = buildCalling(this.codec, link, devId, this.passwordEnc);
      await this.sendReliable(calling[0], calling[1], { needAck: true, tries: 3 });
      return await withTimeout(d.promise, CALL_TIMEOUT_MS).catch((error: unknown) => {
        if (error instanceof TimedOut) throw new GwellError(why);
        throw error;
      });
    } finally {
      this.callWaiters.delete(link);
    }
  }
}
