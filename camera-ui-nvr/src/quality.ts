/**
 * What picture the archive of a camera keeps, and what would make it better or smaller. Read from the files as they are
 * recorded: what the settings of a camera say and what it sends are not always the same.
 */

export interface StreamQuality {
  role: string;
  width: number;
  height: number;
  /** h264, h265 */
  codec: string;
  /** of the newest files, about the last hour of recording */
  kbps: number;
  /** seconds between two key frames: a seek and a picture of a moment land on one */
  keyframeSec?: number;
}

/** The figures of a stream with its busiest file, which `starved` is told by: a quiet scene costs little at any setting. */
export interface MeasuredStream extends StreamQuality {
  peakKbps: number;
}

export type QualityAdvice =
  /** the camera has a better stream than the ones recorded */
  | 'high_off'
  /** too few points for a face or a number plate */
  | 'small'
  /** too few bits for this many points: the picture falls apart where something moves */
  | 'starved'
  /** more bits than this many points can use */
  | 'excess'
  /** H.264 at a rate where H.265 would halve it */
  | 'h265'
  /** key frames too far apart: a seek lands seconds off */
  | 'keyframes';

/** 1280×720 is over it, the old television sizes and 960×540 are under. */
const SMALL_PIXELS = 800_000;
/** kbit/s for a million points, by codec: under the first the picture falls apart in motion, over the second nothing is gained */
const RATES: Record<string, { starved: number; excess: number }> = {
  h264: { starved: 250, excess: 5000 },
  h265: { starved: 120, excess: 3000 },
};
const H265_WORTH_KBPS = 4000;
const FAR_KEYFRAMES_SEC = 5;

/** `highOff`: the camera has a high-resolution stream that is not among the recorded ones. */
export function qualityAdvice(streams: readonly MeasuredStream[], highOff: boolean): QualityAdvice[] {
  // the best picture kept is what a person looks at; the light stream beside it is light on purpose
  const best = [...streams].sort((a, b) => b.width * b.height - a.width * a.height)[0];
  if (!best) return [];
  const advice: QualityAdvice[] = [];
  const pixels = best.width * best.height;
  if (highOff) advice.push('high_off');
  else if (pixels > 0 && pixels < SMALL_PIXELS) advice.push('small');
  const rates = RATES[best.codec];
  if (rates && pixels > 0) {
    const megapixels = pixels / 1_000_000;
    if (best.peakKbps / megapixels < rates.starved) advice.push('starved');
    else if (best.kbps / megapixels > rates.excess) advice.push('excess');
    else if (best.codec === 'h264' && best.kbps >= H265_WORTH_KBPS) advice.push('h265');
  }
  if ((best.keyframeSec ?? 0) > FAR_KEYFRAMES_SEC) advice.push('keyframes');
  return advice;
}

/** The advice in words for the assistant, which says them in the language of the person. */
export const ADVICE_WORDS: Record<QualityAdvice, string> = {
  high_off: "The camera has a high-resolution stream that is not recorded. Add 'high' to the recorded streams in the recording settings of the camera.",
  small:
    'The archive is kept in a low resolution: faces and number plates cannot be made out. Check which stream of the camera is set as the ' +
    'high-resolution one, and its resolution in the camera itself.',
  starved: 'Few bits for this resolution even in the busiest minute: the picture falls apart in motion. Raise the bit rate in the settings of the camera itself.',
  excess: 'The bit rate is higher than this resolution can use. A lower one in the settings of the camera itself keeps the archive for more days without a visible loss.',
  h265: 'H.264 at a high bit rate. If the camera can send H.265, the same picture takes about half the disk.',
  keyframes: 'Key frames are far apart: a seek and the picture of a moment land seconds off. Set the key frame (I-frame) interval of the camera itself to 2 seconds.',
};
