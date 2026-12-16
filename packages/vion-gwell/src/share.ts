/**
 * The share surface — how a device is handed from one account to another: the share URL the owner sends and
 * the QR the guest scans. UrlShareInfo of the app parses the share link — its query carries the invite: the
 * code, the sharer, the device and the permission with the expiry. ScanShareQRCode is the cloud's answer to
 * a scanned QR — the device the invite names, with its token. The names are the app's own.
 */

/** The share link's host, the PC-login host and the native scheme — UrlShareInfo's constants. */
export const SHARE_HOST = 'share.yoosee.co';
export const PC_LOGIN_TAG = 'login.yoosee.co';
export const SCHEME_HOST_APP_NATIVE_URL = 'AppNativeUrl';

/** The share invite — UrlShareInfo of the app: the link, the code, the sharer and the device it names. */
export interface ShareInfo {
  /** the whole link as it arrived */
  url: string;
  /** the part before the query — the host path, or the AppNativeUrl scheme */
  schemeHostPath: string;
  /** the invite code the guest redeems */
  inviteCode: string;
  /** the name of the owner who shared it */
  sharerName: string;
  /** the device the invite names */
  deviceId: string;
  /** the share type — 1 the native link, 2 the web link */
  type: string;
  /** the PC-login token when the link carries one */
  pcLoginToken: string;
  /** when the invite expires, in the epoch the link carries */
  expireTime: bigint;
  /** when the owner operated it */
  operatorTime: bigint;
  /** the permission bits the guest receives — 1 view, 127 the full set */
  permission: bigint;
}

function bigOr(value: string | undefined): bigint {
  if (value === undefined || value === '') return 0n;
  const n = BigInt(value);
  return n;
}

/**
 * Parses a share URL. Its query carries the invite — Type, InviteCode, SharerName, DeviceID, Permission,
 * ExpireTime and the rest; the AppNativeUrl scheme carries the same parameters without a host. Unknown
 * parameters are dropped, the absent ones stay empty.
 */
export function parseShareUrl(url: string): ShareInfo {
  const info: ShareInfo = {
    url,
    schemeHostPath: '',
    inviteCode: '',
    sharerName: '',
    deviceId: '',
    type: '',
    pcLoginToken: '',
    expireTime: 0n,
    operatorTime: 0n,
    permission: 0n,
  };
  const q = url.indexOf('?');
  info.schemeHostPath = q >= 0 ? url.slice(0, q) : url;
  const query = q >= 0 ? url.slice(q + 1) : '';
  for (const pair of query.split('&')) {
    const eq = pair.indexOf('=');
    if (eq < 0) continue;
    const key = decodeURIComponent(pair.slice(0, eq));
    const value = decodeURIComponent(pair.slice(eq + 1));
    switch (key) {
      case 'InviteCode':
        info.inviteCode = value;
        break;
      case 'SharerName':
        info.sharerName = value;
        break;
      case 'DeviceID':
        info.deviceId = value;
        break;
      case 'Type':
        info.type = value;
        break;
      case 'PcLoginToken':
      case 'Token':
        info.pcLoginToken = value;
        break;
      case 'ExpireTime':
        info.expireTime = bigOr(value);
        break;
      case 'OperatorTime':
        info.operatorTime = bigOr(value);
        break;
      case 'Permission':
        info.permission = bigOr(value);
        break;
      default:
        break;
    }
  }
  return info;
}

/** The cloud's answer to a scanned share QR — ScanShareQRCode.ScanResult: the device and its tokens. */
export interface ScanResult {
  /** the device the QR names */
  deviceId: string;
  /** the owner's remark for it */
  remarkName: string;
  /** the transaction id */
  tid: string;
  /** the device token the guest receives */
  token: string;
}

/** The scan answer as the cloud's JSON carries it: {data: {devId, remarkName, tid, devToken}}. */
export function parseScanResult(raw: unknown): ScanResult | null {
  const o = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const data = o.data !== null && typeof o.data === 'object' ? (o.data as Record<string, unknown>) : o;
  const str = (v: unknown): string => {
    if (typeof v === 'string') return v;
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    return '';
  };
  if (!str(data.devId) && !str(data.deviceId)) return null;
  return {
    deviceId: str(data.devId) || str(data.deviceId),
    remarkName: str(data.remarkName),
    tid: str(data.tid),
    token: str(data.devToken) || str(data.token),
  };
}
