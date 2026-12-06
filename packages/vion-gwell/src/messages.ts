/**
 * The message layer of the modern Yoosee app (6.x, `com.jwkj`) — the same gute/MESG wire the older library
 * speaks (its GwJavaToCStructKits builds the same sMesg* structs the fg* family used), with three things on
 * top of it: the thing-model (properties and actions by path and JSON, encoded natively in libgwmediaplayer),
 * the built-in playback and download commands, and HTTP carried through the P2P link. The tables are the
 * app's own Kotlin enums (BuiltInCmd, MessageDomain, ModelCmd); the JSON schemas are the ones
 * GwRemoteMsgParseKits parses and builds in the native library. The device the SDK serves answers the older
 * command set — settings.ts and commands.ts — and this layer is what the app itself runs on top of it.
 */

/** The message domain of the app's IMessageMgr: built-in commands, or the user's own messages. */
export const MESSAGE_DOMAIN = {
  /** The domain of BuiltInCmd. */
  BUILT_IN: 0,
  /** The domain of the raw user messages, sendMsgToDevice with INVALID. */
  USER: 1,
} as const;

/**
 * The thing-model commands — the native encodes them; the app passes a path and a JSON value. The manager's own
 * log names the message record they build: "msg type:%d, target id:%s, path:%s, value:%s, timeout" — the
 * ordinal, the device, the property path, the value and the timeout of the call.
 */
export const MODEL_CMD = {
  WRITE_PROPERTY: 0,
  READ_PROPERTY: 1,
  TAKE_ACTION: 2,
  ADD_PROPERTY: 3,
  DELETE_PROPERTY: 4,
} as const;

/** The model command request — the arguments MessageMgrInternal.nExecuteModelCmd takes. */
export interface ModelRequest {
  /** the MODEL_CMD ordinal */
  cmd: number;
  deviceId: string;
  /** the property path, empty for the commands that carry none */
  path: string;
  /** the JSON value, empty when there is none */
  json: string;
  timeoutMs: number;
}

export function modelRequest(cmd: number, deviceId: string, path: string, json: string, timeoutMs: number): ModelRequest {
  return { cmd, deviceId, path, json, timeoutMs };
}

/**
 * The audio mode of the doorbell's talk — AudioModeVM of the app writes it as the "audioMode" property, the
 * strings "0" and "1". Mode 0 is hold-to-talk, mode 1 tap-to-talk; the names and the details are the app's own.
 */
export const AUDIO_MODE = {
  HOLD_TO_TALK: 0,
  TAP_TO_TALK: 1,
} as const;

export const AUDIO_MODE_NAMES: Record<number, { name: string; detail: string }> = {
  0: { name: 'Hold to Talk', detail: 'Press and hold to speak, release to end' },
  1: { name: 'Tap to Talk', detail: 'Tap to start the call, tap again to end it' },
};

/**
 * The built-in command bytes (BuiltInCmd of the app). The RES_* ones take the values of the ad SDK's error
 * enum the app borrowed them from — 112 through 121 — exactly as the Kotlin table carries them.
 */
export const BUILT_IN_CMD = {
  PLAYBACK_GET_LIST_V1: 0,
  PLAYBACK_PAUSE: 1,
  PLAYBACK_RESUME: 2,
  PLAYBACK_SEEK: 3,
  PLAYBACK_STREAM_BEGIN: 4,
  SET_VIDEO_DEFINITION: 5,
  AP_NET_CONFIG: 6,
  PLAYBACK_GET_LIST_V2V3: 16,
  PLAYBACK_END_OF_FILE: 17,
  PLAYBACK_GET_DATE_LIST: 18,
  DOWNLOAD_FILE_INFO: 19,
  DOWNLOAD_CANCEL: 20,
  DOWNLOAD_REQUEST: 21,
  DOWNLOAD_EXCEPTION: 22,
  DOWNLOAD_FILE_DATA: 23,
  PLAYBACK_SPEED: 24,
  PLAYBACK_STRATEGY: 25,
  THUMBNAIL_REQUEST: 26,
  THUMBNAIL_CANCEL: 27,
  DELETE_PLAYBACK_FILES: 28,
  CANCEL_DELETE_FILES: 29,
  VIEWER_NUMBER_CHANGED: 48,
  TALKER_NUMBER_CHANGED: 49,
  MICROPHONE_STATE_CHANGE: 50,
  CAMERA_STATE_CHANGE: 80,
  RES_QUERY_LIST: 112,
  RES_QUERY_DETAIL: 113,
  RES_DELETE: 114,
  RES_CANCEL_DELETE: 115,
  RES_DOWNLOAD_REQUEST: 116,
  RES_DOWNLOAD_INFO: 117,
  RES_DOWNLOAD_DATA: 118,
  RES_DOWNLOAD_CANCEL: 119,
  RES_DOWNLOAD_PAUSE: 120,
  RES_EVENT_NOTIFY: 121,
  /** The raw user messages travel with this one. */
  INVALID: 255,
} as const;

export type BuiltInCmdName = keyof typeof BUILT_IN_CMD;

/**
 * The HTTP-through-P2P message the device answers with — the JSON parseHttpProxyMsg builds natively:
 * the message id, the sender, the command pair, the ack and password-check flags, the result code and the
 * payload as text.
 */
export interface HttpProxyMsg {
  msgId: number;
  srcId: number;
  code: number;
  receiveCmd: number;
  sendCmd?: number;
  isAck: boolean;
  hasCheckPwd: boolean;
  msgData: string;
}

export function parseHttpProxyMsg(json: string): HttpProxyMsg {
  const o = JSON.parse(json) as Record<string, unknown>;
  const msg: HttpProxyMsg = {
    msgId: Number(o.msgId ?? 0),
    srcId: Number(o.srcId ?? 0),
    code: Number(o.code ?? 0),
    receiveCmd: Number(o.receiveCmd ?? 0),
    isAck: o.isAck === true,
    hasCheckPwd: o.hasCheckPwd === true,
    msgData: typeof o.msgData === 'string' ? o.msgData : '',
  };
  if (o.sendCmd !== undefined && o.sendCmd !== null) msg.sendCmd = Number(o.sendCmd);
  return msg;
}

/** The app's answer to an HTTP-proxy message — the JSON vHttpProxyResp builds: id, type, content. */
export interface HttpProxyResp {
  msgId: number;
  msgType: number;
  msgContent: string;
  /** the event kind when the answer carries one (the native adds eventType and the system-message notice) */
  eventType?: number;
}

export function buildHttpProxyResp(resp: HttpProxyResp): string {
  const o: Record<string, unknown> = { msgId: resp.msgId, msgType: resp.msgType, msgContent: resp.msgContent };
  if (resp.eventType !== undefined) o.eventType = resp.eventType;
  return JSON.stringify(o);
}

/** A property the device reports (the onUpdateProperty callback): the path, the JSON value, the device. */
export interface PropertyUpdate {
  path: string;
  json: string;
  deviceId: string;
}

/** An event the device pushes on the message channel (the onReceiveEvent callback). */
export interface PanelEvent {
  event: string;
  topic: string;
}

/** An online message from the device or the cloud (the onReceiveOnlineMsg callback). */
export interface OnlineMsg {
  msg: string;
  topic: string;
}

/** A passthrough message the device pushes — the raw bytes and the device (onReceivePassthroughMsg). */
export interface PassthroughMsg {
  msg: Uint8Array;
  deviceId: string;
}

/**
 * The manager's five channels — MessageMgrInternal of the app runs the thing-model (nExecuteModelCmd), the
 * device messages (nSendMsgToDevice with the domain and the built-in command), the raw data proxy
 * (DevProxyMessageMgrInternal's nSendDataProxy), the HTTP proxy (nHttpProxyRequest) and the server messages
 * (nSendMsgToServer), plus the offline push. The transport under them is a topic with a JSON payload — over
 * the P2P link (the KCP user message on the MTP channel) or over HTTP; the model's own record names itself
 * "msg type, target id, path, value, timeout" and is built with cJSON.
 */
export const MANAGER_CHANNEL = {
  MODEL: 'model',
  DEVICE_MSG: 'deviceMsg',
  DATA_PROXY: 'dataProxy',
  HTTP_PROXY: 'httpProxy',
  SERVER_MSG: 'serverMsg',
} as const;

/** The transport the manager's messages ride — the P2P link or HTTP. */
export const MESSAGE_TRANSPORT = { P2P: 'p2p', HTTP: 'http' } as const;
