import type { DetectionEvent, DetectionEventType } from '@camera.ui/sdk';
import type { EventDescription } from './describer.js';
import type { RecordedEpisode } from './episodes.js';
import type { QualityAdvice, StreamQuality } from './quality.js';

/** Wire shapes of the NVR RPC interface the VION UI consumes. */

export interface RecordedSegment {
  firstSeen: number;
  lastSeen: number;
  zones?: string[];
  detections: Record<string, unknown>[];
  attributes: Record<string, unknown>[];
  thumbnailAt?: number;
  /** How many people of the segment can be searched for (their vectors are in person_vectors, never here). */
  personVectors?: number;
  [key: string]: unknown;
}

/** The level of an event (VION 2.6.46): green — seen; yellow — needs a look; red — an alarm. No level is green. */
export type EventLevel = 'green' | 'yellow' | 'red';

/** A rule of the camera that raised the event, once per rule, as the server keeps it. */
export interface EventLevelReason {
  rule: string;
  name: string;
  level: Exclude<EventLevel, 'green'>;
  notify: boolean;
  at: number;
}

export interface RecordedEvent extends Omit<DetectionEvent, 'segments'> {
  segments: RecordedSegment[];
  level?: EventLevel;
  levelReasons?: EventLevelReason[];
  thumbnailAt?: number;
  hasRecording?: boolean;
  episodeIds?: string[];
  favorite?: boolean;
  /** Description by the assistant model (AI descriptions setting). */
  ai?: EventDescription;
}

export interface EventAttachments {
  /** A worker keeping an open event's recorder armed while the detectors have nothing new to report. */
  recordingOnly?: boolean;
  scene?: Uint8Array;
  strip?: Uint8Array;
  card?: Uint8Array;
  /** One crop per attribute of the current segment (server), or crops keyed by thumbnail key. */
  attributes?: (Uint8Array | null | undefined)[] | Record<string, Uint8Array>;
  /** Detection trace ticks since the previous message (server's frame worker). */
  trace?: TraceTick[];
  [key: string]: unknown;
}

/** One frame of the detection trace; the NVR stores it as is and only reads `tMs`/`src`. */
export interface TraceTick {
  tMs: number;
  rtp?: number;
  src?: string;
  [key: string]: unknown;
}

export interface EventTrace {
  eventId: string;
  /** Zones and thresholds of the camera when the event was recorded. */
  config?: { zones: unknown; objectConfidences?: Record<string, number> };
  offset: number;
  total: number;
  exact: boolean;
  ticks: TraceTick[];
}

export interface TraceFrameTarget {
  tMs: number;
  rtp?: number;
  src?: string;
}

export interface TraceChain {
  role: string;
  videoCodec: string;
  codecString?: string;
  width?: number;
  height?: number;
  /** Decodable in order: every chain starts with a keyframe. */
  frames: NvrFrame[];
  /** Which decoded frame shows which target. */
  keep: { index: number; target: number; exact: boolean }[];
}

/** Optional features of this NVR, so the UI offers only what works. */
export interface NvrFeatures {
  /**
   * H.265 recordings made H.264 for a client that cannot decode H.265, asking the role 'h264' (playback, scrub, trace)
   * or `h264Only` (hover preview); 'low' is the lightest recording as it is.
   */
  h264: boolean;
  /** Cross-camera episodes (Записи → Показать → Эпизоды). */
  episodes: boolean;
  /** Export honours «Качество» (best/smallest stream). */
  exportQuality: boolean;
  /** Recording can be started and stopped by hand (`nvrStartRecording`), for «По запросу» and «По событию» cameras. */
  manualRecording: boolean;
  /** People who look alike can be searched for (`searchSimilarQuery`). */
  personSearch: boolean;
  /** Events keep their level and are found by it (`levels`); an older recorder lists every event whatever is asked. */
  eventLevels: boolean;
  /** Who was at a place marked on the picture (`placeVisits`, `placeVisitPicture`). */
  placeVisits: boolean;
  /** The video of favourites stays, the better picture can go earlier, a camera can have days of its own. */
  archivePeriods: boolean;
  /** Export writes the time and the camera on the picture (`stamp`), and its estimate tells the pauses in the recording. */
  exportStamp: boolean;
  /** Chosen events, or the cameras of a visit, leave as one download (`nvrExportClips`, called by the server). */
  exportClips: boolean;
  /** `searchSimilarQuery` finds look-alikes of vehicles, animals and classes of modules too, not of people alone. */
  lookalikes: boolean;
  /** The people search goes by the face as well: a moment with a face can be asked from, without person re-ID too. */
  peopleByFace: boolean;
}

/**
 * The people search: upstream's searchSimilarQuery shape, plus a recorded moment or a picture to start from (the
 * interface has no vectors of its own).
 */
export interface SimilarQuery {
  label?: string;
  person?: number[];
  personModel?: string;
  /** the people, or the objects of `label`, of a recorded moment (their vectors are stored), or one of them */
  event?: { eventId: string; segment: number; trackId?: number };
  /** a tight picture of one person or object, made into a vector by a PersonEmbedding or ClipDetection plugin; never stored */
  image?: Uint8Array;
  /**
   * where the picture was marked: the camera, the moment (ms) and the place as shares of the frame (NVR 0.25.29). The person
   * tracked there is asked for by what was filed of them, the picture is for one nothing was filed of
   */
  marked?: { cameraId: string; atMs: number; area: { x: number; y: number; width: number; height: number } };
}

export interface SimilarOptions {
  limit?: number;
  startMs?: number;
  endMs?: number;
  cameraIds?: string[];
  /** the least score a match needs, on the scale of the score band; never below its bottom */
  minScore?: number;
  /** the same as a share of the band (0 broader … 1 more precise), for those that do not know it; `minScore` goes first */
  precision?: number;
  filter?: GetEventsOptions;
}

export interface SimilarMatch {
  eventId: string;
  cameraId: string;
  segment: number;
  trackId?: number;
  time: number;
  score: number;
  /** `face`: the same face, whatever they wear; `person`: by the clothes and build; `look`: a thing by its picture */
  kind?: 'face' | 'person' | 'look';
}

/** What a people search looked through, for an answer that says so: nobody found means nothing without it. */
export interface SimilarSearched {
  /** the people filed in the time and on the cameras asked for */
  people: number;
  /** the cameras they are of */
  cameras: string[];
  /** the cameras asked for that never filed anybody's clothes: no person re-ID there */
  without: string[];
  /** the person's face is known, so every camera was searched by it */
  byFace?: true;
}

export type SimilarReason = 'no-vectors' | 'no-embedder' | 'no-person' | 'model-mismatch' | 'unsupported';

/** One stay of a person on a camera along a route: from, to, and the moment to show (the asked one on its own stay). */
export interface PersonRouteVisit {
  cameraId: string;
  from: number;
  to: number;
  eventId: string;
  segment: number;
  trackId: number;
  /** raw cosine with the person asked about; 1 for the moment asked from; for a hop the least cosine of its links */
  score: number;
  origin?: true;
  /** reached by hops (camera to camera within minutes, `hopScore`), not alike to the person asked about over the window */
  hop?: true;
}

/** Where a person went, camera after camera, around a moment (personRoute). */
export interface PersonRouteResult {
  mode: 'person' | 'none';
  reason?: SimilarReason;
  origin?: { eventId: string; segment: number; cameraId: string; time: number; people: number };
  visits: PersonRouteVisit[];
  /** the events of the stays, as the event list gives them (favourite, recording), for their cards */
  events: RecordedEvent[];
  /** before and after the moment */
  windowMs: number;
  minScore: number;
  /** the least cosine of a hop: the next camera within minutes of a stay */
  hopScore: number;
  scoreBand: [number, number];
  /** the cameras that filed people in the window: one not listed has no person re-ID and cannot be on the route */
  camerasWithPeople: string[];
  indexedSince?: number;
  /** more moments looked alike than a route takes (the most alike are): stays of people less alike may be missing */
  capped?: boolean;
}

/** A box of a thing found by its words in a picture, as shares of the picture, with how sure the finder is (0..1). */
export interface FoundBox {
  x: number;
  y: number;
  width: number;
  height: number;
  score: number;
}

/** What the words of a search are in one event's picture (findInEvents). */
export interface FoundInEvent {
  eventId: string;
  /** the best boxes, best first; none when nothing like it is there or the event has no picture */
  boxes: FoundBox[];
  /** the best box is taken for the thing (from `foundScore`) */
  found: boolean;
  /** the found thing with some of what is around it, JPEG */
  crop?: Uint8Array;
}

/** Where the words of a search are in the pictures of events (findInEvents). */
export interface FindInEventsResult {
  query: string;
  /** the query as the finder took it: in English, which it understands */
  english?: string;
  foundScore?: number;
  results: FoundInEvent[];
  /** the events asked for still looked at: ask again for them */
  pending?: string[];
  /** no plugin finds words in pictures (ONNX 1.7.0 does), or it failed (`error`) */
  reason?: 'no-finder' | 'failed';
  error?: string;
}

export interface SimilarResult {
  /** `look`: vehicles, animals and classes of modules, by their pictures (`lookalikes`) */
  mode: 'person' | 'look' | 'none';
  label?: string;
  matches: SimilarMatch[];
  events: RecordedEvent[];
  reason?: SimilarReason;
  /** the oldest moment with a person vector: nothing older can be found */
  indexedSince?: number;
  /** the band of the scores: below it nobody alike, above it about sure (people's are read by what is usual on a camera, people.ts) */
  scoreBand?: [number, number];
  /** people alone (NVR 0.25.37) */
  searched?: SimilarSearched;
  /** what a marked picture was of (`marked`): the moment it was filed with, which a person's route can be asked from */
  origin?: { eventId: string; segment: number; trackId: number; name?: string };
}

/** A recording started by hand; `untilMs` is when it ends by itself. */
export interface ManualRecording {
  cameraId: string;
  active: boolean;
  startedAt?: number;
  untilMs?: number;
  /**
   * Why a recording that was started is not active: `paused`, the disk is full and recording is paused. It keeps
   * `startedAt` and `untilMs` and is active again when there is room before `untilMs`.
   */
  reason?: 'paused';
}

export interface GetEventsOptions {
  types?: string[];
  /**
   * With «Другое» (EVENT_TYPE_OTHER) in `types`: the types the filter bar names by chips of their own (the classes and
   * questions of modules), which are not «other» then. An older client sends none: a module's class is «other» too.
   */
  otherExcept?: string[];
  /** Sensor/trigger types (motion, audio, contact, doorbell…). */
  triggers?: string[];
  /** Audio labels of audio triggers (doorbell, glass_break…). */
  triggerLabels?: string[];
  /** Attribute types (face, license_plate…). */
  attributes?: string[];
  /** Joins the trigger group with the type group (default «or»). */
  filterLogicTriggers?: 'and' | 'or';
  /** Joins the previous groups with the attribute group (default «or»). */
  filterLogicAttributes?: 'and' | 'or';
  /** Per camera: types whose events are hidden when nothing else was seen. */
  hiddenTypes?: Record<string, string[]>;
  /** Only events of these levels; an event of no level is green. Empty or none: every level. */
  levels?: EventLevel[];
  state?: 'active' | 'ended';
  search?: string;
  hasDetections?: boolean;
  minConfidence?: number;
  hasRecording?: boolean;
  withRecordingInfo?: boolean;
  favoritesOnly?: boolean;
  startMs?: number;
  endMs?: number;
  startedSinceMs?: number;
  limit?: number;
  before?: number;
  [key: string]: unknown;
}

export interface DetectionEventMessage {
  type: DetectionEventType | 'episode';
  data: RecordedEvent;
  /** With type 'episode': the episode that changed; `data` is the event that changed it. */
  episode?: RecordedEpisode;
}

export interface RecordingSegment {
  startTime: number;
  endTime: number;
  cameraId?: string;
  liveTip?: boolean;
}

export interface RecordingState {
  cameraId: string;
  state: 'recording' | 'stopped';
  timestamp: number;
}

export interface RecordingsDeletedEvent {
  cameraId: string;
  startMs: number;
  endMs: number;
}

export interface SystemEvent {
  id: string;
  type: string;
  severity: 'info' | 'success' | 'warning' | 'error';
  cameraId?: string;
  timestamp: number;
  duration?: number;
  message: string;
}

export interface NvrFrame {
  frame: Uint8Array;
  ts: number;
  keyframe: boolean;
}

export interface NvrPlaybackCallbacks {
  onReady(payload: { sessionId: string; videoCodec: string; codecString: string; width: number; height: number; role?: string; audio?: boolean }): void;
  onVideo(payload: { frame: Uint8Array; ts: number; keyframe?: boolean }): void;
  onBatch?(payload: { items: { frame: Uint8Array; ts: number; audio?: boolean }[] }): void;
  onAudio?(payload: { frame: Uint8Array; ts: number }): void;
  onNoData(payload: { ts: number }): void;
}

export interface StorageStats {
  /** Full rolling days with a known start of the archive. Absent on older recorders. */
  sampleDays?: number;
  capacity?: {
    sampleDays: number;
    writingGBPerDay: number;
    reservePercent: number;
    archiveRoomGB: number;
    requiredGB: number;
    shortfallGB: number;
    daysOfSpace: number;
    archiveDays: number;
    limitedBy: 'disk' | 'quota' | 'retention';
  };
  diskTotalGB: number;
  diskUsedGB: number;
  diskFreeGB: number;
  diskFreePercent: number;
  nvrUsedGB: number;
  nvrQuotaGB: number;
  retentionDays: number;
  /** The days of the better picture, 0 when it is kept as long as the rest. */
  fullQualityDays?: number;
  /** The video kept past its days for favourites, the most it may take, and whether that is reached. */
  favorites?: { usedGB: number; limitGB: number; full: boolean };
  smallVolume: boolean;
  paused: boolean;
  cameras: Record<
    string,
    {
      usedBytes: number;
      segmentCount: number;
      oldestDay: string;
      newestDay: string;
      oldestMs?: number;
      newestMs?: number;
      daysCount: number;
      bandwidthMBh: number;
      recordingMode: string;
      isRecording: boolean;
      /** the days of this camera when they are not the general ones */
      retentionDays?: number;
      /** recorded in one stream while the better picture is to go earlier: there is no lighter one to leave */
      oneStream?: true;
      /** the picture of each recorded stream, by its newest files, and what would make the archive better */
      streams?: StreamQuality[];
      advice?: QualityAdvice[];
    }
  >;
}

export interface PluginStorageValues {
  retentionDays: number;
  fullQualityDays: number;
  favoritesGB: number;
  quotaGB: number;
  minFreePercent: number;
  segmentSeconds: number;
  postBufferSeconds: number;
  /** a person's route: the least cosine of a hop between cameras at the middle precision, its minutes, how many in a row */
  routeHopScore?: number;
  routeHopMinutes?: number;
  routeHops?: number;
  /** the package of the detection engine the search in pictures asks first; '' or none: the first that answers */
  pictureSearchEngine?: string;
  /** The VION Video service of the search by actions (action-pass.ts): its address and key. */
  actionService?: string;
  actionServiceKey?: string;
  [key: string]: unknown;
}
/** One crossing of a line as the NVR keeps it (ingestCrossings): `way` in or out when the line has a way in. */
export interface StoredCrossing {
  cameraId: string;
  line: string;
  direction: 'a-to-b' | 'b-to-a';
  way?: 'in' | 'out';
  label: string;
  trackId: number;
  at: number;
}
