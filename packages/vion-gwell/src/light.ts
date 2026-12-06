/**
 * The light and the indication of the panel — the app's own vocabulary: the indicator light with its modes
 * and animations, the IR LED and the colour mode, the white light with its schedule, the garage light, the
 * scene modes and the alarm intervals. The wire: the lamp, the IR LED and the LED status ride the settings
 * (34, 48 and 49 — the client's setLampStatus, setIRLed and setLedStatus), the PIR light and the video colour
 * ride the extended command 223 (commands.ts's buildPirGet/Set and buildVideoColorGet/Set); the white light
 * and the indicator light of the modern app ride the thing-model, whose bytes stay inside libiotvideomulti —
 * the shapes are here, the wire comes with it. The names and the numbers are the app's own:
 * ProWritable.LightMode, QuestionAnimationType, GWP2PColorMode, GWWhiteLightScheduleModel and the rest.
 */

/** The indicator-light modes — ProWritable.LightMode of the app. */
export const LIGHT_MODE = { NOT_SUPPORT: 0, NORMAL: 1, SAVE_POWER_OLD: 2, SAVE_POWER_NEW: 3, M41_HAISI_MINI: 4 } as const;

/** The indicator animations — QuestionAnimationType of the app: no blink, or a blink of 500, 1000 and 2000 ms. */
export const INDICATOR_ANIMATION = { NO_BLINK: -1, BLINK_500MS: 0, BLINK_1000MS: 1, BLINK_2000MS: 2 } as const;

/** The colour mode of the picture — GWP2PColorMode: black-and-white turns the IR LED on, colour turns it off. */
export const COLOR_MODE = { BLACK_WHITE: 0, COLORFUL: 1 } as const;

/**
 * The indicator-light value the app writes (LightSettingVM.getIndicatorLight): the lower bits carry the
 * state — 1 off, 2 on — and the upper nibble the animation the device keeps.
 */
export function indicatorLightValue(current: number, on: boolean): number {
  return (current & ~0xf) | (on ? 2 : 1);
}

/** The white-light schedule point — GWWhiteLightScheduleModel of the iOS SDK: at this hour and minute the
 *  device turns the light on or off while the point is enabled. At most six points, and the times must not
 *  repeat (setDeviceWhiteLightSchedules). */
export interface WhiteLightSchedule {
  on: boolean;
  hour: number;
  minute: number;
  enable: boolean;
}

/** The white-light brightness limits — setDeviceWhiteLightBrightness: 0 through 100, the app recommends 10-100. */
export const WHITE_LIGHT_BRIGHTNESS_MIN = 0;
export const WHITE_LIGHT_BRIGHTNESS_MAX = 100;
export const WHITE_LIGHT_BRIGHTNESS_RECOMMENDED = 10;

/** The auto white light plan — ProWritable.AutoWhiteLight: closed (0) or open (2), -1 when unsupported. */
export const AUTO_WHITE_LIGHT = { CLOSE_PLAN: 0, OPEN_PLAN: 2, NOT_SUPPORT: -1 } as const;

/** The garage-light white-light modes — setGarageLightWhiteLightMode of the iOS SDK. */
export const GARAGE_LIGHT_MODE = { OFF: 0, NIGHT: 1, NIGHT_AND_PIR: 2, PIR: 3 } as const;

/** The scene modes — GWP2PSceneMode; one device carries at most six of them, at index 0 through 5. */
export const SCENE_MODE = { AT_HOME: 1, GO_OUT: 2, SLEEP: 3 } as const;

/** The protection-plan modes — GWProtectionPlanMode, as the firmware numbers them. */
export const PROTECTION_PLAN_MODE = { NOT_SUPPORT: 0, OUT: 1, AT_HOME: 2 } as const;

/** The alarm-push intervals of setDeviceAlarmTimeinterval, in seconds. */
export const ALARM_INTERVALS: readonly number[] = [10, 60, 300, 600, 1800];

/** The sound-control switches — the device's voice control: the record, the capture, the scene switch and
 *  the light; the master switch turns them all off at once. */
export const SOUND_CONTROL = { RECORD: 'record', CAPTURE: 'capture', WORK_MODE: 'workMode', LAMP_LIGHT: 'lampligh' } as const;

/** The multi-sensor word — setMultiSensorIdx packs it: [15:8] the sensor count, [7:0] the selected index,
 *  counted from 1 (there is no 0). */
export function multiSensorWord(count: number, index: number): number {
  return ((count & 0xff) << 8) | (index & 0xff);
}
