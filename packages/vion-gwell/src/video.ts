/**
 * The video and the picture of the panel — the app's own vocabulary: the stream definitions and their
 * resolutions, the record quality and resolution, the video parameters (the flip, the level, the night view,
 * the OSD), the night-view modes, the anti-flicker and the video format. The frame rate has no setting of
 * its own — the device ties it to the quality level. The wire: the quality rides the extended command 239
 * with the reply 241, the colour mode the extended 223, the stream definition the live param (mtp.ts's
 * DEF_*); the video params and the night view ride the thing-model (videoParm, nightViewModeV2), whose
 * bytes stay inside libiotvideomulti. The names and the numbers are the app's own: VideoDefinition,
 * GWP2PRecordDefinition, NightViewModelV2, AntiFlickType, RecordParam and ProWritable.VideoParam.
 */
import { DEF_HD, DEF_LD, DEF_SD } from './mtp.js';

/** The stream definitions of the wire — the live param the MTP stream control carries: LD, HD and SD, as
 *  the Python SDK numbers them (mtp.ts's DEF_*). */
export const STREAM_DEFINITION = { LD: DEF_LD, HD: DEF_HD, SD: DEF_SD } as const;

/** The resolutions of the definitions — the iOS SDK's own comments: LD 320×180, SD 640×360, HD 1280×720
 *  (the NPC ones: 320×240, 640×480, and none for HD). The iOS player numbers them LD 0, SD 1, HD 2. */
export const DEFINITION_RESOLUTION: Record<'LD' | 'SD' | 'HD', { ipc: string; npc: string }> = {
  LD: { ipc: '320×180', npc: '320×240' },
  SD: { ipc: '640×360', npc: '640×480' },
  HD: { ipc: '1280×720', npc: '—' },
};

/** The app's definition enum — VideoDefinition: LD 1, SD 2, HD 3, AUTO 5; SD is its fallback. */
export const VIDEO_DEFINITION = { LD: 1, SD: 2, HD: 3, AUTO: 5 } as const;

/** The monitor definitions of the app's UI — LD 10, SD 11, HD 12 (transformToMonitorDefinition). */
export const MONITOR_DEFINITION = { LD: 10, SD: 11, HD: 12 } as const;

/** The record resolution — RecordParam.tfVideoRes: FHD, HD, LD, or -1 when the device does not support it. */
export const RECORD_RESOLUTION = { FHD: 0, HD: 1, LD: 2, NOT_SUPPORT: -1 } as const;

/** The record quality — GWP2PRecordDefinition: TopSpeed through SuperDefinition; the app's quality slider
 *  scales 0..4 by 25 (its 0..100), and the extended commands 239/240 carry it with the reply 241. */
export const RECORD_QUALITY = { TOP_SPEED: 0, FLUENT: 1, STANDARD: 2, HIGH: 3, SUPER: 4 } as const;

/** The card record type — GWP2PCardRecordType: the standard and the high definition. */
export const CARD_RECORD_TYPE = { SD: 1, HD: 2 } as const;

/** The record mode — RecordParam: the manual, the schedule and the alarm. */
export const RECORD_MODE = { MANUAL: 0, SCHEDULE: 1, ALARM: 2 } as const;

/** The night-view modes — NightViewModelV2: the day modes and the support flags of the device. */
export const NIGHT_VIEW_MODE = {
  UN_SINGLE: 0,
  BLACK: 1,
  COLOR: 2,
  AUTO: 3,
  CLOSE: 4,
  SUPPORT_BLACK: 8,
  SUPPORT_COLOR: 9,
  SUPPORT_AUTO: 10,
  SUPPORT_CLOSE: 11,
  SUPPORT_CONDITION: 12,
  BLACK_LIGHT_DEVICE: 13,
} as const;

/** The night conditions of the night view — the low light and the extremely weak light. */
export const NIGHT_CONDITION = { LOW_LIGHT: 5, EXTREMELY_WEAK_LIGHT: 6 } as const;

/** The night view of the VideoParam — the auto, the close and the open. */
export const VIDEO_NIGHT_VIEW = { AUTO: 0, CLOSE: 1, OPEN: 2 } as const;

/** The anti-flicker — AntiFlickType: closed, 50 Hz and 60 Hz. */
export const ANTI_FLICK = { CLOSE: 1, HZ_50: 2, HZ_60: 3 } as const;

/** The video format — the NTSC and the PAL (the VIDEO_FORMAT setting, 8). */
export const VIDEO_FORMAT = { NTSC: 0, PAL: 1 } as const;

/** The focus-zoom capability — the multi-status answer: none, zoom only, focus only, or both. */
export const FOCUS_ZOOM_MODE = { NONE: 0, ZOOM_ONLY: 1, FOCUS_ONLY: 2, BOTH: 3 } as const;

/** The OSD support — the bit 0 of the VideoParam.videoSetting. */
export function osdSupported(osdFormat: number): boolean {
  return (osdFormat & 1) === 1;
}

/** The 24-hour format — the bit 1 of the videoSetting is 0 (isOsdTimeFormat24). */
export function osdIs24Hour(osdFormat: number): boolean {
  return ((osdFormat >> 1) & 1) === 0;
}

/** The video parameters — ProWritable.VideoParam: the flip, the level, the night view, the OSD and the
 *  close-up; the multiFlip is -1 when the device does not support it. */
export interface VideoParamValue {
  flip: number;
  videoLevel: number;
  nightViewMode: number;
  osdFormat: number;
  closeUp: number;
  multiFlip: number;
}

/** The res-file states — ProWritable.ResFile: unsupported, supported-but-closed, closed and open. */
export const RES_FILE_STATE = { UN_SUPPORT: 0, SUPPORT_BUT_CLOSE: 1, CLOSE: 2, OPEN: 3 } as const;

/** The cloud-storage states — ProWritable.CloudStoageBean: no cloud, all-day, event and free. */
export const CLOUD_STORAGE = { NO_CLOUD: 0, ALL_DAY: 1, EVENT: 2, FREE: 3 } as const;
