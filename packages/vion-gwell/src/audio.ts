/**
 * The audio of the panel and of its listeners — the app's own vocabulary: the AGC modes and gains, the AEC
 * constants, the audio source, the sample formats and the talk gain. The panel speaks 8 kHz mono 16-bit
 * (PCMA over RTSP, 320 bytes a 20 ms frame on the wire). The noise suppression has no knob of its own: the
 * Android VOICE_COMMUNICATION source (the app's default, 7) carries the system one, the Tencent DSP
 * (audiodsp_dynamic — not extracted) and the device hide theirs. The device audio settings ride the
 * settings wire: the audio device type (27), the volume (14) and the audio mode of messages.ts (Hold and
 * Tap to Talk); the talk gain and the AEC belong to the viewer. The names and the numbers are the app's
 * own: WebRtcAgcMode, AECManager, AECConfig and WebRtcAgcControl.
 */

/** The AGC modes — WebRtcAgcMode (AudioAgcAbility) of the app. */
export const AGC_MODE = { ADAPTIVE_ANALOG: 0, ADAPTIVE_DIGITAL: 1, FIXED_DIGITAL: 2 } as const;

/** The panel's audio — 8 kHz, mono, 16-bit: a 20 ms frame is 320 bytes on the wire, a 10 ms one 160. */
export const AUDIO_SAMPLE_RATE = 8000;
export const AUDIO_CHANNELS = 1;
export const AUDIO_BIT_WIDTH = 2;
export const AUDIO_20MS_PCM_LENGTH = 320;
export const AUDIO_10MS_PCM_LENGTH = 160;

/** The sample rates the AEC accepts — SUPPORT_AUDIO_SAMPLES of the app. */
export const SUPPORTED_SAMPLE_RATES: readonly number[] = [8000, 16000, 22050, 32000, 44100, 48000, 88200, 96000, 192000];

/** The audio sources — the Android constants the app uses: the mic, and the voice communication (its 7 is
 *  the default, and it carries the system noise suppression and echo cancellation). */
export const AUDIO_SOURCE = { MIC: 1, VOICE_COMMUNICATION: 7 } as const;

/** The AEC limits — AECManager: the delay and the error, the check gap in ms, and the two AEC modes. */
export const MAX_AEC_DELAY = 50;
export const MAX_AEC_ERROR = 2000;
export const CHECK_AEC_GAP = 10_000;
export const AEC_MODE = { PLAYER: 0, IOT_SDK: 1 } as const;

/** The AGC init constants — WebRtcAgcControl: nativeAgcInit(0, 255, 3) — the gain floor, the ceiling and
 *  the mode the app gives the native AGC. */
export const AGC_INIT_MIN_GAIN = 0;
export const AGC_INIT_MAX_GAIN = 255;
export const AGC_INIT_MODE = 3;

/** The AGC gain of a dB value — AECManager: the gain is 10^(dB/20), the linear scale of the samples. */
export function agcDbToGain(db: number): number {
  return Math.pow(10, db / 20);
}

/** The talk AGC — GwMonitorPlayer.setTalkAgcSwitch: the switch and the gain in dB the viewer applies. */
export interface TalkAgc {
  isOpenAgc: boolean;
  talkAudioGainDb: number;
}

/** The AEC config — AECConfig of the app: the system AEC, the TX AEC and the audio source. */
export interface AecConfig {
  openSysAEC: boolean;
  openTxAEC: boolean;
  audioSource: number;
}

/**
 * The VOIP DSP of the Tencent traE-voip library the talk audio rides — found as the `trae_voip_*` symbols of
 * libiotvideomulti.so: noise suppression, automatic gain, voice activity and echo cancellation with its RNN
 * policy. The noise suppression the app hides has no UI switch of its own — it is `trae_voip_ns_enable`,
 * carried by the system VOICE_COMMUNICATION source and this DSP.
 */
export const VOIP_DSP = {
  /** Noise suppression — trae_voip_ns_enable. */
  NS: 'ns_enable',
  /** Automatic gain control — trae_voip_agc_enable. */
  AGC: 'agc_enable',
  /** Voice activity detection — trae_voip_vad_enable. */
  VAD: 'vad_enable',
  /** Echo cancellation — trae_voip_aec_enable. */
  AEC: 'aec_enable',
} as const;

/**
 * The echo cancellation's tuning — the AEC's RNN policy (the trae_voip_aec_set_* knobs). The SDK carries
 * them as the config the consumer hands the DSP; the values are the native's own.
 */
export interface AecRnnPolicy {
  /** the RNN level — trae_voip_aec_set_rnn_level */
  rnnLevel?: number;
  /** the RNN mode — trae_voip_aec_set_rnn_mode */
  rnnMode?: number;
  /** the scene mode — trae_voip_aec_set_scene_mode */
  sceneMode?: number;
  /** the policy — trae_voip_aec_set_policy */
  policy?: number;
  /** the speaker switch — trae_voip_aec_set_speaker_switch */
  speakerSwitch?: boolean;
}
