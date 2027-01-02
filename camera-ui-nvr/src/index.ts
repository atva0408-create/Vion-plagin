import { API_EVENT, BasePlugin, Severity } from '@camera.ui/sdk';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rename, rm, rmdir, statfs, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { ASSISTANT_TOOLS, callAssistantTool } from './assistant.js';
import { FavoriteTimes, Periods, STREAMS } from './keeping.js';
import { firstPicture, readPicture, readPictures } from './pictures.js';
import { qualityAdvice } from './quality.js';
import { ArchiveSample } from './retention-estimate.js';
import { DailyRecaps } from './daily-recap.js';
import { readAhead } from './read-ahead.js';
import { archiveCoverage } from './insight-tools.js';
import { checkWatch } from './object-memory.js';
import { EventDescriber, QUEUE_LIMIT } from './describer.js';
import { checkExternalEvent } from './external.js';
import { Episodes } from './episodes.js';
import { clipPauses, exportClip, madeH264, mosaic, writeZip, ZIP_MAX_BYTES, zipTooLarge } from './export.js';
import { FaceStore } from './faces.js';
import { matchesEvent } from './filter.js';
import { closeOfPicture, colourOfPicture, cropOfPicture, frameAt, indexedLook, lookOf, patchesOf } from './frames.js';
import { patchOfPicture, rgbPatchOfPicture, sheetOf, squareOf } from './frames.js';
import { NIGHT_COLOUR, NO_FINDER, whenGone, widened } from './gone.js';
import { rateEvent, reviewEvents } from './insights.js';
import type { Highlight } from './insights.js';
import { makeRecap } from './recap.js';
import type { EventThumbnails } from './pictures.js';
import type { Recap } from './recap.js';
import { insidePicture, placeHistory } from './place.js';
import { privacyFilter } from './privacy.js';
import { boxOf, joinVisits, publicVisit, trackedThere, visitsOfSegments, visitsOfTrace, wayThrough } from './visits.js';
import { probeCodec } from './media/codec.js';
import { findH264Encoder, readFramesAsH264 } from './media/transcode.js';
import { PlaybackManager, START_GAP_US } from './playback.js';
import { keyframeAtOrBefore, lastFrameUs, readExact, readFrames, readKeyframe } from './reader.js';
import { FRAME_GAP_US, Recorder } from './recorder.js';
import { planScene } from './scene.js';
import { damagedFolder, damageNotice, damageOf, DamageWatch, dropOld, putAside, Salvage, uncopied } from './recovery.js';
import { lookBand, objectOf, SemanticIndex } from './semantic.js';
import { ActionPass } from './action-pass.js';
import { SHEET } from './actions.js';
import { BUDGET_MS, followThing, thingLook } from './thing.js';
import { READABLE } from './gallery.js';
import { PersonIndex, personEmbeddings, routeOf } from './people.js';
import { PORTION_MS } from './portions.js';
import { FaceMoments, NAMED_FACE, NAMED_MOST, OTHER_FACE, SAME_FACE } from './same-face.js';
import { parseKeyframes, Store } from './store.js';

import type {
  AssistantToolContext,
  AssistantToolResult,
  AssistantToolSpec,
  CameraDevice,
  DetectionEventType,
  DeviceStorage,
  Disposable,
  JsonSchema,
  LoggerService,
  PluginAPI,
} from '@camera.ui/sdk';
import type { AssistantHost } from './assistant.js';
import type { EventDescription, EventPictures } from './describer.js';
import type { EpisodeTrace, RecordedEpisode } from './episodes.js';
import type { ClipPause } from './export.js';
import type { Ahead } from './read-ahead.js';
import type { ExternalEventInput, ExternalEventResult } from './external.js';
import type { FaceImageData, FaceMatchResult, FaceNearestResult, FaceProfile, FaceSighting, IgnoredFace, UnknownFace } from './faces.js';
import type { PersonHit, PersonVector } from './people.js';
import type { SalvageReport } from './recovery.js';
import type { AskedFace, FaceMomentHit } from './same-face.js';
import type { ScenePlan } from './scene.js';
import type { ClipEncoder, ClipReindexStatus, ClipSearchResult, LookHit, TextEmbedding, TextFindAnswer } from './semantic.js';
import type { KeptFrom } from './action-pass.js';
import type { ActionPiece } from './actions.js';
import type { GoneAnswer, Place } from './gone.js';
import type { PlaceHistoryAnswer, PlaceLook, PlaceQuery } from './place.js';
import type { Outlined, PersonThere, Prompt, ThingAnswer, ThingQuery } from './thing.js';
import type { PlaceVisits, RawVisit, TrackThere, VisitTick } from './visits.js';
import type { EventRow, Keyframe, SegmentRow } from './store.js';
import type { IndexFilter } from './vector-index.js';
import type { H264Encoder } from './media/transcode.js';
import type { Frame } from './reader.js';
import type {
  DetectionEventMessage,
  EventAttachments,
  EventLevel,
  EventTrace,
  FindInEventsResult,
  FoundInEvent,
  GetEventsOptions,
  ManualRecording,
  NvrFeatures,
  NvrFrame,
  NvrPlaybackCallbacks,
  PersonRouteResult,
  PluginStorageValues,
  RecordedEvent,
  RecordedSegment,
  RecordingSegment,
  RecordingsDeletedEvent,
  RecordingState,
  SimilarMatch,
  SimilarOptions,
  SimilarQuery,
  SimilarReason,
  SimilarResult,
  SimilarSearched,
  StorageStats,
  StoredCrossing,
  SystemEvent,
  TraceChain,
  TraceFrameTarget,
  TraceTick,
} from './types.js';

type Unsubscribe = () => void;
type Role = 'high' | 'mid' | 'low';
/** What one retention pass met of files it could not delete (deleteSegmentFile). */
interface RetentionPass {
  /** files that failed for the first time, and the first of them with its error */
  newFailures: number;
  first?: string;
  /** deletions refused one after another, and whether that ended them (by days, then again for room) */
  inARow: number;
  refused: boolean;
  /** how many in a row ended them, for the message */
  refusals: number;
}
type ExportQuality = 'best' | 'smallest';

/** A stretch of one camera's recording that leaves as a file of its own. */
interface ExportPiece {
  cameraId: string;
  startUs: number;
  endUs: number;
}

interface ExportEstimateFile {
  cameraId: string;
  day: string;
  startUs: number;
  endUs: number;
  bytes: number;
  missingMs?: number;
  pauses?: { count: number; longest: ClipPause[] };
}

const RETENTION_INTERVAL_MS = 5 * 60_000;
/**
 * The host's ffmpeg: how long what needs it (H.264, exports) waits at the start before going on with another one, and
 * how long after a refused ask it is asked again. An object, not constants: the specs shorten them.
 */
export const FFMPEG_WAIT = { firstMs: 15_000, retryMs: [5_000, 15_000, 30_000, 60_000] };
/** A recorded file that could not be deleted is tried again this long after, not at every pass: a folder of them held every pass up. */
const UNDELETABLE_RETRY_MS = 3_600_000;
/** This many deletions refused in a row end those of a pass (by days, for room): a read-only or failing disk refuses every one. */
const REFUSED_IN_A_ROW = 20;
/**
 * Recorded files without a row are looked for at the start and then once a day, not at every retention pass: it is a
 * walk of the whole archive (199 GB, tens of thousands of files on the bench).
 */
const ORPHAN_SWEEP_MS = 24 * 3_600_000;
/** A copy of a damaged database that failed (no room on the disk) is tried again. */
const SALVAGE_RETRY_MS = 10 * 60_000;
/** Let the cameras and their models start before reading the whole archive from a cold disk. */
const STARTUP_GRACE_MS = 90_000;
/** A file without a row younger than this is never deleted as one: it may be written right now, its row not read yet. */
const ORPHAN_MIN_AGE_MS = 3_600_000;
/** The first VION that keeps the folders left out of a backup when it restores one (keepVideoOutOfBackups). */
const BACKUP_KEEPS_FOLDERS = '2.6.48';
/** What the recorder writes into its `.backupignore`: a marker that starts so is its own. */
const BACKUP_MARKER_MARK = 'VION NVR:';
const BACKUP_MARKER = `${BACKUP_MARKER_MARK} recorded video, left out of the backups of the server (VION ${BACKUP_KEEPS_FOLDERS} and later keep it at a restore)\n`;
/** The package of the VION server, whose runner starts the process of a plugin. */
const SERVER_PACKAGE = '@vionvision/server';
/** The folders and files the recorder writes: recordings/<camera>/<day>/<start ms>-<stream>.ts (recorder.ts). */
const RECORDED_DAY = /^\d{4}-\d{2}-\d{2}$/;
const RECORDED_FILE = /^\d+-(?:high|mid|low)\.ts$/;
/** The counts of the lines are kept for a year and a month whatever the video's retention: a year is compared with the last. */
const CROSSINGS_KEEP_MS = 400 * 86_400_000;
/**
 * Traces cleared per retention run and camera: events a delete (about 300 rows each), deletes a run. The database is
 * synchronous: a backlog of thousands at once held the recorder; the rest goes five minutes later.
 */
const TRACE_PRUNE_EVENTS = 100;
const TRACE_PRUNE_ROUNDS = 2;
/** The size of the database over which the traces of the oldest events go, unless set otherwise. */
const TRACE_CAP_GB = 1;
/** The meta key of the one pass that took «нет» out of the types of older events (Store.dropNoAnswerTypes). */
const NO_ANSWER_TYPES_KEY = 'types_without_no_answers';
/** The streams of a camera do not begin together, each at its own keyframe: this much of the start is not worth a lesser picture. */
const OTHER_STREAM_US = 5_000_000;
/** The meta key of how far each camera's traces were cleared behind its oldest video (enforceRetention). */
const TRACES_CLEARED_KEY = 'traces_cleared_to';
/** The meta key of the cameras with days of their own: kept here, a camera not there yet at a start keeps its days. */
const CAMERA_DAYS_KEY = 'camera_days';
/** The meta key of how far the better picture of each stream was looked through for what a lighter one has too. */
const THINNED_KEY = 'thinned_to';
/** The video of favourites, unless set otherwise; and at most this part of the disk and of the quota, whatever is set. */
const FAVORITES_GB = 10;
const FAVORITES_OF_DISK = 1 / 4;
const FAVORITES_OF_QUOTA = 1 / 2;
/**
 * The meta key of the one pass that ended the files closed by the clock at their last frame before a hole (Recorder:
 * endUs, FRAME_GAP_US). A new key: NVR 0.22.10-11 ended them at their last frame, after a hole too.
 */
const SEGMENT_ENDS_KEY = 'segment_ends_before_holes';
/** A file ending this far past its last keyframe is read for its last frame; a camera's keyframes are seconds apart. */
const LATE_END_US = 60_000_000;
const MERGE_GAP_US = 2_000_000;
/** The writer owns the newest minutes; deleting them is refused. */
const PROTECTED_TAIL_US = 3 * 60_000_000;
const MAX_SYSTEM_EVENTS = 500;
/** Rows one event page may read once it has results (a selective filter scans further for the first one). */
const PAGE_SCAN_ROWS = 20_000;
const STATS_SCAN_ROWS = 100_000;
const STATS_CAP = 5000;
/**
 * Events read from the database at once. The read holds this process, which also takes the cameras' streams and
 * answers for the pictures: 2000 events at once held it 3.5 s on a disk of 5400 rpm (555 MB, 22 000 events).
 */
const SCAN_BATCH = 100;
/** After such a read a count rests for as long as the read took, and no longer than this. */
const SCAN_REST_MS = 50;
const TRACE_PAGE = 60;
const EPISODE_SWEEP_MS = 60_000;
/**
 * An event the server keeps alive sends an update every second: one no update reached this long was lost (a frame
 * worker that crashed, an "end" that never came) and is ended at its last update, as the start of the plugin does.
 * Left "active", it counted in every range from its start to the next restart.
 */
const STALE_ACTIVE_MS = 10 * 60_000;
const STALE_SWEEP_MS = 60_000;
/**
 * The events a restart left without a description are described this long after the start: by then one that goes on
 * (only the plugin was restarted) is active again, and the assistant and the cameras are up.
 */
const LEFT_OVER_AFTER_MS = 2 * 60_000;
/** The events without a description at the end of the last run (undescribed), a JSON list of ids. */
const UNDESCRIBED_KEY = 'events_undescribed';
/** An episode clip starts a little before the camera saw the visit and ends a little after (as in the player). */
const EPISODE_HEAD_MS = 1500;
const EPISODE_TAIL_MS = 2000;
/** What the newest minutes of an export miss is still being written: no pause of the recording. */
const EXPORT_FRESH_US = 90_000_000;
/** The longest pauses an estimate names; the rest are counted. */
const EXPORT_PAUSES_TOLD = 3;
/** A recording started by hand runs this long unless told otherwise, and never longer than the maximum. */
const MANUAL_DEFAULT_MIN = 5;
const MANUAL_MAX_MIN = 120;
/** Keyframes per trace-frames call (thumbnail strip), GOP frames per exact frame. */
const TRACE_MAX_TARGETS = 60;
/** How long a short read (a scrub picture, a trace strip, a hover excerpt) waits for a place to make H.264 in. */
const SHORT_READ_WAIT_MS = 10_000;

/** What is left of a request's wait for places: only the time in the queue counts, not the time making frames. */
interface ShortReadWait {
  leftMs: number;
}

function waiting(wait: ShortReadWait): { waitMs: number; waited: (ms: number) => void } {
  return { waitMs: wait.leftMs, waited: (ms) => (wait.leftMs = Math.max(0, wait.leftMs - ms)) };
}

interface ManagedCamera {
  device: CameraDevice;
  recorders: Map<Role, Recorder>;
  subscriptions: Disposable[];
  /** Recording is enabled but the plan has no free camera slot. */
  overLimit?: boolean;
}

/** Plan limits from the host (VION Cloud plan or local defaults); 0 = unlimited. */
interface Entitlements {
  source: 'cloud' | 'local';
  plan: { id: string; name: string };
  nvr: { maxCameras: number; retentionDays: number };
}

/** An event whose stored picture is to be embedded for the search by description. */
interface PendingScene {
  id: string;
  cameraId: string;
  startTime: number;
  label: string;
}

const ENTITLEMENTS_INTERVAL_MS = 10 * 60_000;
/** How often the search index picks up events that have no vector yet, and how many pictures it embeds in one go. */
const CLIP_AUTO_INTERVAL_MS = 2 * 60_000;
/** The pause between portions while more events wait: long enough to leave the processor to the detection. */
const CLIP_AUTO_BACKLOG_MS = 20_000;
// the pictures are embedded by the detection plugin, on the processor that also detects: a small portion at a time
const CLIP_AUTO_BATCH = 24;
const CLIP_EMBED_BATCH = 8;
const PLUGIN_CALL_TIMEOUT_MS = 30_000;
/** Changes of a place's history shown in pictures (before, after): a handful, each two crops the model looks at. */
const PICTURED_CHANGES = 4;

interface FaceEmbedder {
  embedFaceImages(images: Uint8Array[], config?: Record<string, unknown>): Promise<({ embedding: number[]; embeddingModel: string; quality?: number } | undefined)[]>;
}

interface FacesReindexStatus {
  running: boolean;
  embeddingModel?: string;
  total: number;
  done: number;
  skipped: number;
  skippedNames?: string[];
  error?: string;
}

interface FacesRescanStatus {
  running: boolean;
  total: number;
  done: number;
  matched?: number;
}

/** A face of an event's segment: who it was named and whose track it is on. */
interface VectorFace {
  type?: string;
  label?: string;
  parentTrackId?: number;
}

/** The face of who is asked for (knownFaces): as seen in their event, and the pictures of the person when named. */
interface KnownFaces {
  eventId: string;
  faces: AskedFace[];
  tracks: Set<number | undefined>;
  name?: string;
}

interface FaceAttribute {
  type?: string;
  label?: string;
  confidence?: number;
  embedding?: number[];
  embeddingModel?: string;
  clipEmbedding?: number[];
  clipEmbeddingModel?: string;
  /** server 2.6.88: the embedding is the mean of the faces read, with how clear the best one is and the time they were seen */
  passage?: { quality?: number; from?: number; to?: number };
}

function withTimeout<T>(promise: Promise<T>, ms = PLUGIN_CALL_TIMEOUT_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error('plugin call timed out')), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Thumbnail key the UI expects for an attribute crop: `<seg>:face.<i>`, `<seg>:plate:<text>`, `<seg>:<type>:<label>`. */
function attributeKey(seg: number, index: number, attribute: FaceAttribute | undefined): string {
  if (attribute?.type === 'face') return `${seg}:face.${index}`;
  if (attribute?.type === 'license_plate') return `${seg}:plate:${attribute.label ?? ''}`;
  return `${seg}:${attribute?.type ?? 'attr'}:${attribute?.label ?? index}`;
}

/**
 * Vectors live in their own tables; the stored (and UI-bound) event JSON stays lean. The people of a segment leave
 * only their number: the person vectors went to every listener and into the stored event before.
 */
function withoutVectors(event: RecordedEvent): RecordedEvent {
  return {
    ...event,
    segments: (event.segments ?? []).map(({ personEmbeddings: people, ...segment }) => {
      const count = personEmbeddings({ personEmbeddings: people }).length;
      return {
        ...segment,
        ...(count ? { personVectors: count } : {}),
        attributes: (segment.attributes ?? []).map((a) => {
          const { embedding: _e, clipEmbedding: _c, passage: _p, ...rest } = a as FaceAttribute & Record<string, unknown>;
          return rest;
        }),
      };
    }),
  };
}

/**
 * The people search: raw cosine band of person re-ID (below it nobody alike). Measured on people whose names are known (MEVID,
 * 48 people, 11 cameras, 2026-12-23), each looked for on the other cameras: from 0.525, the middle of the band before
 * (0.4-0.65) and what the page showed, 8 % of their moments were found; from 0.4, the middle now, 53 %, with 5 of 1000
 * other people; from 0.3 73 % with 25.
 */
const PERSON_SCORE_BAND: [number, number] = [0.3, 0.5];
/** A route looks this far before and after the moment by default, at most three hours. */
const PERSON_ROUTE_WINDOW_MS = 30 * 60_000;
const PERSON_ROUTE_MAX_MS = 3 * 3_600_000;
/** Moments on one camera closer than this are one stay (the server files a person per segment of an event). */
const PERSON_ROUTE_GAP_MS = 3 * 60_000;
/**
 * A hop of a route: the best moment of another camera within three minutes of a stay, if its cosine is over 0.35. Measured
 * on the bench (2026-10-12, door and lift, 175 filed people): it is the same person in 41 of 73 passes (56 %) and links
 * someone else in 9 of 296 windows that hold other people (3 %); a floor of 0.525 keeps 17 of the 73. Every
 * hop compounds that 3 %: a chain stops after six.
 */
const PERSON_HOP_MS = 3 * 60_000;
const PERSON_HOP_SCORE = 0.35;
/**
 * The least a hop's threshold is, set or moved by the precision: under it the best person of another camera minutes
 * later is anyone (bench 2026-10-15, 319 people: 75 % of the same minutes of other days pass 0.1, 42 % pass 0.2).
 */
const PERSON_HOP_SCORE_MIN = 0.2;
const PERSON_ROUTE_HOPS = 6;
/** the moments alike a route takes, the most alike: more is a crowd dressed alike (a uniform), and is said (capped) */
const PERSON_ROUTE_HITS = 500;
const PERSON_SEARCH_DAYS = 30;
/** a picture is embedded by a plugin that may load its model first */
const PERSON_EMBED_TIMEOUT_MS = 60_000;

/** What the NVR needs from a PersonEmbedding plugin (the SDK's PersonEmbeddingInterface). */
interface PersonEmbedder {
  embedPersonImages(images: Uint8Array[], config?: Record<string, unknown>): Promise<({ embedding: number[]; embeddingModel: string } | null | undefined)[]>;
}

/** How many ranked matches a page of the search by description is taken from: the page's filters thin them. */
const TEXT_SEARCH_POOL = 2000;
const DAY_MS = 86_400_000;
/**
 * The words of a search found in pictures: a few events a call (a picture takes the finder 1-4 s on a processor), the
 * finds of the latest queries kept (a crop is ≈20 KB) so that paging back asks nothing again. The first call may download
 * and load the models (≈720 MB).
 */
const FIND_EVENTS_A_CALL = 12;
const FIND_KEPT = 400;
const FIND_QUERIES_KEPT = 100;
/** a call carries one picture: the bus ends a call after 30 s, a picture takes the finder 1-4 s */
const FIND_CALL_MS = 60_000;
/** while the finder loads (≈720 MB, downloaded the first time) it is asked again this often, this long at most */
const FIND_LOAD_POLL_MS = 2_000;
const FIND_LOAD_WAIT_MS = 15 * 60_000;
/** No detection plugin here outlines a thing marked on a picture (SAM 2: ONNX and OpenVINO 1.7.4 and later). */
const NO_OUTLINER = 'no detection plugin here outlines a marked thing: ONNX or OpenVINO 1.7.4 or later is needed';
/** The time of a question about a marked thing, from when it is asked (thing.ts BUDGET_MS; the call ends after 10 min). */
const THING_BUDGET_MS = BUDGET_MS;
/** The people the camera tracked about a time: its trace ticks are 500 ms apart, an event lasts up to an hour here. */
const PEOPLE_NEAR_MS = 600;
const TRACK_NEAR_MS = 5_000;
const TRACK_TICKS = 4_000;
// what a model is shown of an event (scenePictures): the picture with the most to see larger than the others, people
// close up out of the full picture of the recording. Together some 2 500 tokens: models at home have few
const SCENE_TICKS = 600;
const SCENE_FRAME_WIDTH = 2560;
const SCENE_MAIN_WIDTH = 1024;
const SCENE_WIDTH = 768;
const SCENE_CLOSE = 448;
const SCENE_MARGIN = 0.15;
/** The file being written is told of every four seconds: this far behind a moment its last picture still stands for it. */
const SCENE_LATE_US = 5_000_000;
const EVENT_LONGEST_MS = 3_600_000;
/** Who was at a place: a week at most, a page of visits, and the time one page may take (in slices, see placeVisits). */
const PLACE_VISITS_MAX_MS = 7 * 86_400_000;
const PLACE_VISITS = 30;
const PLACE_VISITS_LIMIT = 100;
const PLACE_VISITS_BUDGET_MS = 10_000;
const PLACE_VISITS_SLICE_MS = 10;
/** How far before a file with nothing indexed yet the picture of a moment is looked for: a recorder begins the next file at once. */
const PICTURE_BEFORE_US = 60_000_000;
const PLACE_PICTURES_WAITING = 60;

/** A detection plugin's outliner of a thing marked on a picture (sam.py outlineMarked). */
interface Outliner {
  outlineMarked?(pictures: { image: Uint8Array; prompts: Prompt[] }[]): Promise<{ loading?: boolean; pictures: { answers: OutlinedReply[] }[] }>;
}

interface OutlinedReply {
  score: number;
  present: boolean;
  mask?: { box: Place; width: number; height: number; data: Uint8Array; area: number };
}
// a problem of no plugin with a finder, apart from a failure's message: NO_FINDER of gone.ts
/**
 * a query not asked for this long is left (another typed, the page closed): the page asks every 2 s while it looks, a
 * call lasts 30 s at most. Its pictures are not looked at, its failure is not told to a search of the same words later.
 */
const FIND_LEFT_MS = 30_000;

/** The time, favourite and state conditions of an event query, as the store applies them (store.ts eventPage). */
export function inEventRange(row: EventRow, opts: GetEventsOptions): boolean {
  // an event still going on reaches now, as in the store (stillOn)
  const stillOn = row.end_ms === null && row.state === 'active';
  if (opts.startMs !== undefined && !stillOn && (row.end_ms ?? row.start_ms) < opts.startMs) return false;
  if (opts.endMs !== undefined && row.start_ms > opts.endMs) return false;
  if (opts.startedSinceMs !== undefined && row.start_ms < opts.startedSinceMs) return false;
  if (opts.before !== undefined && row.start_ms >= opts.before) return false;
  if (opts.favoritesOnly && row.favorite !== 1) return false;
  if (opts.state && row.state !== opts.state) return false;
  return true;
}

/** A JSON list of strings; a missing or broken value is an empty one. */
function stringList(json: string | undefined): string[] {
  try {
    const list: unknown = JSON.parse(json ?? '[]');
    return Array.isArray(list) ? list.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

/** Numbers by camera as kept in the database (how far a clearing got, the days of a camera): what is no number is left out. */
function clearedTo(json: string | undefined): Map<string, number> {
  let kept: unknown;
  try {
    kept = JSON.parse(json ?? '{}');
  } catch {
    // a broken value is no progress: the cameras are read from their first events, as before it was kept
    return new Map();
  }
  if (!kept || typeof kept !== 'object') return new Map();
  return new Map(Object.entries(kept).filter((entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1]) && entry[1] >= 0));
}

/** `ready`: the video of the camera comes and an event would be recorded (Recorder.ready); not said of a camera that is not recorded. */
interface RecordingStatus { paused: boolean; cameras: Record<string, { isRecording: boolean; ready?: boolean }> }

export default class VionNvr extends BasePlugin<PluginStorageValues> {
  private store!: Store;
  private semantic!: SemanticIndex;
  private people!: PersonIndex;
  /** the faces of the moments, read by the first people search */
  private sameFace!: FaceMoments;
  /** one people search at a time: each reads the vectors of its window from the disk */
  private similarChain: Promise<unknown> = Promise.resolve();
  private readonly visitPictures = { chain: Promise.resolve() as Promise<unknown>, waiting: 0 };
  /** one search for a thing's going at a time (objectGone) */
  private goneChain: Promise<unknown> = Promise.resolve();
  private reviewing = false;
  private analyzingArchive = false;
  private dailyReports?: DailyRecaps;
  private watchTimer?: NodeJS.Timeout;
  private checkingWatch = false;
  /**
   * Up to when the traces of each camera were cleared behind its oldest video: a pass reads the events from there on.
   * Kept in the database: kept in memory only, each start read every old event of each camera on a cold disk (1 818 on
   * the bench, the recorder held for seconds while the engines loaded from the same disk, 2026-10-16)
   */
  private tracesClearedTo = new Map<string, number>();
  /** The days set for a camera alone, as its settings say (CAMERA_DAYS_KEY). */
  private cameraDays = new Map<string, number>();
  /** How far the better picture of each stream (`<camera>/<role>`) was looked through (THINNED_KEY). */
  private thinnedTo = new Map<string, number>();
  /** When the video of a favourite last found no room (told once until there is room again), 0 for never. */
  private favoritesRefusedAt = 0;
  /** finds by query and event, oldest first (findInEvents) */
  private finds = new Map<string, FoundInEvent>();
  /** what the finder made of each query: in English, and the score from which a box is the thing */
  private findQueries = new Map<string, { english: string; foundScore?: number }>();
  /** the pictures still to look at, in the order asked; one at a time */
  private findQueue: { query: string; language: string; id: string }[] = [];
  private findWorking = false;
  /** a query whose looking failed, until its next call is told */
  private findProblems = new Map<string, string>();
  /** when each query was asked for last, the oldest first */
  private findAsked = new Map<string, number>();
  /** the plugin whose finder answered last */
  private findEncoder: ClipEncoder | undefined;
  /** the plugin whose outliner answered last */
  private outliner: Outliner | undefined;
  /** the detection engines with CLIP here (package names), for the choice of the one the search in pictures asks */
  private clipEngines: string[] = [];
  private faces!: FaceStore;
  private describer!: EventDescriber;
  /** Left without a description by the last run, not yet handed to the describer (describeLeftOver). */
  private undescribed: string[] = [];
  private leftOverTimer: NodeJS.Timeout | undefined;
  private episodes!: Episodes;
  private episodeTimer: NodeJS.Timeout | undefined;
  private staleTimer: NodeJS.Timeout | undefined;
  private readonly proxies = new Map<string, unknown>();
  /**
   * How far back a hover preview decodes from the keyframe before the event: 8 s is 240 frames at 30 fps, so the
   * excerpt still fits the 360-frame budget behind it. Further back it starts at a later keyframe.
   */
  private previewPrerollUs = 8_000_000;
  /** the search by what happens: the archive seen by the VION Video service */
  private actions!: ActionPass;
  private actionTimer?: NodeJS.Timeout;
  private clipStatus: ClipReindexStatus = { running: false, total: 0, done: 0, skipped: 0 };
  private clipCancel = false;
  private clipAutoTimer: NodeJS.Timeout | undefined;
  private clipAutoBusy = false;
  private clipAutoSoon: NodeJS.Timeout | undefined;
  private clipAutoAdded = 0;
  /** Events the automatic indexing cannot give a vector (no stored picture, or the plugin made none of it). */
  private readonly clipAutoSkipped = new Set<string>();
  /** The indexing problem last logged as a warning: the passes that hit the same one do not repeat it. */
  private clipProblem: string | undefined;
  private readonly clipListeners = new Set<(s: ClipReindexStatus) => void>();
  private facesReindexStatus: FacesReindexStatus = { running: false, total: 0, done: 0, skipped: 0 };
  private facesReindexCancel = false;
  private readonly facesReindexListeners = new Set<(s: FacesReindexStatus) => void>();
  private rescanStatus: FacesRescanStatus = { running: false, total: 0, done: 0 };
  private readonly rescanListeners = new Set<(s: FacesRescanStatus) => void>();
  private playback!: PlaybackManager;
  private ffmpegPath = 'ffmpeg';
  /** Found at the first playback that needs it. */
  private h264Encoder?: Promise<H264Encoder>;
  /** the ffmpeg the encoder was looked for with */
  private h264EncoderFor?: string;
  /** Settles when the host's ffmpeg is known (or not coming): the encoder is tried with the ffmpeg that will make it. */
  private ffmpegFound: Promise<void> = Promise.resolve();
  /** How long the database took to open while the plugin was made: the server waits for that with its cameras. */
  private openedMs = 0;
  /** The database is being read into memory; what goes through the archive by the clock waits for that. */
  private ahead: Ahead | undefined;
  private probeH264Encoder: (ffmpegPath: string) => Promise<H264Encoder> = (ffmpegPath) => findH264Encoder(ffmpegPath);
  private readonly cameras = new Map<string, ManagedCamera>();
  private retentionTimer: NodeJS.Timeout | undefined;
  /** The retention pass that runs: the next tick of the timer waits for it instead of starting a second one over it. */
  private retaining: Promise<void> | undefined;
  private cleanup = Promise.resolve();
  /**
   * Recorded files the retention could not delete, by the id of their row: when it last tried and their size. Told
   * once, tried again an hour later, and out of the quota: the recorder cannot make room with them.
   */
  private readonly undeletable = new Map<number, { atMs: number; bytes: number }>();
  /** A pass ended with the disk refusing every deletion: told once, until a deletion goes through again. */
  private refusing = false;
  private orphanTimer: NodeJS.Timeout | undefined;
  /** The damaged databases of before whose rows are still to be copied; the look for files without a row waits for them. */
  private salvages: Salvage[] = [];
  private salvaging = false;
  private salvageTimer: NodeJS.Timeout | undefined;
  private readonly damage = new DamageWatch();
  /** the damaged database is being put aside: the process ends */
  private replacing = false;
  private startupTimer: NodeJS.Timeout | undefined;
  private sweeping = false;
  /**
   * The recorded files without a row the last look found within the days kept, the oldest first, and their bytes:
   * the free-space guard and the quota delete them before any recording the archive knows (sweepOrphans).
   */
  private orphans: { path: string; bytes: number; mtimeMs: number }[] = [];
  private orphanBytes = 0;
  private entitlementsTimer: NodeJS.Timeout | undefined;
  /** Unknown until the host answers (older hosts without the call: no limits). */
  private entitlements: Entitlements | undefined;
  private instanceId = '';
  private paused = false;
  private ready: Promise<void>;
  private markReady!: () => void;

  private readonly eventChains = new Map<string, Promise<void>>();
  /** The adds and releases of each camera waiting for the one before (forCamera). */
  private readonly cameraChains = new Map<string, Promise<void>>();
  private readonly detectionListeners = new Set<(m: DetectionEventMessage) => void>();
  private readonly deletedListeners = new Set<(ids: string[]) => void>();
  private readonly recordingsDeletedListeners = new Set<(e: RecordingsDeletedEvent) => void>();
  private readonly systemListeners = new Set<(e: SystemEvent) => void>();
  private readonly stateListeners = new Map<string, Set<(s: RecordingState) => void>>();
  private readonly systemEvents: SystemEvent[] = [];
  private readonly manual = new Map<string, { startedAt: number; untilMs: number; timer: NodeJS.Timeout }>();
  private readonly manualListeners = new Set<(s: ManualRecording) => void>();
  /** External events waiting to close; on a stop they stay open and the next start closes them. */
  private readonly externalTimers = new Set<NodeJS.Timeout>();
  /** Export folders being filled right now: the cleanup of empty ones leaves them alone. */
  private readonly exporting = new Set<string>();
  /** Time zone names of clients that this server does not know, each reported once. */
  private readonly unknownZones = new Set<string>();
  private stopping = false;

  constructor(logger: LoggerService, api: PluginAPI, storage: DeviceStorage<PluginStorageValues>) {
    super(logger, api, storage);
    this.ready = new Promise((resolve) => (this.markReady = resolve));
    // the host awaits configureCameras() before FINISH_LAUNCHING: the store must be usable right away
    this.init();
    this.api.on(API_EVENT.FINISH_LAUNCHING, () => void this.start());
    this.api.on(API_EVENT.SHUTDOWN, () => this.stop());
  }

  get storageSchema(): JsonSchema[] {
    return [
      {
        type: 'string',
        key: 'plan',
        title: 'Тариф',
        description: 'Лимиты записи задаёт тариф VION Cloud владельца сервера. Сменить тариф: cloud.vionvision.tech → «Тариф».',
        group: 'License',
        readonly: true,
        onGet: async () => {
          await this.refreshEntitlements();
          return this.planSummary();
        },
      },
      {
        type: 'number',
        key: 'retentionDays',
        title: 'Хранить записи, дней',
        description:
          'Видео и события старше этого срока удаляются автоматически, кроме избранных. Отдельной камере можно задать свой срок: ' +
          'настройки камеры → «Запись». Не больше срока, который даёт тариф.',
        group: 'Storage',
        defaultValue: 14,
        minimum: 1,
        maximum: 3650,
        step: 1,
        store: true,
      },
      {
        type: 'number',
        key: 'fullQualityDays',
        title: 'Хранить высокое разрешение, дней',
        description:
          'Через столько дней видео в высоком разрешении удаляется, а в низком остаётся до конца срока: на тот же диск помещается больше дней. ' +
          'Камера, которая пишет один поток, хранит его весь срок. 0 — хранить всё одинаково.',
        group: 'Storage',
        defaultValue: 0,
        minimum: 0,
        maximum: 3650,
        step: 1,
        store: true,
      },
      {
        type: 'number',
        key: 'favoritesGB',
        title: 'Видео избранного, ГБ',
        description:
          'Видео избранных событий не удаляется по сроку и при нехватке места, пока всё вместе занимает не больше этого, четверти диска и половины ' +
          'лимита архива. Дольше срока, который даёт тариф, оно не хранится. 0 — удалять вместе с остальным.',
        group: 'Storage',
        defaultValue: FAVORITES_GB,
        minimum: 0,
        maximum: 100_000,
        step: 1,
        store: true,
      },
      {
        type: 'number',
        key: 'quotaGB',
        title: 'Лимит архива, ГБ',
        description: '0 — без лимита (архив ограничен только свободным местом на диске).',
        group: 'Storage',
        defaultValue: 0,
        minimum: 0,
        step: 1,
        store: true,
      },
      {
        type: 'number',
        key: 'traceCapGB',
        title: 'Предел базы событий, ГБ',
        description: 'Больше этого — стираются следы обнаружений (рамки поверх записи) самых старых событий. События и записи остаются. 0 — без предела.',
        group: 'Storage',
        defaultValue: TRACE_CAP_GB,
        minimum: 0,
        step: 0.5,
        store: true,
      },
      {
        type: 'number',
        key: 'minFreePercent',
        title: 'Минимум свободного места, %',
        description: 'Когда свободного места меньше, самые старые записи удаляются. Видео избранного остаётся.',
        group: 'Storage',
        defaultValue: 5,
        minimum: 1,
        maximum: 50,
        step: 1,
        store: true,
      },
      {
        type: 'number',
        key: 'postBufferSeconds',
        title: 'Запись после события, с',
        description: 'Режим «по событию»: сколько секунд писать после окончания движения.',
        group: 'Storage',
        defaultValue: 10,
        minimum: 0,
        maximum: 300,
        step: 1,
        store: true,
      },
      {
        type: 'number',
        key: 'segmentSeconds',
        title: 'Длина файла записи, с',
        description: 'Архив хранится файлами такой длины; короче — точнее удаление, длиннее — меньше файлов.',
        group: 'Storage',
        defaultValue: 60,
        minimum: 10,
        maximum: 600,
        step: 5,
        store: true,
        // running recorders keep the length they were built with until they are synced
        onSet: async () => this.syncAll(),
      },
      {
        type: 'boolean',
        key: 'recordAudio',
        title: 'Записывать звук',
        description:
          'Звук с камер сохраняется в архиве и слышен при просмотре и в экспортированном видео. Работает, только если камера ' +
          'отдаёт звук (в её собственных настройках он должен быть включён). Запись со звуком идёт через ffmpeg: он переводит ' +
          'любой звук в AAC. Запись звука регулируется законом: предупредите людей, которых он касается.',
        group: 'Storage',
        defaultValue: false,
        store: true,
        // recorders read the flag when they are built
        onSet: async () => this.syncAll(),
      },
      {
        type: 'string',
        key: 'recordAudioCameras',
        title: 'Записывать звук с отдельных камер',
        description:
          'Если общая запись звука выключена, перечислите имена или идентификаторы камер через запятую. ' +
          'Убедитесь, что камеры передают звук и у вас есть разрешение на его запись.',
        group: 'Storage',
        defaultValue: '',
        store: true,
        onSet: async () => this.syncAll(),
      },
      {
        type: 'boolean',
        key: 'aiDescriptions',
        title: 'Описания событий ИИ',
        description:
          'После каждого события с человеком, транспортом или животным модель ассистента описывает, что произошло ' +
          '(«курьер оставил посылку у двери»). Описания видны в записях и ищутся в «ИИ-поиске». ' +
          'Нужна модель, понимающая картинки (Настройки → Ассистент), и разрешение для VION NVR.',
        group: 'AI',
        defaultValue: false,
        store: true,
      },
      {
        type: 'boolean',
        key: 'aiNotify',
        title: 'Умные уведомления',
        description:
          'Отправлять описание события уведомлением («Курьер оставил посылку»). ' +
          'Чтобы не получать два уведомления, отключите обычные уведомления о детекции у этих камер.',
        group: 'AI',
        defaultValue: false,
        store: true,
      },
      {
        type: 'number',
        key: 'aiMaxPerHour',
        title: 'Описаний в час, не больше',
        description: 'Ограничение расхода модели: события сверх лимита остаются без описания. 0 — без ограничения.',
        group: 'AI',
        defaultValue: 60,
        minimum: 0,
        maximum: 3600,
        step: 1,
        store: true,
      },
      {
        type: 'number',
        key: 'personSearchDays',
        title: 'Хранить данные поиска людей, дней',
        description:
          'Поиск похожих людей сравнивает одежду и телосложение. Эти данные старше срока удаляются, даже у избранных событий; ' +
          'сами события остаются. Чем дольше срок, тем старше записи, где человека можно найти. 0 — столько же, сколько ' +
          'события. Данные собираются только с камер, которым в настройках назначена «Идентификация людей (Re-ID)».',
        group: 'People',
        defaultValue: PERSON_SEARCH_DAYS,
        minimum: 0,
        maximum: 3650,
        step: 1,
        store: true,
      },
      {
        type: 'number',
        key: 'routeHopScore',
        title: 'Переход между камерами: сходство от',
        description:
          'Маршрут человека идёт от камеры к камере: от конца остановки — к самому похожему человеку на другой камере за ' +
          'несколько минут. Между камерами Re-ID слабее, поэтому порог ниже, чем для остановок. Выше — меньше чужих людей ' +
          'в маршруте, но и переходов меньше. Это порог при средней точности: ползунок «Точнее» на странице записей ' +
          'сдвигает его вместе с порогом остановок, но не ниже 0,2: ниже на другой камере подходит почти любой человек. ' +
          'На стенде при 0,35 найдено 56 % проходов, чужой человек — в 3 % окон.',
        group: 'People',
        defaultValue: PERSON_HOP_SCORE,
        minimum: PERSON_HOP_SCORE_MIN,
        maximum: 0.65,
        step: 0.01,
        store: true,
      },
      {
        type: 'number',
        key: 'routeHopMinutes',
        title: 'Переход между камерами: за сколько минут',
        description: 'Сколько минут после конца остановки (и до её начала) ищется человек на другой камере.',
        group: 'People',
        defaultValue: PERSON_HOP_MS / 60_000,
        minimum: 1,
        maximum: 15,
        step: 1,
        store: true,
      },
      {
        type: 'number',
        key: 'routeHops',
        title: 'Переходов подряд, не больше',
        description: 'Каждый переход прибавляет ошибку: цепочка обрывается после стольких. 0 — маршрут только по сходству, без переходов.',
        group: 'People',
        defaultValue: PERSON_ROUTE_HOPS,
        minimum: 0,
        maximum: 20,
        step: 1,
        store: true,
      },
      {
        type: 'button',
        key: 'personSearchClear',
        title: 'Удалить данные поиска людей',
        description: 'Удаляет всё, по чему ищутся похожие люди. События и записи остаются.',
        group: 'People',
        onSet: async () => {
          await this.ready;
          this.logger.log(`Данные поиска людей удалены: ${this.people.clear()}`);
        },
      },
      this.pictureSearchEngineSchema(),
      {
        type: 'string',
        key: 'actionService',
        title: 'Адрес службы VION Video',
        description:
          'Служба VION Video на вашем сервере с видеокартой смотрит короткие отрезки записей, и «ИИ-поиск» находит то, что происходит: ' +
          '«человек упал», «люди дерутся», «передают вещь». Просматриваются новые события и весь архив, начиная с последних. ' +
          'Как установить службу — в справке, «Поиск по действиям». Например: http://192.168.1.50:8097. Пусто — поиск по действиям выключен. ' +
          'Кадры камер, закрытых от модели в настройках приватности, не отправляются.',
        group: 'Actions',
        defaultValue: '',
        store: true,
        onSet: async () => void this.actions.run(),
      },
      {
        type: 'string',
        key: 'actionServiceKey',
        title: 'Ключ службы VION Video',
        description: 'Его выводит установка службы. Без верного ключа служба не отвечает.',
        format: 'password',
        group: 'Actions',
        defaultValue: '',
        store: true,
        onSet: async () => void this.actions.run(),
      },
      {
        type: 'string',
        key: 'actionStatus',
        title: 'Состояние службы VION Video',
        description: 'Отвечает ли служба и сколько событий архива она просмотрела.',
        group: 'Actions',
        readonly: true,
        onGet: async () => this.actionStatusText(),
      },
      {
        type: 'string',
        key: 'aiStatus',
        title: 'Модель',
        description: 'Модель ассистента, которой пользуется NVR. Выбирается в Настройки → Ассистент.',
        group: 'AI',
        readonly: true,
        onGet: async () => this.aiStatusText(),
      },
    ];
  }

  /** The choice of the engine that finds words in pictures, among those installed (and the one chosen, if gone). */
  private pictureSearchEngineSchema(): JsonSchema {
    const chosen = typeof this.storage.values.pictureSearchEngine === 'string' ? this.storage.values.pictureSearchEngine : '';
    const engines = chosen && !this.clipEngines.includes(chosen) ? [...this.clipEngines, chosen] : this.clipEngines;
    const label = (name: string) => `${name.replace(/^@vionvision\/camera-ui-/, '')}${this.clipEngines.includes(name) ? '' : ' — не установлен'}`;
    return {
      type: 'string',
      key: 'pictureSearchEngine',
      title: 'Движок поиска по картинкам',
      description: 'Какой движок распознавания ищет слова в кадрах архива. «Автоматически» — первый ответивший; выбранный, если он недоступен, заменяет другой.',
      group: 'AI',
      defaultValue: '',
      enum: ['', ...engines],
      enumLabels: { '': 'Автоматически', ...Object.fromEntries(engines.map((name) => [name, label(name)])) },
      store: true,
    };
  }

  /** The engines with CLIP as the host lists them: the choice of the settings follows them. */
  private noteClipEngines(infos: { name?: string }[]): void {
    const engines = [...new Set(infos.flatMap((info) => (info.name ? [info.name] : [])))].sort();
    if (engines.join('\n') === this.clipEngines.join('\n')) return;
    this.clipEngines = engines;
    const storage = this.storage as unknown as { hasSchema?(key: string): boolean; changeSchema?(key: string, schema: JsonSchema): Promise<void> };
    if (!storage.hasSchema?.('pictureSearchEngine') || !storage.changeSchema) return;
    storage
      .changeSchema('pictureSearchEngine', this.pictureSearchEngineSchema())
      .catch((error: Error) => this.logger.warn(`The choice of the engine of the search in pictures was not updated: ${error.message}`));
  }

  private async actionStatusText(): Promise<string> {
    await this.ready;
    const state = await this.actions.state();
    if (!state) return 'Выключен: адрес службы не задан';
    const { progress } = state;
    const seen = progress ? `просмотрено событий: ${progress.seen} из ${progress.all}, отрезков видео: ${progress.pieces}` : '';
    switch (state.problem) {
      case undefined:
        return [
          `Работает${state.cards?.length ? ` (${state.cards.join(', ')})` : ''}`,
          seen,
          ...(state.home ? [] : ['адрес вне дома: кадры уходят по интернету']),
        ].join(' · ');
      case 'address':
        return 'Адрес не подходит: нужен вид http://192.168.1.50:8097';
      case 'insecure':
        return 'Адрес вне домашней сети должен начинаться с https://: иначе ключ и кадры идут открытым текстом';
      case 'server':
        return 'Обновите сервер VION: эта версия не сообщает, какие камеры закрыты от модели, поэтому кадры не отправляются';
      case 'denied':
        return 'Служба не принимает ключ: проверьте «Ключ службы VION Video»';
      case 'busy':
        return ['Служба занята или ещё загружает модель', seen].filter(Boolean).join(' · ');
      case 'unreachable':
        return `Служба не отвечает: ${state.message ?? 'нет связи'}`;
      default:
        return `Служба ответила ошибкой: ${state.message ?? 'неизвестно'}`;
    }
  }

  private async aiStatusText(): Promise<string> {
    try {
      const access = await this.api.coreManager.assistantAccess();
      if (!access.allowed) return 'Не разрешено: Настройки → Ассистент → разрешите модель для VION NVR';
      if (access.vision === false) return `${access.model ?? 'модель'}: не понимает картинки — выберите модель с поддержкой изображений`;
      return `${access.model ?? 'модель ассистента'}${access.vision ? ' · картинки: да' : ''}`;
    } catch {
      return 'Модель ассистента недоступна';
    }
  }

  // ---------------------------------------------------------------- lifecycle

  private get dataDir(): string {
    return this.api.storagePath;
  }

  private get recordingsDir(): string {
    return join(this.dataDir, 'recordings');
  }

  private get setting(): Required<
    Pick<PluginStorageValues, 'retentionDays' | 'fullQualityDays' | 'favoritesGB' | 'quotaGB' | 'minFreePercent' | 'segmentSeconds' | 'postBufferSeconds'>
  > {
    const v = this.storage.values;
    return {
      retentionDays: this.capRetention(Number(v.retentionDays) || 14),
      fullQualityDays: Math.max(0, Math.floor(Number(v.fullQualityDays) || 0)),
      favoritesGB: Math.max(0, Number(v.favoritesGB ?? FAVORITES_GB) || 0),
      quotaGB: Number(v.quotaGB) || 0,
      minFreePercent: Number(v.minFreePercent) || 5,
      segmentSeconds: Number(v.segmentSeconds) || 60,
      postBufferSeconds: Number(v.postBufferSeconds ?? 10),
    };
  }

  /** The hops of a person's route as set (People); what is stored that is no number is the default. */
  private get routeSetting(): { hopScore: number; hopMs: number; hops: number } {
    const v = this.storage.values;
    const num = (value: unknown, fallback: number, min: number, max: number) => {
      const n = typeof value === 'number' || (typeof value === 'string' && value.trim()) ? Number(value) : Number.NaN;
      return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
    };
    return {
      hopScore: num(v.routeHopScore, PERSON_HOP_SCORE, PERSON_HOP_SCORE_MIN, 0.65),
      hopMs: num(v.routeHopMinutes, PERSON_HOP_MS / 60_000, 1, 15) * 60_000,
      hops: Math.round(num(v.routeHops, PERSON_ROUTE_HOPS, 0, 20)),
    };
  }

  /** The size of the database over which the oldest traces go (Storage); 0: no size. */
  private traceCapBytes(): number {
    const gb = Number(this.storage.values.traceCapGB ?? TRACE_CAP_GB);
    return Number.isFinite(gb) && gb > 0 ? gb * 1e9 : 0;
  }

  /** The days set for a camera alone (its settings, «Запись»), by the plan at most; cameras kept like the rest are not in it. */
  private ownDays(): Map<string, number> {
    return new Map([...this.cameraDays].map(([id, days]) => [id, this.capRetention(days)]));
  }

  /**
   * The days of a camera are remembered here too: the retention runs at the start, before the cameras are there, and
   * by the general days it deleted what a camera kept longer.
   */
  private rememberDays(device: CameraDevice): void {
    const set = Math.floor(Number((device.recordingSettings as { retentionDays?: number } | undefined)?.retentionDays));
    const days = set > 0 ? set : undefined;
    if (this.cameraDays.get(device.id) === days) return;
    if (days === undefined) this.cameraDays.delete(device.id);
    else this.cameraDays.set(device.id, days);
    this.store.setMeta(CAMERA_DAYS_KEY, JSON.stringify(Object.fromEntries(this.cameraDays)));
    this.logger.log(`«${device.name}»: ${days === undefined ? 'архив хранится как у всех камер' : `архив хранится ${this.capRetention(days)} дн.`}`);
  }

  private periods(now = Date.now()): Periods {
    const s = this.setting;
    return new Periods(this.store, s.retentionDays, s.fullQualityDays, this.ownDays(), now * 1000);
  }

  /** The bytes the video of favourites may take: what is set, and never most of the disk or of the quota. */
  private favoritesLimit(diskBytes: number): number {
    const { favoritesGB, quotaGB } = this.setting;
    const gb = 1024 ** 3;
    return Math.min(favoritesGB * gb, diskBytes > 0 ? diskBytes * FAVORITES_OF_DISK : Infinity, quotaGB > 0 ? quotaGB * gb * FAVORITES_OF_QUOTA : Infinity);
  }

  private capRetention(days: number): number {
    const max = this.entitlements?.nvr.retentionDays ?? 0;
    return max > 0 ? Math.min(days, max) : days;
  }

  private async refreshEntitlements(): Promise<void> {
    const core = this.api.coreManager as unknown as { getEntitlements?: () => Promise<Entitlements> };
    if (typeof core.getEntitlements !== 'function') return;
    try {
      const next = await core.getEntitlements();
      const changed = JSON.stringify(next) !== JSON.stringify(this.entitlements);
      this.entitlements = next;
      if (changed) {
        this.logger.log(`Plan: ${this.planSummary()}`);
        this.syncAll();
      }
    } catch (error) {
      this.logger.debug(`Entitlements unavailable: ${(error as Error).message}`);
    }
  }

  private planSummary(): string {
    const e = this.entitlements;
    if (!e) return 'без ограничений';
    const cams = e.nvr.maxCameras > 0 ? `до ${e.nvr.maxCameras} камер с записью` : 'запись со всех камер';
    const days = e.nvr.retentionDays > 0 ? `архив до ${e.nvr.retentionDays} дн.` : 'архив без ограничения срока';
    return e.source === 'cloud' ? `VION Cloud · ${e.plan.name}: ${cams}, ${days}` : `Сервер не привязан к VION Cloud: ${cams}, ${days}`;
  }

  /**
   * The server read a changed plan (the cloud told it): applied now instead of at the next question, which comes
   * every ten minutes. A plan with more cameras starts their recording, one with fewer stops the cameras over it.
   */
  public async reloadEntitlements(): Promise<void> {
    await this.ready;
    await this.refreshEntitlements();
  }

  /** Plan limits and which cameras use the recording slots (settings dashboard). */
  public async getRecordingPlan(): Promise<{
    source: 'cloud' | 'local' | 'none';
    planName: string;
    maxCameras: number;
    retentionDays: number;
    recording: string[];
    overLimit: string[];
  }> {
    await this.ready;
    const e = this.entitlements;
    const licensed = this.licensedCameraIds();
    const wanting = [...this.cameras.values()].filter((c) => isRecordingWanted(c.device)).map((c) => c.device.id);
    return {
      source: e?.source ?? 'none',
      planName: e?.plan.name ?? '',
      maxCameras: e?.nvr.maxCameras ?? 0,
      retentionDays: e?.nvr.retentionDays ?? 0,
      recording: wanting.filter((id) => licensed.has(id)),
      overLimit: wanting.filter((id) => !licensed.has(id)),
    };
  }

  /** Cameras allowed to record: the first `maxCameras` in the order recording was enabled (persisted). */
  private licensedCameraIds(): Set<string> {
    const wanting = [...this.cameras.values()].filter((c) => isRecordingWanted(c.device)).map((c) => c.device.id);
    const saved = this.store.meta('record_order') ?? '[]';
    const order = (JSON.parse(saved) as string[]).filter((id) => wanting.includes(id));
    for (const id of wanting) if (!order.includes(id)) order.push(id);
    const updated = JSON.stringify(order);
    if (updated !== saved) this.store.setMeta('record_order', updated);
    const max = this.entitlements?.nvr.maxCameras ?? 0;
    return new Set(max > 0 ? order.slice(0, max) : order);
  }

  private syncAll(): void {
    for (const managed of this.cameras.values()) this.syncRecorders(managed);
  }

  /**
   * The server's backup copies the whole storage of a plugin and leaves out a folder with a `.backupignore` in it
   * (server/src/api/services/backup.service.ts): every backup took the whole archive of recordings (199 GB on the
   * bench) and the exports. Written at every start, so an install that recorded before has it too. The database, the
   * pictures of events and faces stay in the backup: small, and not to be had again.
   *
   * Only on a server that keeps such folders when it restores a backup (VION 2.6.48): an older one replaces the whole
   * storage of the plugins with the backup's, and the archive left out of it was deleted. The store installs the
   * recorder there all the same (its requirement is a warning to accept, and «update all» does not read it), so the
   * recorder looks itself; a server it cannot tell the version of is taken for an older one. There the marker of an
   * earlier start (the server put back to an older version) is taken away again, one set by hand is left.
   */
  private keepVideoOutOfBackups(): void {
    const version = serverVersion(process.argv[1]);
    const keeps = version !== undefined && versionAtLeast(version, BACKUP_KEEPS_FOLDERS);
    for (const dir of [this.recordingsDir, join(this.dataDir, 'exports'), damagedFolder(this.dataDir)]) {
      const marker = join(dir, '.backupignore');
      // made with the first damaged database, if ever
      if (dir === damagedFolder(this.dataDir) && !existsSync(dir)) continue;
      try {
        if (keeps) {
          mkdirSync(dir, { recursive: true });
          if (!existsSync(marker)) writeFileSync(marker, BACKUP_MARKER);
        } else if (existsSync(marker) && readFileSync(marker, 'utf8').startsWith(BACKUP_MARKER_MARK)) {
          rmSync(marker);
        }
      } catch (error) {
        const what = keeps ? `goes into the backups of the server, ${marker} was not written` : `is left out of the backups, ${marker} was not removed`;
        this.logger.warn(`${dir} ${what}: ${(error as Error).message}`);
      }
    }
    if (!keeps) {
      const server = `VION ${version ?? 'of a version the recorder cannot read'}`;
      this.logger.log(`${server}: the recordings stay in the backups of the server; one before ${BACKUP_KEEPS_FOLDERS} deletes what a backup leaves out at a restore`);
    }
  }

  /**
   * Opens the database. A damaged one ended the start here, at every try, and no camera was recorded: it is put aside
   * and the recording begins in a new one; its rows follow (salvageDamaged).
   */
  private init(): void {
    try {
      this.open();
    } catch (error) {
      if (!damageOf(error)) throw error;
      try {
        this.store?.close();
      } catch {
        // closed already, by the failed opening
      }
      const file = putAside(this.dataDir, (error as Error).message);
      this.logger.error(`The database of the archive is damaged (${(error as Error).message}): put aside as ${file}, the recording goes on in a new one`);
      this.open();
    }
  }

  private open(): void {
    const began = performance.now();
    mkdirSync(this.recordingsDir, { recursive: true });
    this.keepVideoOutOfBackups();
    this.readDatabaseAhead();
    this.store = new Store(join(this.dataDir, 'nvr.db'), this.recordingsDir);
    this.salvages = this.openSalvages();
    this.instanceId = this.store.meta('instance_id') ?? randomUUID();
    this.store.setMeta('instance_id', this.instanceId);
    this.tracesClearedTo = clearedTo(this.store.meta(TRACES_CLEARED_KEY));
    this.cameraDays = clearedTo(this.store.meta(CAMERA_DAYS_KEY));
    this.thinnedTo = clearedTo(this.store.meta(THINNED_KEY));
    // their vectors are read after the launch (start): read here, the first portion ran in the constructor, and the
    // server waits for that with its cameras, so nothing was recorded meanwhile (30 s on the bench's hard disk)
    this.semantic = new SemanticIndex(this.store.sql);
    this.people = new PersonIndex(this.store.sql);
    this.faces = new FaceStore(this.store.sql, join(this.dataDir, 'faces'));
    this.sameFace = new FaceMoments(this.store.sql);
    this.firstOfDamaged();
    this.describer = new EventDescriber(this.store.sql, {
      ask: (request) => this.api.coreManager.assistantAsk(request),
      access: () => this.api.coreManager.assistantAccess(),
      pictures: (event) => this.describePictures(event),
      cameraName: (cameraId) => this.cameras.get(cameraId)?.device.name ?? cameraId,
      settings: () => {
        const v = this.storage.values;
        return { enabled: v.aiDescriptions === true, notify: v.aiNotify === true, maxPerHour: Number(v.aiMaxPerHour ?? 60) };
      },
      save: (eventId, description) => this.saveDescription(eventId, description),
      notify: (event, description, picture) => this.notifyDescription(event, description, picture),
      waiting: (eventIds) => this.keepUndescribed(eventIds),
      log: (level, message) => this.logger[level](message),
    });
    this.actions = new ActionPass({
      settings: () => ({ address: this.storage.values.actionService, key: this.storage.values.actionServiceKey }),
      kept: async () => ((await this.api.coreManager.assistantAccess()) as { keptFrom?: KeptFrom }).keptFrom,
      unseen: (model, limit, before) => this.semantic.unseen(model, limit, before),
      event: (id) => {
        const row = this.store.event(id);
        return row ? (JSON.parse(row.data) as RecordedEvent) : undefined;
      },
      trace: (id) => this.traceOf(id),
      sheet: (cameraId, piece) => this.pieceSheet(cameraId, piece),
      file: (event, model, pieces) =>
        this.semantic.addPieces(
          event,
          model,
          pieces.map(({ piece, vector }) => ({ ts: piece.fromMs, label: piece.label, vector })),
        ),
      progress: (model, without) => this.semantic.seenBy(model, without),
      log: (level, message) => this.logger[level](message),
    });
    const stale = this.store.closeStaleActive();
    if (stale.length) this.logger.log(`Закрыто событий, оставшихся активными после перезапуска: ${stale.length}`);
    this.undescribed = [...new Set([...stringList(this.store.meta(UNDESCRIBED_KEY)), ...stale])].slice(-QUEUE_LIMIT);
    this.keepUndescribed([]);
    this.episodes = new Episodes(this.store, { cameraName: (cameraId) => this.cameras.get(cameraId)?.device.name ?? cameraId, newId: () => randomUUID() });
    this.episodes.restore((eventId) => {
      const row = this.store.event(eventId);
      return row ? (JSON.parse(row.data) as RecordedEvent) : undefined;
    });
    this.playback = new PlaybackManager(
      this.store,
      (id) => [...this.cameras.values()].some((c) => [...c.recorders.values()].some((r) => r.liveSegmentId === id)),
      () => this.h264(),
    );
    this.ffmpegPath = process.env.CAMERAUI_FFMPEG_PATH ?? 'ffmpeg';
    // the host's bundled ffmpeg (fallback input and exports); never block startup on it
    this.ffmpegFound = this.findHostFfmpeg();
    this.openedMs = performance.now() - began;
    this.markReady();
  }

  private readDatabaseAhead(): void {
    this.ahead?.stop();
    const ahead = readAhead(join(this.dataDir, 'nvr.db'));
    this.ahead = ahead;
    void ahead?.done.then((read) => {
      if (this.ahead === ahead) this.ahead = undefined;
      if (read && !this.stopping) this.logger.log(`The database of the archive was read into memory: ${Math.round(read.bytes / 1e6)} MB in ${round2(read.ms / 1000)} s`);
    });
  }

  /** The damaged databases with rows still to copy; one that cannot even be opened is said to be lost. */
  private openSalvages(): Salvage[] {
    return uncopied(this.dataDir).flatMap((file) => {
      try {
        const salvage = new Salvage(file, this.store);
        // the numbers of the files below now are the damaged database's: its rows keep theirs, what refers to them stays right
        this.store.numberSegmentsAfter(Date.now());
        // who this recorder is, how far the retention came: read right after this
        salvage.settings();
        return [salvage];
      } catch (error) {
        this.logger.error(`The damaged database ${file} cannot be read: ${(error as Error).message}`);
        return [];
      }
    });
  }

  private firstOfDamaged(): void {
    for (const salvage of this.salvages) {
      try {
        salvage.first();
      } catch (error) {
        this.logger.warn(`The faces of the damaged database were not copied yet: ${(error as Error).message}`);
      }
    }
  }

  /**
   * Copies what can be read of a damaged database into the new one, beside the recording, and tells the admins. The look
   * for files without a row waits for it (sweepOrphans): until their rows are here, every recording of before is one.
   */
  private async salvageDamaged(): Promise<void> {
    if (!this.salvages.length || this.salvaging || this.stopping) return;
    this.salvaging = true;
    try {
      await this.tellDamage();
      while (this.salvages.length) {
        const report = await this.salvages[0].rest(() => this.stopping);
        if (!report) return;
        this.salvages.shift();
        const rows = Object.entries(report.copied).map(([table, count]) => `${table} ${count}`).join(', ');
        this.logger.warn(`The damaged database ${report.file} was copied: ${rows || 'nothing'}; ${report.holes} places could not be read. The file is kept`);
        // the vectors were read before those of the old database were there, or not at all yet
        this.semantic = new SemanticIndex(this.store.sql);
        this.people = new PersonIndex(this.store.sql);
        this.sameFace = new FaceMoments(this.store.sql);
        await this.tellDamage(report);
      }
      dropOld(this.dataDir);
    } catch (error) {
      if (!this.stopping) this.logger.error(`The damaged database was not copied to its end, tried again in 10 minutes: ${(error as Error).message}`);
    } finally {
      this.salvaging = false;
    }
  }

  private async tellDamage(report?: SalvageReport): Promise<void> {
    try {
      const { language } = (await this.api.coreManager.assistantAccess()) as { language?: string | null };
      const { title, body } = damageNotice(language ?? 'ru', report);
      this.pushSystemEvent({ type: 'storage', severity: 'error', message: `${title}. ${body}` });
      await this.api.notificationManager.publish({ title, body, severity: Severity.Error, tag: 'nvr:database', adminOnly: true });
    } catch (error) {
      this.logger.warn(`The notice of the damaged database was not sent: ${(error as Error).message}`);
    }
  }

  /**
   * A failed use of the database. A damaged one fails every write from now on, and with it the recording of every
   * camera: it is put aside and the process ends; the server starts the plugin again within seconds, in a new one.
   */
  private onStoreError(error: unknown): void {
    if (this.replacing || this.stopping || !this.damage.says(error)) return;
    this.replacing = true;
    const reason = (error as Error).message;
    this.logger.error(`The database of the archive is damaged (${reason}): the recorder starts again with a new one, what can be read is copied`);
    void (async () => {
      // the files being written are closed first; a disk that does not answer must not hold this
      await Promise.race([this.stop(), new Promise((resolve) => setTimeout(resolve, 10_000))]).catch(() => undefined);
      try {
        putAside(this.dataDir, reason);
      } catch (failed) {
        this.logger.error(`The damaged database could not be put aside: ${(failed as Error).message}`);
      }
      this.endProcess();
    })();
  }

  /** The end of the process, for the server to start the plugin again (specs replace it). */
  private endProcess = (): void => process.exit(1);

  /** Work of a timer on the database: a failure is told, not the end of the process, and a damaged database is replaced. */
  private guarded(what: string, work: () => void): void {
    try {
      work();
    } catch (error) {
      if (this.stopping) return;
      this.logger.warn(`${what}: ${(error as Error).message}`);
      this.onStoreError(error);
    }
  }

  /**
   * Asks the host for its ffmpeg until it answers. What needs it waits FFMPEG_WAIT.firstMs, then goes on with the one it
   * has; the answer is taken whenever it comes. The server answers while it starts itself: on the bench's cold boot it
   * took longer than the wait, the late answer was thrown away and the recordings ran on /usr/bin/ffmpeg until a restart.
   */
  private findHostFfmpeg(): Promise<void> {
    return new Promise<void>((resolve) => {
      const wait = setTimeout(() => {
        this.logger.warn(`The ffmpeg of VION did not answer in ${FFMPEG_WAIT.firstMs / 1000} s: ${this.ffmpegPath} is used until it does`);
        resolve();
      }, FFMPEG_WAIT.firstMs);
      wait.unref?.();
      const ask = (attempt: number) => {
        if (this.stopping) return;
        this.api.coreManager.getFFmpegPath().then(
          (path) => {
            clearTimeout(wait);
            if (path && path !== this.ffmpegPath) this.useFfmpeg(path);
            resolve();
          },
          (error: Error) => {
            const retryMs = FFMPEG_WAIT.retryMs[Math.min(attempt, FFMPEG_WAIT.retryMs.length - 1)];
            this.logger.warn(`The ffmpeg of VION was not given (${error.message}): asked again in ${retryMs / 1000} s`);
            setTimeout(() => ask(attempt + 1), retryMs).unref?.();
          },
        );
      };
      ask(0);
    });
  }

  private useFfmpeg(path: string): void {
    const before = this.ffmpegPath;
    this.ffmpegPath = path;
    for (const c of this.cameras.values()) for (const r of c.recorders.values()) r.update({ ffmpegPath: path });
    if (this.h264Encoder && this.h264EncoderFor !== undefined && this.h264EncoderFor !== path) {
      // found by an encode with the other ffmpeg: this one may encode otherwise (a hardware encoder). One still waiting
      // for the answer is tried with this one anyway
      this.h264Encoder = undefined;
      this.h264EncoderFor = undefined;
      this.logger.log(`ffmpeg of VION came late (${path}, was ${before}): the H.264 encoder is looked for again`);
    }
  }

  private async start(): Promise<void> {
    this.dailyRecaps().start();
    // each goes through the archive: on a disk that is still reading the database they would stop the recorder
    const onceRead = (work: () => void) => () => {
      if (!this.ahead) work();
    };
    this.watchTimer = setInterval(
      onceRead(() => void this.checkWatchedObjects()),
      60_000,
    );
    this.watchTimer.unref?.();
    void this.refreshEntitlements();
    this.entitlementsTimer = setInterval(() => void this.refreshEntitlements(), ENTITLEMENTS_INTERVAL_MS);
    this.retentionTimer = setInterval(() => void this.enforceRetention(), RETENTION_INTERVAL_MS);
    this.episodeTimer = setInterval(() => this.guarded('The episodes were not closed', () => this.episodes.sweep(Date.now())), EPISODE_SWEEP_MS);
    this.staleTimer = setInterval(
      onceRead(() => this.guarded('Lost events were not closed', () => this.closeStaleEvents(Date.now()))),
      STALE_SWEEP_MS,
    );
    this.leftOverTimer = setTimeout(() => void Promise.resolve(this.ahead?.done).then(() => this.describeLeftOver()), LEFT_OVER_AFTER_MS);
    this.leftOverTimer.unref?.();
    this.clipAutoTimer = setInterval(
      onceRead(() => void this.indexPending()),
      CLIP_AUTO_INTERVAL_MS,
    );
    this.actionTimer = setInterval(
      onceRead(() => void this.actions.run()),
      CLIP_AUTO_INTERVAL_MS,
    );
    this.orphanTimer = setInterval(() => void this.sweepOrphans(), ORPHAN_SWEEP_MS);
    if (this.salvages.length) this.salvageTimer = setInterval(() => void this.salvageDamaged(), SALVAGE_RETRY_MS);
    if (this.salvages.length || this.store.largeArchive()) {
      // The free-space guard and quota apply immediately, even while the cameras are connecting.
      void this.enforceRetention(true);
      this.startupTimer = setTimeout(() => void this.startMaintenance(), STARTUP_GRACE_MS);
      this.startupTimer.unref?.();
    } else {
      void this.startMaintenance(false);
    }
    // the engines for the choice of the search in pictures, before anyone searched; a failure is read again by a search
    this.pluginProxyEntries('ClipDetection').catch((error: Error) => this.logger.debug(`The engines with CLIP were not listed yet: ${error.message}`));
    // the time is said at every start: 2 min 41 s passed on the bench between «Plugin ready» and «Plugin started» with
    // nothing in the log to say where (2026-11-14)
    this.logger.log(`VION NVR ready (ffmpeg: ${this.ffmpegPath}; its database opened in ${round2(this.openedMs / 1000)} s)`);
  }

  private async startMaintenance(stagger = true): Promise<void> {
    if (this.ahead) await this.ahead.done;
    if (this.stopping) return;
    if (stagger) await this.retaining;
    if (this.salvages.length) await this.salvageDamaged();
    if (this.stopping) return;
    const cleanup = this.enforceRetention();
    if (stagger) await cleanup;
    if (this.stopping) return;
    void this.dropNoAnswerTypes();
    void this.endSegmentsAtLastFrame();
    this.faces
      .settle(() => this.stopping)
      .catch((error: Error) => {
        if (!this.stopping) this.logger.warn(`The unknown faces were not put together, the next start tries again: ${error.message}`);
      });
    const sweep = this.sweepOrphans();
    if (stagger) await sweep;
    // Both searches call warm() themselves if requested earlier and share the same promise.
    if (this.stopping) return;
    const searches = [
      ['people search', this.people],
      ['search by description', this.semantic],
    ] as const;
    for (const [name, index] of searches) {
      index.warm().catch((error: Error) => {
        if (!this.stopping) this.logger.warn(`The vectors of the ${name} were not read, the next search tries again: ${error.message}`);
      });
    }
  }

  /** Once: «нет» out of the types of the events recorded before, a batch at a time between the other work. */
  private async dropNoAnswerTypes(): Promise<void> {
    if (this.store.meta(NO_ANSWER_TYPES_KEY) === 'done') return;
    let after: number | undefined = 0;
    let changed = 0;
    try {
      while (after !== undefined && !this.stopping) {
        const step = this.store.dropNoAnswerTypes(after);
        changed += step.changed;
        after = step.next;
        await new Promise((resolve) => setImmediate(resolve));
      }
      if (this.stopping) return;
      this.store.setMeta(NO_ANSWER_TYPES_KEY, 'done');
      if (changed) this.logger.log(`A question of a module answered only «нет» is out of the types of ${changed} older events`);
    } catch (error) {
      this.logger.warn(`The types of older events were not cleared of questions answered «нет», the next start goes on: ${(error as Error).message}`);
    }
  }

  /**
   * Once: the files that NVR before 0.22.10 closed by the clock end at their last frame. Streams that stopped with
   * their connection open left rows of 42 and 155 minutes over files of a few seconds (bench, a Xiaomi, 2026-10-14
   * and 15): the timeline showed them recorded, and a picture asked there was one of those seconds. One of them had a
   * few frames at its end, after a hole of 2.5 hours with no keyframe: such a file ends before the hole. Only a file
   * that ends more than a minute past its last keyframe is read, from that keyframe on.
   */
  private async endSegmentsAtLastFrame(): Promise<void> {
    if (this.store.meta(SEGMENT_ENDS_KEY) === 'done') return;
    let after: number | undefined = 0;
    let ended = 0;
    let unreadable = 0;
    let problem: string | undefined;
    try {
      while (after !== undefined && !this.stopping) {
        const step = this.store.endingLate(after, LATE_END_US);
        for (const row of step.rows) {
          if (this.stopping) return;
          if (this.isLiveSegment(row.id)) continue;
          // a file that cannot be read (a bad sector) is left as it is: it stopped the pass at every start
          const last = await lastFrameUs(this.store.located(row), FRAME_GAP_US).catch((error: Error) => {
            unreadable++;
            problem ??= error.message;
            return undefined;
          });
          if (this.stopping) return;
          if (last === undefined || last >= row.end_us) continue;
          if (this.store.endSegmentAt(row.id, last, row.end_us)) ended++;
        }
        after = step.next;
        await new Promise((resolve) => setImmediate(resolve));
      }
      if (this.stopping) return;
      this.store.setMeta(SEGMENT_ENDS_KEY, 'done');
      if (ended) this.logger.log(`${ended} recorded files closed by the clock end at their last frame now`);
      if (unreadable) this.logger.warn(`${unreadable} recorded file(s) could not be read for their last frame and keep their end: ${problem}`);
    } catch (error) {
      this.logger.warn(`The ends of older recorded files were not checked, the next start goes on: ${(error as Error).message}`);
    }
  }

  private async stop(): Promise<void> {
    this.stopping = true;
    this.ahead?.stop();
    this.dailyReports?.stop();
    clearInterval(this.watchTimer);
    this.describer?.stop();
    clearInterval(this.retentionTimer);
    clearInterval(this.entitlementsTimer);
    clearInterval(this.episodeTimer);
    clearInterval(this.staleTimer);
    clearTimeout(this.leftOverTimer);
    clearInterval(this.clipAutoTimer);
    clearInterval(this.actionTimer);
    this.actions?.stop();
    clearInterval(this.orphanTimer);
    clearInterval(this.salvageTimer);
    clearTimeout(this.startupTimer);
    this.clipAutoTimer = undefined;
    clearTimeout(this.clipAutoSoon);
    for (const m of this.manual.values()) clearTimeout(m.timer);
    for (const timer of this.externalTimers) clearTimeout(timer);
    this.externalTimers.clear();
    this.playback?.stopAll();
    // Let an unlink already in flight finish its matching database update before closing SQLite.
    await this.retaining;
    await this.cleanup;
    await Promise.all([...this.cameras.keys()].map((id) => this.releaseCamera(id)));
    for (const salvage of this.salvages) salvage.close();
    this.store?.close();
  }

  public async configureCameras(cameras: CameraDevice[]): Promise<void> {
    for (const camera of cameras) await this.onCameraAdded(camera);
  }

  public onCameraAdded(camera: CameraDevice): Promise<void> {
    return this.forCamera(camera.id, async () => {
      await this.ready;
      await this.releaseCamera(camera.id);
      const managed: ManagedCamera = { device: camera, recorders: new Map(), subscriptions: [] };
      this.cameras.set(camera.id, managed);
      managed.subscriptions.push(camera.onPropertyChange(['recordingSettings', 'sources', 'disabled'] as never).subscribe(() => this.syncAll()));
      this.syncRecorders(managed);
    });
  }

  public onCameraReleased(cameraId: string): Promise<void> {
    return this.forCamera(cameraId, async () => {
      await this.releaseCamera(cameraId);
      this.syncAll();
    });
  }

  /**
   * The adds and releases of one camera, one after the other. Two adds of a camera in a row both released what was
   * there before either had set its own (each awaits on the way), and the second one replaced the first: the
   * recorders of the first went on recording beside it, with nothing left to stop them.
   */
  private forCamera(cameraId: string, job: () => Promise<void>): Promise<void> {
    const previous = this.cameraChains.get(cameraId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(job);
    this.cameraChains.set(cameraId, next);
    const cleanup = () => {
      if (this.cameraChains.get(cameraId) === next) this.cameraChains.delete(cameraId);
    };
    next.then(cleanup, cleanup);
    return next;
  }

  private async releaseCamera(cameraId: string): Promise<void> {
    const managed = this.cameras.get(cameraId);
    if (!managed) return;
    this.cameras.delete(cameraId);
    this.endManual(cameraId);
    for (const s of managed.subscriptions) s.dispose();
    await Promise.all([...managed.recorders.values()].map((r) => r.stop()));
  }

  private syncRecorders(managed: ManagedCamera): void {
    const { device } = managed;
    this.rememberDays(device);
    const rs = device.recordingSettings;
    // audio is recorded for a camera when it is on globally, or turned on just for this camera — by its
    // recordingSettings.audio flag, or by naming the camera (id or name) in the "recordAudioCameras" setting
    const audioCamerasRaw = this.storage.values.recordAudioCameras;
    const audioList = (typeof audioCamerasRaw === 'string' ? audioCamerasRaw : '')
      .split(/[,\n;]/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const audioOn =
      this.storage.values.recordAudio === true ||
      (rs as { audio?: boolean } | undefined)?.audio === true ||
      audioList.includes(String(device.id).toLowerCase()) ||
      audioList.includes(String(device.name ?? '').toLowerCase());
    const disabled = (device as unknown as { disabled?: boolean }).disabled === true;
    const wanted = new Map<Role, { rtspUrl: string; tsUrl?: string; audioUrl?: string }>();
    const licensed = !isRecordingWanted(device) || this.licensedCameraIds().has(device.id);
    if (!licensed && !managed.overLimit) {
      this.pushSystemEvent({
        type: 'license',
        severity: 'warning',
        cameraId: device.id,
        message: `Запись «${device.name}» не ведётся: лимит тарифа (${this.planSummary()})`,
      });
    }
    managed.overLimit = !licensed;
    const mode = effectiveMode(rs?.mode);
    if (licensed && rs?.enabled && !disabled && mode) {
      const roles: Role[] = rs.sources?.length ? rs.sources : ['high'];
      const sourceOf = (role: Role) => this.sourceOf(device, role);
      const recorded = new Set(roles.map((role) => sourceOf(role)?._id));
      for (const role of roles) {
        const source = sourceOf(role);
        // a copy the server makes of another recorded stream (an H.265 camera made H.264 for browsers, told as copyOf
        // by the server) is not kept: it holds nothing the original does not, at 3.6 times its size (bench, 2026-10-17).
        // A client without H.265 gets the original made H.264 as it reads it (readRole, media/transcode.ts).
        const copyOf = (source as { copyOf?: string } | undefined)?.copyOf;
        if (copyOf && recorded.has(copyOf)) continue;
        if (source)
          wanted.set(role, {
            rtspUrl: source.generateRTSPUrl({ video: true, audio: audioOn, timeout: 15 }),
            tsUrl: go2rtcTsUrl(source.urls?.snapshot?.jpeg),
            audioUrl: audioOn ? source.generateRTSPUrl({ video: false, audio: true, timeout: 15 }) : undefined,
          });
      }
    }

    for (const [role, rec] of managed.recorders) {
      if (!wanted.has(role)) {
        void rec.stop();
        managed.recorders.delete(role);
      }
    }
    const s = this.setting;
    for (const [role, { rtspUrl, tsUrl, audioUrl }] of wanted) {
      const common = {
        mode: mode!,
        preBufferSec: Math.min(60, Math.max(0, Number(rs.preBuffer) || 0)),
        postBufferSec: s.postBufferSeconds,
        segmentSec: s.segmentSeconds,
        audio: audioOn,
      };
      const existing = managed.recorders.get(role);
      if (existing) {
        existing.update({ rtspUrl, tsUrl, audioUrl, ...common });
        continue;
      }
      const rec = new Recorder({
        cameraId: device.id,
        role,
        rtspUrl,
        tsUrl,
        audioUrl,
        ffmpegPath: this.ffmpegPath,
        dir: join(this.recordingsDir, device.id),
        store: this.store,
        ...common,
        log: (level, message) => {
          this.logger[level](message);
          if (level === 'warn' || level === 'error')
            this.pushSystemEvent({ type: 'stream', severity: level === 'error' ? 'error' : 'warning', cameraId: device.id, message });
        },
        // the camera records while any of its streams does: the low stream dropping must not report «stopped»
        onStateChange: () =>
          this.emitRecordingState(
            device.id,
            [...(this.cameras.get(device.id)?.recorders.values() ?? [])].some((r) => r.isRecording),
          ),
        onSegment: () => undefined,
        onStoreError: (error) => this.onStoreError(error),
      });
      const manual = this.manual.get(device.id);
      if (manual) rec.setManual(manual.untilMs * 1000);
      managed.recorders.set(role, rec);
      if (!this.paused) rec.start();
    }
    // recording switched off or to «Постоянно»: a manual recording has nothing left to do
    if (this.manual.has(device.id) && (!managed.recorders.size || mode === 'continuous')) this.endManual(device.id);
  }

  // ------------------------------------------------------------- detections

  /**
   * Called by the server's frame worker for every detection event update. The server does not wait
   * for the previous call, so updates of one event are chained: an "end" arriving while an earlier
   * update still writes its pictures must not be overwritten by that update's stale merge.
   */
  /**
   * The crossings of a camera's lines, each once, from the server's frame worker (camera/decoder/crossings.ts): kept
   * as they come for line_counts and the counts of the modules. A row that is not a crossing is left out, not stored.
   */
  public async ingestCrossings(cameraId: string, crossings: unknown[]): Promise<void> {
    await this.ready;
    if (typeof cameraId !== 'string' || !cameraId || !Array.isArray(crossings)) return;
    const rows: StoredCrossing[] = [];
    for (const raw of crossings.slice(0, 500)) {
      if (!raw || typeof raw !== 'object') continue;
      const c = raw as Partial<Record<keyof StoredCrossing, unknown>>;
      if (typeof c.line !== 'string' || !c.line || typeof c.label !== 'string' || typeof c.at !== 'number' || !Number.isFinite(c.at)) continue;
      if (c.direction !== 'a-to-b' && c.direction !== 'b-to-a') continue;
      rows.push({
        cameraId,
        line: c.line.slice(0, 100),
        direction: c.direction,
        ...(c.way === 'in' || c.way === 'out' ? { way: c.way } : {}),
        label: c.label.slice(0, 64),
        trackId: typeof c.trackId === 'number' ? c.trackId : 0,
        at: c.at,
      });
    }
    if (rows.length) this.store.addCrossings(rows);
  }

  /**
   * How many crossed each line of the cameras from `startMs` to `endMs`, by camera, line, label and way in or out: the
   * counts the server shows with its line modules («Пересечение линий», «Подсчёт людей», «Подсчёт транспорта»).
   */
  public async lineTotals(startMs: number, endMs: number): Promise<{ cameraId: string; line: string; label: string; way?: 'in' | 'out'; count: number }[]> {
    await this.ready;
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return [];
    return this.store.crossingTotals({ startMs, endMs });
  }

  public ingestDetectionEvent(cameraId: string, type: DetectionEventType, event: RecordedEvent, attachments?: EventAttachments): Promise<void> {
    if (type === 'update' && attachments?.recordingOnly === true) {
      return this.ready.then(() => {
        const now = Date.now();
        if (event.state !== 'active' || event.cameraId !== cameraId || !Number.isFinite(event.lastUpdate) || event.lastUpdate <= now - 30_000) return;
        const row = this.store.event(event.id);
        if (row && (row.camera_id !== cameraId || (row.end_ms !== null && row.end_ms >= event.lastUpdate))) return;
        this.keepRecording(cameraId, Math.min(event.lastUpdate, now) + 30_000, { id: event.id, ended: false });
      });
    }
    // Arm the pre-buffer as soon as the recorder is ready. A slow picture write, even on a previous
    // update of this event, must not push the first frames out of the ring.
    const arm = this.ready.then(() => {
      if (type === 'end') this.keepRecording(cameraId, Date.now(), { id: event.id, ended: true });
      else this.keepRecording(cameraId, Date.now() + 30_000, undefined, type === 'start' ? event.startTime : undefined);
    });
    const previous = this.eventChains.get(event.id) ?? Promise.resolve();
    const next = Promise.all([arm, previous.catch(() => undefined)])
      .then(() => this.ingestNow(cameraId, type, event, attachments))
      .catch((error: unknown) => {
        this.onStoreError(error);
        throw error;
      });
    this.eventChains.set(event.id, next);
    const cleanup = () => {
      if (this.eventChains.get(event.id) === next) this.eventChains.delete(event.id);
    };
    next.then(cleanup, cleanup);
    return next;
  }

  private async ingestNow(cameraId: string, type: DetectionEventType, event: RecordedEvent, attachments?: EventAttachments): Promise<void> {
    const existingRow = this.store.event(event.id);
    const merged = existingRow ? mergeEvent(JSON.parse(existingRow.data) as RecordedEvent, event) : { ...event, cameraId };
    if (attachments) await this.saveAttachments(cameraId, merged, attachments);
    this.indexEvent(merged, attachments);
    this.store.upsertEvent(withoutVectors(merged));
    if (Array.isArray(attachments?.trace) && attachments.trace.length) this.saveTrace(cameraId, merged.id, attachments.trace);

    const data = this.decorate(withoutVectors(merged), existingRow?.favorite === 1, true);
    for (const cb of this.detectionListeners) this.safeCall(this.detectionListeners, cb, { type, data });
    this.offerToEpisodes(data);
    if (type === 'end') this.describer.offer(withoutVectors(merged));
  }

  /**
   * An event another extension reports in its own words: VOICE tells «Сыночка за компьютером во время сна» with the
   * reminders the child let pass. It is kept and recorded like a detection event (a camera that records by events
   * records from now for `recordSeconds` and the post-buffer) and closes by itself; its title and description are the
   * event's description, so the AI describer leaves it alone and the search finds it by its words.
   */
  public async addExternalEvent(cameraId: string, input: ExternalEventInput): Promise<ExternalEventResult> {
    const checked = checkExternalEvent(cameraId, input);
    await this.ready;
    // a folder of pictures and a timeline entry for a camera nobody records would be junk
    if (!this.cameras.has(cameraId)) throw new Error(`cameraId: ${cameraId} is not a camera of this recorder`);
    const now = Date.now();
    const id = `${checked.source}-${randomUUID()}`;
    const event: RecordedEvent = {
      id,
      cameraId,
      state: 'active',
      startTime: checked.startTime,
      lastUpdate: now,
      types: [checked.source],
      triggers: [],
      segments: [],
      ai: { title: checked.title, description: checked.description, tags: checked.tags, model: checked.source, at: now },
    };
    await this.ingestDetectionEvent(cameraId, 'start', event, checked.snapshot ? { scene: checked.snapshot } : undefined);
    const endTime = now + checked.recordSeconds * 1000;
    // the start keeps a camera that records by events going half a minute; the event asks for all its time
    this.keepRecording(cameraId, endTime);
    const timer = setTimeout(() => {
      this.externalTimers.delete(timer);
      const closed = Date.now();
      this.ingestDetectionEvent(cameraId, 'end', { ...event, state: 'ended', endTime: closed, lastUpdate: closed }).catch((error: Error) =>
        this.logger.warn(`External event ${id}: ${error.message}`),
      );
    }, checked.recordSeconds * 1000);
    timer.unref?.();
    this.externalTimers.add(timer);
    return { eventId: id, startTime: checked.startTime, endTime };
  }

  /** A camera that records by events records until then and the post-buffer; «По запросу» only when started by hand. */
  private keepRecording(cameraId: string, untilMs: number, renewal?: { id: string; ended: boolean }, startedMs?: number): void {
    const managed = this.cameras.get(cameraId);
    if (!managed || managed.device.recordingSettings?.mode === 'adhoc') return;
    const untilUs = (untilMs + this.setting.postBufferSeconds * 1000) * 1000;
    for (const rec of managed.recorders.values()) rec.trigger(untilUs, renewal, startedMs);
  }

  /** Episodes are a view over the events: a failure there must never lose or delay an event. */
  private offerToEpisodes(event: RecordedEvent): void {
    try {
      const episode = this.episodes.offer(event);
      if (episode) for (const cb of this.detectionListeners) this.safeCall(this.detectionListeners, cb, { type: 'episode', data: event, episode });
    } catch (error) {
      this.logger.warn(`Episodes: ${(error as Error).message}`);
    }
  }

  private async saveAttachments(cameraId: string, event: RecordedEvent, att: EventAttachments): Promise<void> {
    const dir = this.thumbDir(cameraId, event.id);
    await mkdir(dir, { recursive: true });
    const seg = event.segmentIndex ?? Math.max(0, event.segments.length - 1);
    const writes: Promise<void>[] = [];
    if (att.scene) writes.push(writeFile(join(dir, 'event.jpg'), att.scene));
    if (att.strip) writes.push(writeFile(join(dir, `strip-${seg}.jpg`), att.strip));
    if (att.card) writes.push(writeFile(join(dir, `card-${seg}.jpg`), att.card));
    const attrs = (event.segments[seg]?.attributes ?? []) as FaceAttribute[];
    const crops: [string, unknown][] = Array.isArray(att.attributes)
      ? att.attributes.map((data, i) => [attributeKey(seg, i, attrs[i]), data])
      : Object.entries(att.attributes ?? {});
    for (const [key, data] of crops) {
      if (data instanceof Uint8Array && data.length) writes.push(writeFile(join(dir, `attr-${encodeURIComponent(key)}.jpg`), data));
    }
    await Promise.all(writes);
  }

  /** Trace ticks go to the index; the camera's zones and thresholds are kept once, at the first ticks. */
  private saveTrace(cameraId: string, eventId: string, ticks: TraceTick[]): void {
    try {
      const first = this.store.traceCount(eventId) === 0;
      this.store.addTrace(
        eventId,
        ticks.filter((t) => Number.isFinite(Number(t?.tMs))),
      );
      const device = this.cameras.get(cameraId)?.device;
      if (first && device) {
        const dir = this.thumbDir(cameraId, eventId);
        mkdirSync(dir, { recursive: true });
        const config = { zones: device.zones, objectConfidences: device.detectionSettings?.object?.confidences };
        void writeFile(join(dir, 'trace-config.json'), JSON.stringify(config)).catch(() => undefined);
      }
    } catch (error) {
      this.logger.warn(`Trace: ${(error as Error).message}`);
    }
  }

  private thumbDir(cameraId: string, eventId: string): string {
    return join(this.dataDir, 'thumbs', cameraId.replace(/[^\w-]/g, '_'), eventId.replace(/[^\w-]/g, '_'));
  }

  // ------------------------------------------------------------------ events

  public async getEvents(opts: GetEventsOptions = {}): Promise<{ events: RecordedEvent[]; hasMore: boolean }> {
    await this.ready;
    return this.queryEvents(undefined, opts, pageLimit(opts.limit), PAGE_SCAN_ROWS);
  }

  public async getCameraEvents(cameraIds: string[], opts: GetEventsOptions = {}): Promise<{ events: RecordedEvent[]; hasMore: boolean }> {
    await this.ready;
    return this.queryEvents(cameraIds, opts, pageLimit(opts.limit), PAGE_SCAN_ROWS);
  }

  /**
   * One event by its id, as `getEvents` lists it when asked for the recording info; `undefined` when there is none
   * (never recorded, deleted, past the retention). A report of the assistant names an event by its id alone.
   */
  public async getEvent(eventId: string): Promise<RecordedEvent | undefined> {
    await this.ready;
    const row = typeof eventId === 'string' ? this.store.event(eventId) : undefined;
    return row ? this.decorate(JSON.parse(row.data) as RecordedEvent, row.favorite === 1, true) : undefined;
  }

  /**
   * Newest first, with the filters applied per event (triggers, types, attributes with their «И/ИЛИ»,
   * confidence, search, hidden types; see filter.ts). A selective filter may need many rows for one
   * page, so rows are read in large batches. Once the page has results, the scan stops after
   * `scanRows` rows and reports `hasMore`: the next page continues before its last event. An empty
   * page never reports `hasMore` (the client would ask for the same page again). The client continues
   * with `before` = the start of the last event it got, so a page never ends between events that started
   * in the same millisecond: it takes them all, even past `limit`.
   */
  private async queryEvents(
    cameraIds: string[] | undefined,
    opts: GetEventsOptions,
    limit: number,
    scanRows: number,
    rests = false,
  ): Promise<{ events: RecordedEvent[]; hasMore: boolean }> {
    // most pages have no filter and need one event more than they show
    let batch = Math.min(limit + 1, SCAN_BATCH);
    const out: RecordedEvent[] = [];
    let before = opts.before;
    let scanned = 0;
    let lastMs: number | undefined;
    for (;;) {
      const startedAt = Date.now();
      const rows = this.store.events({
        cameraIds,
        startMs: opts.startMs,
        endMs: opts.endMs,
        startedSinceMs: opts.startedSinceMs,
        before,
        favoritesOnly: opts.favoritesOnly,
        state: opts.state,
        limit: batch,
      });
      for (const row of rows) {
        const raw = JSON.parse(row.data) as RecordedEvent;
        if (!matchesEvent(raw, opts)) continue;
        // the recording lookup costs a query: only for events the other filters let through
        const ev = this.filteredEvent(raw, row.favorite === 1, opts);
        if (!ev) continue;
        if (out.length >= limit && row.start_ms !== lastMs) return { events: out, hasMore: true };
        out.push(ev);
        lastMs = row.start_ms;
      }
      scanned += rows.length;
      if (rows.length < batch) return { events: out, hasMore: false };
      if (out.length > 0 && scanned >= scanRows) return { events: out, hasMore: true };
      before = rows.at(-1)!.start_ms;
      batch = SCAN_BATCH;
      await this.nextScanBatch(rests ? Date.now() - startedAt : 0);
    }
  }

  /** `restMs`: nobody waits for the scan. A picture takes several turns of the loop, each held up by another read. */
  private async nextScanBatch(restMs = 0): Promise<void> {
    // A miss must scan to the end. Let recorders and pending RPC calls run between batches.
    if (restMs < 5) await new Promise<void>((resolve) => setImmediate(resolve));
    else await new Promise<void>((resolve) => setTimeout(resolve, Math.min(restMs, SCAN_REST_MS)));
    if (this.stopping) throw new Error('NVR is stopping');
  }

  /**
   * Every event of a range that the filters of queryEvents let through, handed to `visit` one at a time and not kept:
   * statistics over months read each event once instead of holding tens of thousands of them. Stops after `maxRows`.
   * Gives way to the rest of the plugin between pages: months of events take seconds to read, and the recorders take
   * their streams in this same process.
   */
  private async scanEvents(
    cameraIds: string[] | undefined,
    opts: GetEventsOptions,
    visit: (ev: RecordedEvent) => void,
    maxRows: number,
  ): Promise<{ scanned: number; capped: boolean; oldestMs?: number }> {
    const batch = 2000;
    let before = opts.before;
    let scanned = 0;
    let oldestMs: number | undefined;
    for (;;) {
      const rows = this.store.events({
        cameraIds,
        startMs: opts.startMs,
        endMs: opts.endMs,
        startedSinceMs: opts.startedSinceMs,
        before,
        favoritesOnly: opts.favoritesOnly,
        state: opts.state,
        limit: batch,
      });
      for (const row of rows) {
        const ev = JSON.parse(row.data) as RecordedEvent;
        if (matchesEvent(ev, opts)) visit(ev);
      }
      scanned += rows.length;
      if (rows.length) oldestMs = rows.at(-1)!.start_ms;
      if (rows.length < batch) return { scanned, capped: false, oldestMs };
      if (scanned >= maxRows) return { scanned, capped: true, oldestMs };
      before = rows.at(-1)!.start_ms;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  /** The crossings of a range, newest first, a page at a time; stops after `maxRows` (counts are small rows). */
  private async scanCrossings(
    cameraIds: string[] | undefined,
    startMs: number,
    endMs: number,
    maxRows: number,
    visit: (crossing: StoredCrossing) => void,
  ): Promise<{ scanned: number; capped: boolean; oldestMs?: number }> {
    const batch = 5000;
    let before: number | undefined;
    let scanned = 0;
    let oldestMs: number | undefined;
    for (;;) {
      const rows = this.store.crossingsPage({ cameraIds, startMs, endMs, before, limit: batch });
      for (const row of rows) visit(row);
      scanned += rows.length;
      if (rows.length) oldestMs = rows.at(-1)!.at;
      if (rows.length < batch) return { scanned, capped: false, oldestMs };
      if (scanned >= maxRows) return { scanned, capped: true, oldestMs };
      // 300 000 rows read at once held the recorder 1.5 s (measured in review): the recording and the other calls go
      // on after each full page, as in scanEvents
      await new Promise<void>((resolve) => setImmediate(resolve));
      // the next page from the moment of the last row: rows of that same millisecond would be lost with a strict `<`
      // past a full page, so that moment is read again and its rows already taken are skipped
      const lastAt = rows.at(-1)!.at;
      const sameMs = rows.filter((row) => row.at === lastAt).length;
      const again = this.store.crossingsPage({ cameraIds, startMs: lastAt, endMs: lastAt, limit: sameMs + batch });
      for (const row of again.slice(sameMs)) visit(row);
      scanned += Math.max(0, again.length - sameMs);
      before = lastAt;
    }
  }

  public async getEventStats(
    cameraIds: string[],
    opts: GetEventsOptions = {},
  ): Promise<{ total: number; segments: number; episodes: number; byType: Record<string, number>; capped: boolean }> {
    await this.ready;
    const scope = cameraIds?.length ? cameraIds : undefined;
    let counts = await this.eventCounts(scope, opts);
    if (!counts) {
      const { events, hasMore } = await this.queryEvents(scope, { ...opts, before: undefined }, STATS_CAP, STATS_SCAN_ROWS, true);
      counts = { total: events.length, segments: 0, byType: {}, capped: hasMore };
      for (const ev of events) {
        for (const t of ev.types ?? []) counts.byType[t] = (counts.byType[t] ?? 0) + 1;
        counts.segments += Math.max(1, ev.segments?.length ?? 0);
      }
    }
    // the episodes of the same cameras and time range, as the page lists them: an episode belongs to the range while
    // it ends in it, the event filters (types, search…) do not apply to episodes
    const episodes = this.store.episodeCount({
      fromMs: Math.max(Number(opts.startMs) || 0, Number(opts.startedSinceMs) || 0),
      toMs: Number(opts.endMs) || Number.MAX_SAFE_INTEGER,
      favoritesOnly: opts.favoritesOnly,
      cameraIds: cameraIds?.length ? cameraIds : undefined,
    });
    return { total: counts.total, segments: counts.segments, episodes, byType: counts.byType, capped: counts.capped };
  }

  /**
   * The counts of `getEventStats` without parsing an event: the walk of `queryEvents` (the same pages, the same two
   * limits, the same ties) over the two values the database reads from each event. Possible while the filter asks
   * nothing that needs the event itself: no detections or confidence, no search, no chosen types, triggers or
   * attributes, no hidden types; otherwise there is no answer here and the events are parsed as before.
   */
  private async eventCounts(
    cameraIds: string[] | undefined,
    opts: GetEventsOptions,
  ): Promise<{ total: number; segments: number; byType: Record<string, number>; capped: boolean } | undefined> {
    const inEvent = [opts.hasDetections, opts.minConfidence, opts.search].some(Boolean);
    const chosen = [opts.triggers, opts.triggerLabels, opts.types, opts.attributes, opts.levels, ...Object.values(opts.hiddenTypes ?? {})].some((list) => list?.length);
    if (inEvent || chosen) return undefined;
    const counts = { total: 0, segments: 0, byType: {} as Record<string, number>, capped: false };
    let before: number | undefined;
    let scanned = 0;
    let lastMs: number | undefined;
    for (;;) {
      const startedAt = Date.now();
      const rows = this.store.eventDigests({
        cameraIds,
        startMs: opts.startMs,
        endMs: opts.endMs,
        startedSinceMs: opts.startedSinceMs,
        before,
        favoritesOnly: opts.favoritesOnly,
        state: opts.state,
        limit: SCAN_BATCH,
      });
      for (const row of rows) {
        if (opts.hasRecording && !this.hasRecording(row.camera_id, row.start_ms, row.end_ms)) continue;
        if (counts.total >= STATS_CAP && row.start_ms !== lastMs) return { ...counts, capped: true };
        counts.total++;
        lastMs = row.start_ms;
        for (const t of row.types?.startsWith('[') ? (JSON.parse(row.types) as string[]) : []) counts.byType[t] = (counts.byType[t] ?? 0) + 1;
        counts.segments += Math.max(1, row.segments ?? 0);
      }
      scanned += rows.length;
      if (rows.length < SCAN_BATCH) return counts;
      if (counts.total > 0 && scanned >= STATS_SCAN_ROWS) return { ...counts, capped: true };
      before = rows.at(-1)!.start_ms;
      await this.nextScanBatch(Date.now() - startedAt);
    }
  }

  /**
   * The pictures of an event. `cover`: its segments, the most telling first; then only the picture of the first of them
   * that has one comes (else the scene), marked `partial`. A page of the archive needs one picture per event, and
   * read whole the events of one page were 4 MB.
   */
  public async getEventThumbnails(cameraId: string, _startMs: number, eventId: string, options?: { cover?: number[] }): Promise<EventThumbnails> {
    const dir = this.thumbDir(cameraId, eventId);
    const all = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!all) return {};
    // pictures only (the folder also keeps the trace's camera config)
    const files = all.filter((file) => file.endsWith('.jpg'));
    const cover = Array.isArray(options?.cover) ? await firstPicture(dir, new Set(files), options.cover) : undefined;
    if (cover) return cover;
    const result: { event?: Uint8Array; strips: Record<string, Uint8Array>; cards: Record<string, Uint8Array>; attributes: Record<string, Uint8Array> } = {
      strips: {},
      cards: {},
      attributes: {},
    };
    for (const [file, data] of await readPictures(files.map((name) => [name, join(dir, name)]))) {
      const name = file.replace(/\.jpg$/, '');
      if (name === 'event') result.event = data;
      else if (name.startsWith('strip-')) result.strips[name.slice(6)] = data;
      else if (name.startsWith('card-')) result.cards[name.slice(5)] = data;
      else if (name.startsWith('attr-')) result.attributes[safeDecode(name.slice(5))] = data;
    }
    return result;
  }

  public async deleteEvents(eventIds: string[]): Promise<void> {
    await this.ready;
    if (this.stopping) throw new Error('NVR is stopping');
    const rows = [...new Set(eventIds)].map((id) => this.store.event(id)).filter((row): row is EventRow => !!row);
    await this.removeEvents(rows);
  }

  public async setEventFavorite(eventId: string, favorite: boolean): Promise<void> {
    await this.ready;
    this.store.setFavorite(eventId, favorite);
    if (this.store.event(eventId)?.favorite !== (favorite ? 1 : 0)) throw new Error('Event favorite was not saved');
  }

  public async onDetectionEvent(callback: (message: DetectionEventMessage) => void): Promise<Unsubscribe> {
    return this.subscribe(this.detectionListeners, callback);
  }

  public async onEventsDeleted(callback: (ids: string[]) => void): Promise<Unsubscribe> {
    return this.subscribe(this.deletedListeners, callback);
  }

  public async getDetectionHeatmap(
    cameraId: string,
    startMs: number,
    endMs: number,
  ): Promise<{ points: { x: number; y: number; w?: number }[]; count: number; showThumbnail: boolean; isTriggerOnly: boolean }> {
    await this.ready;
    const points: { x: number; y: number; w?: number }[] = [];
    let count = 0;
    for (const row of this.store.events({ cameraIds: [cameraId], startMs, endMs, limit: 2000 })) {
      const ev = JSON.parse(row.data) as RecordedEvent;
      count++;
      for (const seg of ev.segments ?? []) {
        for (const det of seg.detections ?? []) {
          const box = det.box as { x: number; y: number; width: number; height: number } | undefined;
          if (box) points.push({ x: box.x + box.width / 2, y: box.y + box.height, w: 1 });
        }
      }
    }
    return { points, count, showThumbnail: true, isTriggerOnly: points.length === 0 };
  }

  // ------------------------------------------------------ recordings/timeline

  public async getManagedCameraIds(): Promise<string[]> {
    return [...this.cameras.keys()];
  }

  public async getInstanceId(): Promise<string> {
    await this.ready;
    return this.instanceId;
  }

  public async getRecordingSegments(cameraId: string, startMs: number, endMs: number): Promise<RecordingSegment[]> {
    await this.ready;
    return this.recordedRuns(cameraId, startMs, endMs);
  }

  public async getRecordingCoverage(
    cameraId: string,
    startMs: number,
    endMs: number,
  ): Promise<{ roles: Record<string, RecordingSegment[]>; union: RecordingSegment[]; lastClosedMs: number }> {
    await this.ready;
    const roles: Record<string, RecordingSegment[]> = {};
    let lastClosedMs = 0;
    for (const role of STREAMS) {
      const segs = this.merged(cameraId, role, startMs, endMs, (end) => {
        lastClosedMs = Math.max(lastClosedMs, end);
      });
      if (segs.length) roles[role] = segs;
    }
    return { roles, union: mergeRanges(Object.values(roles).flat()), lastClosedMs };
  }

  /**
   * The days of a month that have recordings, `YYYY-MM-DD`. The interface draws its calendar in the time zone of the
   * browser and sends it as `timeZone` (an IANA name): the days are the days of that zone. Without it they are the
   * days of the server, which on a server in UTC put a recording of 01:00 in Moscow on the day before.
   */
  public async getRecordingDays(cameraId: string, year: number, month: number, timeZone?: string): Promise<string[]> {
    await this.ready;
    const zone = this.zoneFormat(timeZone);
    const count = month >= 1 && month <= 12 ? new Date(Date.UTC(year, month, 0)).getUTCDate() : 0;
    if (!(count > 0)) return [];
    // where every day of the month starts, and the month after it: a day is not always 24 hours long
    const starts = Array.from({ length: count + 1 }, (_, i) => dayStart(year, month, i + 1, zone) * 1000);
    const from = starts[0];
    const to = starts[count];
    const recorded = new Set<number>();
    const bounds = this.store.recordingDays(cameraId, from, to);
    for (let i = 0; i < bounds.length && recorded.size < count; i += 2) {
      const startUs = Math.max(bounds[i], from);
      const endUs = Math.min(bounds[i + 1], to - 1);
      for (let day = 0; day < count; day++) if (startUs < starts[day + 1] && endUs >= starts[day]) recorded.add(day);
    }
    return [...recorded].sort((a, b) => a - b).map((day) => `${year}-${pad2(month)}-${pad2(day + 1)}`);
  }

  public async onRecordingState(cameraId: string, callback: (s: RecordingState) => void): Promise<Unsubscribe> {
    let set = this.stateListeners.get(cameraId);
    if (!set) this.stateListeners.set(cameraId, (set = new Set()));
    const unsub = this.subscribe(set, callback);
    const recording = [...(this.cameras.get(cameraId)?.recorders.values() ?? [])].some((r) => r.isRecording);
    this.safeCall(set, callback, { cameraId, state: recording ? 'recording' : 'stopped', timestamp: Date.now() });
    return unsub;
  }

  public async onRecordingsDeleted(callback: (e: RecordingsDeletedEvent) => void): Promise<Unsubscribe> {
    return this.subscribe(this.recordingsDeletedListeners, callback);
  }

  public async nvrDeleteRange(cameraId: string, startUs: number, endUs: number): Promise<RecordingsDeletedEvent> {
    await this.ready;
    let minUs = Infinity;
    let maxUs = -Infinity;
    for (const seg of this.deletableSegments(cameraId, startUs, endUs)) {
      // file first: if removing it fails the row stays and retention retries (readers skip a missing file)
      await rm(this.store.file(seg), { force: true });
      this.store.deleteSegment(seg.id);
      minUs = Math.min(minUs, seg.start_us);
      maxUs = Math.max(maxUs, seg.end_us);
    }
    const result = Number.isFinite(minUs) ? { cameraId, startMs: Math.round(minUs / 1000), endMs: Math.round(maxUs / 1000) } : { cameraId, startMs: 0, endMs: 0 };
    if (result.endMs) await this.dailyReports?.invalidate(cameraId, result.startMs, result.endMs);
    if (result.endMs) for (const cb of this.recordingsDeletedListeners) this.safeCall(this.recordingsDeletedListeners, cb, result);
    return result;
  }

  /**
   * The segments a delete of the range removes: wholly inside it, every stream, never the last minutes being written
   * and never a file being written (it ends with its last frame, minutes back when its video stopped).
   */
  private deletableSegments(cameraId: string, startUs: number, endUs: number): SegmentRow[] {
    const limit = Date.now() * 1000 - PROTECTED_TAIL_US;
    return STREAMS.flatMap((role) =>
      this.store
        .segments(cameraId, role, startUs, Math.min(endUs, limit))
        .filter((seg) => seg.start_us >= startUs && seg.end_us <= endUs && seg.end_us <= limit && !this.isLiveSegment(seg.id)),
    );
  }

  public async getSystemEvents(
    cameraIds: string[],
    opts: { startMs?: number; endMs?: number; limit?: number } = {},
  ): Promise<{ events: SystemEvent[]; hasMore: boolean }> {
    const limit = opts.limit ?? 100;
    const filtered = this.systemEvents.filter(
      (e) =>
        (!cameraIds?.length || !e.cameraId || cameraIds.includes(e.cameraId)) &&
        (opts.startMs === undefined || e.timestamp >= opts.startMs) &&
        (opts.endMs === undefined || e.timestamp <= opts.endMs),
    );
    return { events: filtered.slice(-limit).reverse(), hasMore: filtered.length > limit };
  }

  public async onSystemEvent(callback: (e: SystemEvent) => void): Promise<Unsubscribe> {
    return this.subscribe(this.systemListeners, callback);
  }

  // ---------------------------------------------------------------- playback

  public nvrPlayback(cameraId: string, tsUs: number, videoOnly: boolean, sourceRole: string, callbacks: NvrPlaybackCallbacks): AsyncGenerator<void> {
    const { role, asH264 } = this.readRole(cameraId, sourceRole, tsUs);
    // a lighter recording of the time (the H.264 copy the recorder kept before) ends where its recorder stopped: the
    // playback goes on with the stream recorded now, made H.264 for a client without H.265 as well
    const light = sourceRole === 'low' || sourceRole === 'scrub' || sourceRole === 'h264';
    const now = this.resolveRole(cameraId, light ? 'low' : sourceRole);
    const then = now === role ? undefined : { role: now, asH264: sourceRole === 'h264' };
    return this.playback.play(cameraId, tsUs, role, callbacks, { audio: !videoOnly, asH264, then, ...(light ? {} : { better: now }) });
  }

  /**
   * What a read of the archive takes (playback, scrub, trace, preview). 'scrub', 'low' and 'h264' take the lightest
   * recording at the time, a low or mid one where there is one. A client that cannot decode H.265 asks for 'h264' (the
   * player falls back to it, ui/src/nvr/playback.ts recover): an H.265 recording goes to it made H.264 as it is read
   * (media/transcode.ts), the recorder no longer keeping an H.264 copy of an H.265 camera for it. 'scrub' and 'low'
   * say nothing of the client ('low' is also what a camera is set to play): as they are.
   */
  private readRole(cameraId: string, sourceRole: string | undefined, tsUs: number): { role: string; asH264: boolean } {
    // the file being written too, past what its index says yet (written every 4 s), as the reads find it
    const at = (role: string) => {
      const segment = this.segmentAt(cameraId, role, tsUs);
      return segment && segment.start_us - tsUs <= START_GAP_US ? segment : undefined;
    };
    if (sourceRole !== 'low' && sourceRole !== 'scrub' && sourceRole !== 'h264') {
      // the better picture is kept for fewer days than the light one (fullQualityDays): the best there is of the time,
      // and only when none has it the one that begins within the next half a minute
      const main = this.resolveRole(cameraId, sourceRole);
      const order = [main, ...STREAMS.filter((role) => role !== main)];
      const has = (role: string) => (at(role)?.start_us ?? Infinity) - tsUs <= OTHER_STREAM_US;
      return { role: order.find(has) ?? order.find(at) ?? main, asH264: false };
    }
    // 'h264': every H.265 file read is made H.264, a lighter one too (a camera recording its high and mid streams,
    // both H.265), and a file after the first (a camera switched to H.265 meanwhile); the readers look at each file
    const asH264 = sourceRole === 'h264';
    for (const lighter of ['low', 'mid']) if (at(lighter)) return { role: lighter, asH264 };
    // no lighter recording at the time: 'h264' takes the main one (made H.264), not a low one empty at the time
    return { role: this.resolveRole(cameraId, sourceRole), asH264 };
  }

  /**
   * The frames of a recording from `kf` up to the one at `untilUs` (at most `max`), made H.264; with `skip`, from the
   * frame of its `startUs` on, the ones before it decoded only (none when more than its `maxBefore`).
   */
  private async framesAsH264(
    seg: SegmentRow,
    kf: Keyframe,
    untilUs: number,
    max = 300,
    skip?: { startUs: number; maxBefore: number },
    wait: ShortReadWait = { leftMs: SHORT_READ_WAIT_MS },
  ): Promise<Frame[]> {
    const out: Frame[] = [];
    // leaving the loop ends ffmpeg: only as much is encoded as is asked for. A short read waits for a place what is left
    // of its request's wait at most: nobody waits for a scrub picture longer
    for await (const frame of readFramesAsH264(this.store.located(seg).path, kf, { ...(await this.h264()), ...skip, ...waiting(wait) })) {
      if (frame.audio) continue;
      out.push(frame);
      if (frame.tsUs >= untilUs || out.length >= max) break;
    }
    return out;
  }

  /**
   * The frame at `tsUs` made H.264, alone and a keyframe: the frames from `kf` to it are decoded, not made. When more
   * than 300 are before it (keyframes far apart: 60-80 s on the Xiaomi), the nearer keyframe alone, the one after it or
   * `kf`, as readExact gives the recording as it is.
   */
  private async exactAsH264(seg: SegmentRow, kf: Keyframe, tsUs: number, max = 300, wait: ShortReadWait = { leftMs: SHORT_READ_WAIT_MS }): Promise<Frame[]> {
    if (tsUs <= kf.tsUs) return this.framesAsH264(seg, kf, kf.tsUs, 1, undefined, wait);
    const exact = await this.framesAsH264(seg, kf, tsUs, 1, { startUs: tsUs, maxBefore: max }, wait);
    if (exact.length) return exact;
    const after = parseKeyframes(seg.keyframes).find((next) => next.tsUs > tsUs);
    const nearer = after && after.tsUs - tsUs < tsUs - kf.tsUs ? after : kf;
    return this.framesAsH264(seg, nearer, nearer.tsUs, 1, undefined, wait);
  }

  /** What a client is told of frames made H.264, from their first keyframe. */
  private static h264Meta(frames: Frame[]): { videoCodec: string; codecString: string; width: number; height: number } | undefined {
    const first = frames.find((frame) => frame.keyframe);
    const info = first ? probeCodec(first.data, 'h264') : undefined;
    return info ? { videoCodec: 'h264', codecString: info.codecString, width: info.width, height: info.height } : undefined;
  }

  /** ffmpeg and the H.264 encoder of this machine, found once by an encode (media/transcode.ts). */
  private h264(): Promise<{ ffmpegPath: string; encoder: H264Encoder }> {
    // tried with the host's ffmpeg: one asked for before it came used another (on PATH, or none) and kept libx264 for good
    this.h264Encoder ??= this.ffmpegFound
      .then(() => {
        this.h264EncoderFor = this.ffmpegPath;
        return this.probeH264Encoder(this.ffmpegPath);
      })
      .then((encoder) => {
        this.logger.log(`Recordings of H.265 cameras are made H.264 for browsers without H.265 by ${encoder.name}`);
        return encoder;
      });
    return this.h264Encoder.then((encoder) => ({ ffmpegPath: this.ffmpegPath, encoder }));
  }

  public async nvrPlaybackCmd(sessionId: string, cmd: { cmd: 'pause' | 'resume' | 'speed'; speed?: number }): Promise<void> {
    this.playback.command(sessionId, cmd);
  }

  public async nvrScrub(
    cameraId: string,
    tsUs: number,
    fine?: boolean,
    sourceRole?: string,
  ): Promise<{ frame?: Uint8Array; ts: number; videoCodec: string; noData?: boolean; codecString?: string; width?: number; height?: number; frames?: NvrFrame[] }> {
    await this.ready;
    const { role, asH264 } = this.readRole(cameraId, sourceRole, tsUs);
    const seg = this.segmentAt(cameraId, role, tsUs);
    if (!seg || seg.start_us > tsUs + 2_000_000) return { ts: tsUs, videoCodec: '', noData: true };
    const kf = keyframeAtOrBefore(seg, tsUs);
    if (!kf) return { ts: tsUs, videoCodec: '', noData: true };
    if (asH264 && seg.codec === 'h265') {
      const made = fine ? await this.exactAsH264(seg, kf, tsUs) : await this.framesAsH264(seg, kf, kf.tsUs, 1);
      const made264 = VionNvr.h264Meta(made);
      if (!made.length || !made264) return { ts: tsUs, videoCodec: '', noData: true };
      return fine
        ? { ...made264, ts: made.at(-1)!.tsUs, frame: made[0].data, frames: made.map((f) => ({ frame: f.data, ts: f.tsUs, keyframe: f.keyframe })) }
        : { ...made264, ts: made[0].tsUs, frame: made[0].data };
    }
    const meta = { videoCodec: seg.codec, codecString: seg.codec_string, width: seg.width, height: seg.height };
    if (fine) {
      const gop = await readExact(this.store.located(seg), tsUs);
      if (!gop.length) return { ts: tsUs, videoCodec: '', noData: true };
      return { ...meta, ts: gop.at(-1)!.tsUs, frame: gop[0].data, frames: gop.map((f) => ({ frame: f.data, ts: f.tsUs, keyframe: f.keyframe })) };
    }
    const frame = await readKeyframe(this.store.located(seg), kf);
    return frame ? { ...meta, ts: frame.tsUs, frame: frame.data } : { ts: tsUs, videoCodec: '', noData: true };
  }

  public async nvrPreviewFrames(
    cameraId: string,
    startUs: number,
    endUs: number,
    count = 12,
    mode: 'keyframes' | 'motion' = 'keyframes',
    spanUs = 4_000_000,
    /** the client cannot decode H.265: H.265 recordings come made H.264 where no low one was recorded */
    h264Only = false,
  ): Promise<{ frames: NvrFrame[]; videoCodec: string; codecString?: string; width?: number; height?: number; noData?: boolean }> {
    await this.ready;
    // one wait for places for the whole request: every frame of it waiting its own 10 s was 400 s for a strip of 40
    const wait: ShortReadWait = { leftMs: SHORT_READ_WAIT_MS };
    const { role } = this.readRole(cameraId, 'low', startUs);
    // asked of each file read, not of the event's start: a recording made by events can begin long after it
    const madeOf = (seg: SegmentRow) => h264Only && seg.codec === 'h265';
    const frames: NvrFrame[] = [];
    let meta: { videoCodec: string; codecString: string; width: number; height: number } | undefined;
    if (!Number.isFinite(startUs) || !Number.isFinite(endUs) || endUs <= startUs) return { frames, videoCodec: '', noData: true };
    if (mode === 'motion') {
      // A hover plays a short, bounded excerpt. Include the preceding keyframe
      // for decoding, while the client only displays frames in the requested range.
      const span = Number.isFinite(spanUs) && spanUs > 0 ? Math.min(spanUs, 4_000_000) : 4_000_000;
      // Searched over the event, not only its first seconds: a recording made by events can begin after the event,
      // and such a card had no preview. Bounded: a range of years would read the whole index of the camera.
      const segments = this.store.segments(cameraId, role, startUs, Math.min(endUs, startUs + 600_000_000));
      let first = -1;
      let from: Keyframe | undefined;
      let fallback: { index: number; from: Keyframe } | undefined;
      for (const [i, seg] of segments.entries()) {
        const begin = Math.max(startUs, seg.start_us);
        const before = keyframeAtOrBefore(seg, begin);
        // A camera with a long or irregular keyframe interval (seen: 80 s) spent the whole frame budget before the
        // event: from that far back the excerpt starts at the next keyframe of the event, in this file or a later one.
        const far = before !== undefined && begin - before.tsUs > this.previewPrerollUs;
        const chosen = far ? parseKeyframes(seg.keyframes).find((kf) => kf.tsUs >= begin && kf.tsUs < endUs) : before;
        if (chosen) {
          first = i;
          from = chosen;
          break;
        }
        if (before) fallback ??= { index: i, from: before };
      }
      // No later keyframe in the event: decoding from the far one, as before, may still reach it within the budget.
      if (!from && fallback) ({ index: first, from } = fallback);
      if (!from) return { frames, videoCodec: '', noData: true };
      const until = Math.min(endUs, Math.max(startUs, segments[first].start_us, from.tsUs) + span);
      let bytes = 0;
      let budgetReached = false;
      // the next file goes on the excerpt when it was recorded as the one before: compared with that file, not with
      // what is told of the frames, which a file made H.264 tells as H.264 and the next file's row as H.265
      let previous: SegmentRow | undefined;
      for (const [i, seg] of segments.slice(first, first + 3).entries()) {
        if (seg.start_us > until) break;
        if (previous && (previous.codec_string !== seg.codec_string || previous.width !== seg.width || previous.height !== seg.height)) break;
        const at = i === 0 ? from : keyframeAtOrBefore(seg, seg.start_us);
        if (!at) continue;
        previous = seg;
        const made = madeOf(seg) ? await this.h264() : undefined;
        if (!made) meta ??= { videoCodec: seg.codec, codecString: seg.codec_string, width: seg.width, height: seg.height };
        // made H.264, the frames before the event (the keyframe's pre-roll) are decoded, not made
        const reading = made
          ? readFramesAsH264(this.store.located(seg).path, at, {
              ...made,
              ...waiting(wait),
              keyframes: parseKeyframes(seg.keyframes),
              ...(i === 0 ? { startUs: Math.max(startUs, seg.start_us) } : {}),
            })
          : readFrames(this.store.located(seg), at);
        for await (const frame of reading) {
          if (frame.audio) continue;
          if (made && !meta) meta = VionNvr.h264Meta([frame]);
          if (frame.tsUs > until) break;
          if (frames.length >= 360 || bytes + frame.data.byteLength > 12 * 1024 * 1024) {
            budgetReached = true;
            break;
          }
          if (frames.length && frame.tsUs <= frames.at(-1)!.ts) continue;
          frames.push({ frame: frame.data, ts: frame.tsUs, keyframe: frame.keyframe });
          bytes += frame.data.byteLength;
        }
        if (budgetReached) break;
      }
      return meta && frames.length ? { ...meta, frames } : { frames: [], videoCodec: '', noData: true };
    }
    const seen = new Set<string>();
    const n = Math.max(1, Math.min(Number.isFinite(count) ? Math.floor(count) : 12, 60));
    for (let i = 0; i < n; i++) {
      const t = startUs + ((endUs - startUs) * i) / Math.max(1, n - 1);
      const seg = this.segmentAt(cameraId, role, t);
      if (!seg || seg.start_us > t) continue;
      const kf = keyframeAtOrBefore(seg, t);
      if (!kf || seen.has(`${seg.id}:${kf.offset}`)) continue;
      seen.add(`${seg.id}:${kf.offset}`);
      const made = madeOf(seg);
      const frame = made ? (await this.framesAsH264(seg, kf, kf.tsUs, 1, undefined, wait))[0] : await readKeyframe(this.store.located(seg), kf);
      if (!frame) continue;
      meta ??= made ? VionNvr.h264Meta([frame]) : { videoCodec: seg.codec, codecString: seg.codec_string, width: seg.width, height: seg.height };
      frames.push({ frame: frame.data, ts: frame.tsUs, keyframe: true });
    }
    return meta ? { ...meta, frames } : { frames: [], videoCodec: '', noData: true };
  }

  /**
   * Pictures for detection-trace ticks, from the recording. `keyframe`: the keyframe at or before each
   * target (thumbnail strip); `exact`: the frame at the target, decoded from its keyframe (far from it,
   * the nearest keyframe: readExact). The trace times are the server's capture times and the recording
   * is indexed by wall clock, so a picture is the recorded frame nearest in time, never marked exact.
   */
  public async nvrTraceFrames(
    cameraId: string,
    targets: TraceFrameTarget[],
    mode: 'exact' | 'keyframe' = 'keyframe',
  ): Promise<{ chains: TraceChain[]; missing?: number[]; noData?: boolean }> {
    await this.ready;
    // one wait for places for the whole request: every frame of it waiting its own 10 s was 400 s for a strip of 40
    const wait: ShortReadWait = { leftMs: SHORT_READ_WAIT_MS };
    const chains = new Map<string, TraceChain>();
    const missing: number[] = [];
    const seen = new Map<string, number>();
    const list = (targets ?? []).slice(0, TRACE_MAX_TARGETS);
    for (let target = 0; target < list.length; target++) {
      const tsUs = Math.round(Number(list[target].tMs) * 1000);
      const { role, asH264 } = this.readRole(cameraId, list[target].src, tsUs);
      const seg = Number.isFinite(tsUs) ? this.segmentAt(cameraId, role, tsUs) : undefined;
      const kf = seg && seg.start_us <= tsUs + 2_000_000 ? keyframeAtOrBefore(seg, tsUs) : undefined;
      if (!seg || !kf) {
        missing.push(target);
        continue;
      }
      if (asH264 && seg.codec === 'h265') {
        // made H.264, in a chain of its own: the frame of the target (exact), or its keyframe made once for every
        // target on it (a strip of 40 ticks on a Xiaomi GOP of 60-80 s is on one or two)
        const madeKey = mode === 'exact' ? `h264|${target}` : `h264|${seg.id}:${kf.offset}`;
        const shared = chains.get(madeKey);
        if (shared) {
          shared.keep.push({ target, index: 0, exact: false });
          continue;
        }
        const made = mode === 'exact' ? await this.exactAsH264(seg, kf, tsUs, 300, wait) : await this.framesAsH264(seg, kf, kf.tsUs, 1, undefined, wait);
        const made264 = VionNvr.h264Meta(made);
        if (!made.length || !made264) {
          missing.push(target);
          continue;
        }
        chains.set(madeKey, {
          role,
          ...made264,
          frames: made.map((f) => ({ frame: f.data, ts: f.tsUs, keyframe: f.keyframe })),
          keep: [{ target, index: made.length - 1, exact: false }],
        });
        continue;
      }
      // exact: one chain per target (each GOP decodes on its own); keyframes share one chain per stream
      const key = mode === 'exact' ? `${target}` : `${role}|${seg.codec_string}|${seg.width}x${seg.height}`;
      let chain = chains.get(key);
      if (!chain) {
        chain = { role, videoCodec: seg.codec, codecString: seg.codec_string, width: seg.width, height: seg.height, frames: [], keep: [] };
        chains.set(key, chain);
      }
      if (mode === 'exact') {
        const gop = await readExact(this.store.located(seg), tsUs);
        if (!gop.length) {
          missing.push(target);
          chains.delete(key);
          continue;
        }
        chain.frames = gop.map((f) => ({ frame: f.data, ts: f.tsUs, keyframe: f.keyframe }));
        chain.keep.push({ target, index: gop.length - 1, exact: false });
        continue;
      }
      const frameKey = `${key}|${seg.id}:${kf.offset}`;
      const known = seen.get(frameKey);
      if (known !== undefined) {
        chain.keep.push({ target, index: known, exact: false });
        continue;
      }
      const frame = await readKeyframe(this.store.located(seg), kf);
      if (!frame) {
        missing.push(target);
        continue;
      }
      seen.set(frameKey, chain.frames.length);
      chain.keep.push({ target, index: chain.frames.length, exact: false });
      chain.frames.push({ frame: frame.data, ts: frame.tsUs, keyframe: true });
    }
    const out = [...chains.values()].filter((c) => c.frames.length);
    return out.length ? { chains: out, ...(missing.length ? { missing } : {}) } : { chains: [], noData: true };
  }

  // ------------------------------------------------------------------ export

  public async nvrExport(
    cameraId: string,
    startUs: number,
    endUs: number,
    options: { timelapseIntervalSec?: number; sourceRole?: string; timeZone?: string } = {},
  ): Promise<{ url: string; filename: string; size: number; durationMs: number }> {
    await this.ready;
    const filename = `${this.cameraSlug(cameraId)}_${fileStamp(startUs, this.zoneFormat(options.timeZone))}.mp4`;
    const res = await this.clipFile(cameraId, startUs, endUs, join(this.dataDir, 'exports'), filename, options);
    try {
      const dl = await this.api.downloadManager.createDownload({ filePath: res.path, filename, mimeType: 'video/mp4', ttlMs: 3 * 3600_000, cleanup: 'on-expiry' });
      return { url: dl.url, filename, size: res.size, durationMs: res.durationMs };
    } catch (error) {
      // without a download nobody removes the clip when it expires
      await rm(res.path, { force: true }).catch((e: Error) => this.logger.warn(`Export cleanup: ${e.message}`));
      throw error;
    }
  }

  /**
   * The clip of nvrExport as a file for another plugin of this server (the intercom keeps each visit as one file): no
   * download is made, so nothing removes it when it expires: the caller moves or removes it.
   */
  public async nvrExportFile(
    cameraId: string,
    startUs: number,
    endUs: number,
    options: { sourceRole?: string } = {},
  ): Promise<{ path: string; size: number; durationMs: number }> {
    await this.ready;
    // a folder of its own: two plugins asking for the same second of one camera would write over each other's file
    const outDir = join(this.dataDir, 'exports', randomUUID());
    return this.clipFile(cameraId, startUs, endUs, outDir, `${this.cameraSlug(cameraId)}.mp4`, options);
  }

  private async clipFile(
    cameraId: string,
    startUs: number,
    endUs: number,
    outDir: string,
    filename: string,
    options: { timelapseIntervalSec?: number; sourceRole?: string },
  ): Promise<{ path: string; size: number; durationMs: number }> {
    // a browser that played it made H.264 ('h264') exports it so: the lightest stream that covers the slice (not the
    // old low copy cut where it ended, exportSegments), its H.265 made H.264
    const asked264 = options.sourceRole === 'h264';
    const segments = asked264
      ? this.exportSegments(cameraId, startUs, endUs, 'smallest')
      : this.store.segments(cameraId, this.resolveRole(cameraId, options.sourceRole), startUs, endUs);
    const made = madeH264(segments, asked264) ? (await this.h264()).encoder : undefined;
    return exportClip({
      ffmpegPath: this.ffmpegPath,
      segments: segments.map((s) => this.store.located(s)),
      startUs,
      endUs,
      outDir,
      filename,
      timelapseIntervalSec: options.timelapseIntervalSec,
      h264: made,
    });
  }

  /**
   * The files an export would have and their size. `tooLarge` is set when `nvrExportBatch` would refuse this export:
   * several files leave as one ZIP, which holds 4 GB at most. A timelapse (`timelapse`) is a small part of the
   * recordings it is made of, so it is not judged by their size. A file with less video than its range says how much
   * is missing (`missingMs`) and names its longest pauses in time order: the clip plays on over them.
   */
  public async nvrExportEstimate(request: {
    cameras: string[];
    slices: { day: string; startUs: number; endUs: number }[];
    quality?: ExportQuality;
    timelapse?: boolean;
  }): Promise<{
    files: ExportEstimateFile[];
    totalBytes: number;
    durationMs: number;
    tooLarge?: { bytes: number; limitBytes: number };
    /** some of it is H.265: the dialog offers to make it H.264 (nvrExportBatch `h264`) */
    h265?: boolean;
  }> {
    await this.ready;
    const files: ExportEstimateFile[] = [];
    const written = Date.now() * 1000 - EXPORT_FRESH_US;
    let durationMs = 0;
    let h265 = false;
    for (const cameraId of request.cameras) {
      for (const slice of request.slices) {
        let bytes = 0;
        const segments = this.exportSegments(cameraId, slice.startUs, slice.endUs, request.quality);
        for (const seg of segments) {
          if (seg.codec === 'h265') h265 = true;
          const span = Math.max(1, seg.end_us - seg.start_us);
          const overlap = Math.max(0, Math.min(seg.end_us, slice.endUs) - Math.max(seg.start_us, slice.startUs));
          bytes += Math.round((seg.bytes * overlap) / span);
          durationMs += overlap / 1000;
        }
        if (!bytes) continue;
        // a range that ends now, or tonight: only what could have been recorded by now can be missing
        const until = Math.min(slice.endUs, Math.max(written, ...segments.slice(-1).map((seg) => seg.end_us)));
        const pauses = clipPauses(segments, slice.startUs, until);
        const length = (pause: { startUs: number; endUs: number }) => pause.endUs - pause.startUs;
        const missing = pauses.reduce((sum, pause) => sum + length(pause), 0);
        const longest = [...pauses].sort((a, b) => length(b) - length(a)).slice(0, EXPORT_PAUSES_TOLD);
        files.push({
          cameraId,
          day: slice.day,
          startUs: slice.startUs,
          endUs: slice.endUs,
          bytes,
          ...(pauses.length
            ? {
                missingMs: Math.round(missing / 1000),
                pauses: { count: pauses.length, longest: longest.sort((a, b) => a.startUs - b.startUs) },
              }
            : {}),
        });
      }
    }
    const totalBytes = files.reduce((n, f) => n + f.bytes, 0);
    const tooLarge = !request.timelapse && files.length > 1 && totalBytes >= ZIP_MAX_BYTES;
    return {
      files,
      totalBytes,
      durationMs: Math.round(durationMs),
      ...(tooLarge ? { tooLarge: { bytes: totalBytes, limitBytes: ZIP_MAX_BYTES } } : {}),
      ...(h265 ? { h265 } : {}),
    };
  }

  public async nvrExportBatch(request: {
    cameras: string[];
    slices: { day: string; startUs: number; endUs: number }[];
    quality?: ExportQuality;
    timelapseIntervalSec?: number;
    timeZone?: string;
    /**
     * The files of H.265 recordings made H.264: an H.265 MP4 does not open in the player of Windows without a paid
     * extension. The dialog offers it when the estimate says `h265`; an older dialog never sends it.
     */
    h264?: boolean;
    /** the local time and the name of the camera written on the picture; the files are made H.264 for it */
    stamp?: boolean;
  }): Promise<{ url: string; filename: string }> {
    await this.ready;
    const zone = this.zoneFormat(request.timeZone);
    const stamped = request.stamp === true;
    // several files leave as one ZIP, which holds 4 GB at most: said now, not after every file was cut. The estimate is
    // the size the export dialog shows, and it tells the dialog the same refusal beforehand. The files of a timelapse
    // are measured when they exist (writeZip).
    const { tooLarge } = await this.nvrExportEstimate({ ...request, timelapse: !!request.timelapseIntervalSec });
    if (tooLarge) throw zipTooLarge(tooLarge.bytes);
    return this.exportFiles(
      request.cameras.flatMap((cameraId) => request.slices.map(({ startUs, endUs }) => ({ cameraId, startUs, endUs }))),
      { ...request, stamp: stamped, zone },
    );
  }

  /**
   * Chosen events, or the cameras of one visit, each its own stretch of its own camera: one MP4, or a ZIP with one
   * numbered MP4 each. Only the server calls it, after it has checked the right to every camera (it is no method of
   * viewerPermissions.ts); a range of several cameras is nvrExportBatch.
   */
  public async nvrExportClips(request: {
    clips: ExportPiece[];
    quality?: ExportQuality;
    timeZone?: string;
    h264?: boolean;
    stamp?: boolean;
  }): Promise<{ url: string; filename: string }> {
    await this.ready;
    const clips = Array.isArray(request?.clips) ? request.clips : [];
    if (!clips.length) throw new Error('Nothing is chosen for the export');
    let bytes = 0;
    let files = 0;
    for (const cameraId of new Set(clips.map((clip) => clip.cameraId))) {
      const slices = clips.filter((clip) => clip.cameraId === cameraId).map(({ startUs, endUs }) => ({ day: '', startUs, endUs }));
      const estimate = await this.nvrExportEstimate({ cameras: [cameraId], slices, quality: request.quality });
      bytes += estimate.totalBytes;
      files += estimate.files.length;
    }
    if (files > 1 && bytes >= ZIP_MAX_BYTES) throw zipTooLarge(bytes);
    return this.exportFiles(clips, {
      quality: request.quality,
      h264: request.h264,
      stamp: request.stamp === true,
      zone: this.zoneFormat(request.timeZone),
      numbered: clips.length > 1,
    });
  }

  /** Cuts the pieces and hands them out: one MP4, or a ZIP of several, which are removed once they are in it. */
  private async exportFiles(
    pieces: ExportPiece[],
    options: {
      quality?: ExportQuality;
      timelapseIntervalSec?: number;
      h264?: boolean;
      stamp?: boolean;
      zone?: Intl.DateTimeFormat;
      /** the order of the pieces means something: the names of the files begin with it */
      numbered?: boolean;
      zipName?: string;
      /** why there is no file when none of the pieces was recorded */
      nothing?: string;
    },
  ): Promise<{ url: string; filename: string }> {
    const { zone, stamp } = options;
    const outDir = join(this.dataDir, 'exports', randomUUID());
    this.exporting.add(outDir);
    try {
      const parts: { path: string; name: string }[] = [];
      for (const { cameraId, startUs, endUs } of pieces) {
        const segments = this.exportSegments(cameraId, startUs, endUs, options.quality);
        if (!segments.length) continue;
        const number = options.numbered ? `${String(parts.length + 1).padStart(Math.max(2, String(pieces.length).length), '0')}_` : '';
        const name = `${number}${this.cameraSlug(cameraId)}_${fileStamp(startUs, zone)}.mp4`;
        const res = await exportClip({
          ffmpegPath: this.ffmpegPath,
          segments: segments.map((s) => this.store.located(s)),
          startUs,
          endUs,
          outDir,
          filename: name,
          timelapseIntervalSec: options.timelapseIntervalSec,
          h264: stamp || madeH264(segments, options.h264 === true) ? (await this.h264()).encoder : undefined,
          stamp: stamp ? { camera: this.cameras.get(cameraId)?.device.name ?? cameraId, zone } : undefined,
        });
        parts.push({ path: res.path, name });
      }
      if (!parts.length) throw new Error(options.nothing ?? 'No recordings in the selected range');
      if (parts.length === 1) {
        const dl = await this.api.downloadManager.createDownload({
          filePath: parts[0].path,
          filename: parts[0].name,
          mimeType: 'video/mp4',
          ttlMs: 3 * 3600_000,
          cleanup: 'on-expiry',
        });
        return { url: dl.url, filename: parts[0].name };
      }
      const filename = options.zipName ?? `vion-export_${fileStamp(Date.now() * 1000, zone)}.zip`;
      const zipPath = join(outDir, filename);
      await writeZip(zipPath, parts);
      await Promise.all(parts.map((p) => rm(p.path, { force: true })));
      const dl = await this.api.downloadManager.createDownload({ filePath: zipPath, filename, mimeType: 'application/zip', ttlMs: 3 * 3600_000, cleanup: 'on-expiry' });
      return { url: dl.url, filename };
    } catch (error) {
      await this.removeExportDir(outDir);
      throw error;
    } finally {
      this.exporting.delete(outDir);
    }
  }

  /** A failed export leaves nothing behind: the files cut before the failure would stay on the archive disk for good. */
  private async removeExportDir(outDir: string): Promise<void> {
    await rm(outDir, { recursive: true, force: true }).catch((error: Error) => this.logger.warn(`Export cleanup: ${error.message}`));
  }

  /**
   * When a download expires the host removes its file, not the folder a ZIP or an episode clip was made in: the empty
   * `exports/<id>` folders stayed for good. Only an empty folder goes (`rmdir` refuses any other, whose download is
   * still there), and never the folder of an export being made: it is empty until ffmpeg has opened its first file.
   */
  private async removeEmptyExportDirs(): Promise<void> {
    const root = join(this.dataDir, 'exports');
    try {
      for (const entry of await readdir(root, { withFileTypes: true })) {
        const dir = join(root, entry.name);
        if (!entry.isDirectory() || this.exporting.has(dir)) continue;
        await rmdir(dir).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST' && error.code !== 'ENOENT') this.logger.warn(`Export cleanup: ${error.message}`);
        });
      }
    } catch (error) {
      // nothing was exported yet: no folder to look into
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.logger.warn(`Export cleanup: ${(error as Error).message}`);
    }
  }

  /**
   * Recorded files for an export slice in the chosen quality: «best» takes the highest-resolution
   * stream that has recordings in the slice, «smallest» the lowest. A camera recording only one
   * stream exports that stream either way. A stream that begins or ends inside the slice where another one goes on is
   * passed over: the low copy the recorder kept before ends where it stopped keeping it, a stream added to the
   * recording begins where it was, and only that part was exported. The file is one stream (copied, not encoded), so
   * it is the whole slice of the other one instead. A gap inside a stream (a reconnect) is no edge of it, but one with
   * more than a tenth of the slice missing against another is passed over too (the main stream dropped for most of
   * an hour while the sub stream went on). Rows of one file twice are counted once.
   */
  private exportSegments(cameraId: string, startUs: number, endUs: number, quality: ExportQuality = 'best'): SegmentRow[] {
    const order = quality === 'smallest' ? ['low', 'mid', 'high'] : ['high', 'mid', 'low'];
    const found = order.map((role) => this.store.segments(cameraId, role, startUs, endUs)).filter((segments) => segments.length);
    if (found.length < 2) return found[0] ?? [];
    const spans = found.map((segments) => ({
      from: Math.max(startUs, Math.min(...segments.map((seg) => seg.start_us))),
      to: Math.min(endUs, Math.max(...segments.map((seg) => seg.end_us))),
    }));
    const from = Math.min(...spans.map((span) => span.from));
    const to = Math.max(...spans.map((span) => span.to));
    const covered = found.map((segments) => {
      let sum = 0;
      let reached = startUs;
      for (const seg of [...segments].sort((a, b) => a.start_us - b.start_us)) {
        const segFrom = Math.max(reached, seg.start_us);
        const segTo = Math.min(endUs, seg.end_us);
        if (segTo > segFrom) sum += segTo - segFrom;
        reached = Math.max(reached, segTo);
      }
      return sum;
    });
    const most = Math.max(...covered);
    // the streams of one camera begin and end their files a little apart (each at its own keyframe)
    const edge = Math.max(2_000_000, Math.min(60_000_000, (endUs - startUs) / 10));
    const lessBy = Math.max(2_000_000, (endUs - startUs) / 10);
    return found.find((_, i) => spans[i].from - from <= edge && to - spans[i].to <= edge && most - covered[i] <= lessBy) ?? found[0];
  }

  // ----------------------------------------------------------------- storage

  /** `timeZone`: the zone the first and the last day of each camera's archive are named in (the server's without it). */
  public async getStorageStats(timeZone?: string): Promise<StorageStats>;
  public async getStorageStats(timeZone: undefined, statusOnly: true): Promise<RecordingStatus>;
  public async getStorageStats(timeZone?: string, statusOnly = false): Promise<StorageStats | RecordingStatus> {
    await this.ready;
    // Passive inventory needs only live recorder state. Older plugins ignore the extra argument.
    if (statusOnly) {
      const cameras: RecordingStatus['cameras'] = {};
      for (const [id, managed] of this.cameras) {
        const recorders = [...managed.recorders.values()];
        cameras[id] = { isRecording: recorders.some((r) => r.isRecording), ...(recorders.length ? { ready: recorders.some((r) => r.ready) } : {}) };
      }
      return { paused: this.paused, cameras };
    }
    const zone = this.zoneFormat(timeZone);
    const fs = await statfs(this.recordingsDir);
    const total = fs.blocks * fs.bsize;
    const free = fs.bavail * fs.bsize;
    const GB = 1024 ** 3;
    const s = this.setting;
    const own = this.ownDays();
    const favorites = this.store.keptBytes();
    const favoriteBytes = [...favorites.values()].reduce((sum, bytes) => sum + bytes, 0);
    const cameras: StorageStats['cameras'] = {};
    const sample = new ArchiveSample(Date.now() * 1000);
    const recorded = await this.store.storageSizes(sample);
    for (const row of recorded) {
      const hours = Math.max(1 / 60, (row.newest - row.oldest) / 3.6e9);
      const managed = this.cameras.get(row.camera_id);
      const recorders = [...(managed?.recorders.values() ?? [])];
      const oldestDay = localDay(row.oldest / 1000, zone);
      const newestDay = localDay(row.newest / 1000, zone);
      cameras[row.camera_id] = {
        usedBytes: row.bytes + (favorites.get(row.camera_id) ?? 0),
        segmentCount: row.count,
        oldestDay,
        newestDay,
        oldestMs: Math.floor(row.oldest / 1000),
        newestMs: Math.floor(row.newest / 1000),
        daysCount: Math.max(1, Math.round((new Date(newestDay).getTime() - new Date(oldestDay).getTime()) / 86_400_000) + 1),
        bandwidthMBh: Math.round((row.bytes / 1024 ** 2 / hours) * 10) / 10,
        recordingMode: shownMode(managed?.device),
        isRecording: recorders.some((r) => r.isRecording),
      };
    }
    for (const id of new Set([...this.cameras.keys(), ...favorites.keys()])) {
      const managed = this.cameras.get(id);
      cameras[id] ??= {
        usedBytes: favorites.get(id) ?? 0,
        segmentCount: 0,
        oldestDay: '',
        newestDay: '',
        daysCount: 0,
        bandwidthMBh: 0,
        recordingMode: shownMode(managed?.device),
        isRecording: [...(managed?.recorders.values() ?? [])].some((r) => r.isRecording),
      };
    }
    for (const [id, days] of own) if (cameras[id] && days !== s.retentionDays) cameras[id].retentionDays = days;
    for (const [id, managed] of this.cameras) if (cameras[id]) Object.assign(cameras[id], this.recordedQuality(id, managed));
    // what of each camera goes with the better picture; one recorded in a single stream has nothing lighter to leave
    const fullShare = new Map<string, number>();
    if (s.fullQualityDays > 0) {
      for (const id of Object.keys(cameras)) {
        const rates = this.store.streamRates(id);
        const lightest = rates.get('low') ?? rates.get('mid') ?? rates.get('high') ?? 0;
        const all = [...rates.values()].reduce((sum, rate) => sum + rate, 0);
        if (all > 0) fullShare.set(id, 1 - lightest / all);
        // nothing of a camera kept no longer than the better picture goes earlier, however many streams it has
        if (this.cameras.get(id)?.recorders.size === 1 && s.fullQualityDays < (own.get(id) ?? s.retentionDays)) cameras[id].oneStream = true;
      }
    }
    const stats: StorageStats = {
      sampleDays: sample.days,
      diskTotalGB: round2(total / GB),
      diskUsedGB: round2((total - free) / GB),
      diskFreeGB: round2(free / GB),
      diskFreePercent: total ? round2((free / total) * 100) : 0,
      // the sum of what was read above: asking the database for the total was a second pass over every segment
      nvrUsedGB: round2(recorded.reduce((bytes, row) => bytes + row.bytes, favoriteBytes) / GB),
      nvrQuotaGB: s.quotaGB,
      retentionDays: s.retentionDays,
      fullQualityDays: s.fullQualityDays,
      favorites: { usedGB: round2(favoriteBytes / GB), limitGB: round2(this.favoritesLimit(total) / GB), full: this.favoritesRefusedAt > 0 },
      smallVolume: total > 0 && total < 32 * GB,
      paused: this.paused,
      cameras,
    };
    stats.capacity = sample.estimate(stats, s.minFreePercent, { fullDays: s.fullQualityDays, own, fullShare, favoritesGB: favoriteBytes / GB });
    return stats;
  }

  /** The streams a camera is recorded in and what would make its archive better; nothing of one not recorded. */
  private recordedQuality(cameraId: string, managed: ManagedCamera): Pick<StorageStats['cameras'][string], 'streams' | 'advice'> {
    const measured = STREAMS.filter((role) => managed.recorders.has(role)).flatMap((role) => this.store.streamQuality(cameraId, role) ?? []);
    if (!measured.length) return {};
    const { device } = managed;
    const recorded = [...managed.recorders.keys()].map((role) => this.sourceOf(device, role)?._id);
    const high = device.highResolutionSource;
    const advice = qualityAdvice(measured, !!high && !recorded.includes(high._id));
    return { streams: measured.map(({ peakKbps: _, ...stream }) => stream), ...(advice.length ? { advice } : {}) };
  }

  private sourceOf(device: CameraDevice, role: Role) {
    return role === 'high' ? (device.highResolutionSource ?? device.streamSource) : role === 'mid' ? device.midResolutionSource : device.lowResolutionSource;
  }

  /** Ends the events still "active" that no update reached for STALE_ACTIVE_MS. */
  private closeStaleEvents(now: number): void {
    const closed = this.store.closeStaleActive(now - STALE_ACTIVE_MS);
    if (!closed.length) return;
    this.logger.log(`Закрыто событий, к которым 10 минут не приходили обновления: ${closed.length}`);
    this.describer.resume(this.endedEvents(closed));
  }

  /** What the last run left without a description: the events the restart cut and those that waited for the model. */
  private describeLeftOver(): void {
    if (this.stopping) return;
    const events = this.endedEvents(this.undescribed);
    this.undescribed = [];
    this.describer.resume(events);
    this.keepUndescribed(this.describer.waiting());
  }

  /** `waiting`: in the describer now; with those of the last run it is what the next start finds undescribed. */
  private keepUndescribed(waiting: string[]): void {
    const ids = [...new Set([...this.undescribed, ...waiting])];
    if (ids.length || this.store.meta(UNDESCRIBED_KEY)) this.store.setMeta(UNDESCRIBED_KEY, JSON.stringify(ids));
  }

  private endedEvents(ids: string[]): RecordedEvent[] {
    return ids.flatMap((id) => {
      const row = this.store.event(id);
      // active again: the server went on with it, and its own end offers it
      return row && row.state !== 'active' ? [withoutVectors(JSON.parse(row.data) as RecordedEvent)] : [];
    });
  }

  /**
   * One pass at a time. The timer starts one every five minutes whatever the last one does, and a pass over a slow or
   * failing disk can take longer than that: a second one went over the same files beside it.
   */
  private enforceRetention(guardOnly = false): Promise<void> {
    if (this.stopping) return Promise.resolve();
    this.retaining ??= this.retain(guardOnly).finally(() => (this.retaining = undefined));
    return this.retaining;
  }

  /**
   * Deletes the file of a recorded segment and then its row; false when the file cannot be deleted. Its row then stays,
   * and the next pass tries again: the file is still on the disk, played and counted. Before, the error ended the
   * pass, and the next one began with the same file: one file the plugin may not delete (its rights, a bad sector)
   * stopped the retention by days, the quota and the free-space guard for good, and the disk filled up.
   */
  private async deleteSegmentFile(seg: SegmentRow, pass: RetentionPass): Promise<boolean> {
    try {
      // `force` takes care of a file that is gone already (readers skip a missing file)
      await rm(this.store.file(seg), { force: true });
    } catch (error) {
      // told once for a file, and the files of one pass in one line: a disk gone read-only fails every one of them
      if (!this.undeletable.has(seg.id)) {
        pass.newFailures++;
        pass.first ??= `${this.store.file(seg)}: ${(error as Error).message}`;
      }
      this.undeletable.set(seg.id, { atMs: Date.now(), bytes: seg.bytes });
      pass.inARow++;
      // the rest of the pass would be refused the same way: a read-only disk refused every row and 10 000 tries of the
      // guard at every pass
      if ((error as NodeJS.ErrnoException).code === 'EROFS' || pass.inARow >= REFUSED_IN_A_ROW) {
        pass.refused = true;
        pass.refusals = Math.max(pass.refusals, pass.inARow);
      }
      return false;
    }
    pass.inARow = 0;
    this.refusing = false;
    this.undeletable.delete(seg.id);
    this.store.deleteSegment(seg.id);
    return true;
  }

  /** A file that could not be deleted waits an hour before it is tried again: until then it is passed over. */
  private waitsForRetry(seg: SegmentRow): boolean {
    const failed = this.undeletable.get(seg.id);
    return failed !== undefined && Date.now() - failed.atMs < UNDELETABLE_RETRY_MS;
  }

  /** The bytes of the files that could not be deleted and are still in the archive; the rest are forgotten. */
  private undeletableBytes(): number {
    const rows = this.store.segmentBytes([...this.undeletable.keys()]);
    const there = new Set(rows.map((row) => row.id));
    for (const id of this.undeletable.keys()) if (!there.has(id)) this.undeletable.delete(id);
    return rows.reduce((sum, row) => sum + row.bytes, 0);
  }

  /** Says what a pass could not delete: the files new to it once, a disk that refuses everything once for a series. */
  private tellUndeletable(pass: RetentionPass): void {
    if (pass.refused) {
      // told when it begins, not again at every pass while it lasts
      if (!this.refusing && pass.newFailures) {
        const what = `${pass.refusals} deletions refused in a row (${pass.first})`;
        this.logger.warn(`Retention: ${what}: the pass stopped, the next one goes on; the files stay out of the quota`);
        this.pushSystemEvent({
          type: 'storage',
          severity: 'error',
          message: `Записи не удаляются: ${pass.refusals} отказ(ов) подряд (${pass.first}). Очистка архива остановлена до следующего прохода — проверьте права и диск`,
        });
      }
      this.refusing = true;
      return;
    }
    if (!pass.newFailures) return;
    this.logger.warn(`Retention: ${pass.newFailures} recorded file(s) could not be deleted and stay, out of the quota, tried again in an hour (${pass.first})`);
    this.pushSystemEvent({
      type: 'storage',
      severity: 'warning',
      message: `Не удаётся удалить файлы записи: ${pass.newFailures} (${pass.first}). Они остаются на диске и не считаются в квоте — удалите их или дайте права`,
    });
  }

  /**
   * The oldest recorded file without a row the last look kept, deleted; false when there is none left. One that was
   * written since (no file without a row should be) or is gone is passed over, one that cannot be deleted is left to
   * the next look.
   */
  private async deleteOldestOrphan(room: { count: number; bytes: number; failed: number }): Promise<boolean> {
    for (let orphan = this.orphans.shift(); orphan; orphan = this.orphans.shift()) {
      this.orphanBytes -= orphan.bytes;
      const now = await lstat(orphan.path).catch(() => undefined);
      if (now?.mtimeMs !== orphan.mtimeMs) continue;
      try {
        await rm(orphan.path, { force: true });
      } catch {
        room.failed++;
        continue;
      }
      room.count++;
      room.bytes += orphan.bytes;
      return true;
    }
    return false;
  }

  /**
   * Recorded files without a row (sweepOrphans). The server restores a backup without the folders marked to be left
   * out of it (keepVideoOutOfBackups): the recordings stay as they are on this machine and `nvr.db` comes from the
   * backup. The files recorded after the backup then have no row, and the retention goes by the rows: they were
   * deleted by nothing and the disk filled up. They follow the rules of the recordings now: deleted once past the days
   * kept (by the time of their last write), and the first to go when the free-space guard or the quota needs room.
   * Never a file younger than an hour or one being written, never anything the recorder does not write itself, and
   * none as a file without a row when the database has no recordings at all: that is a database lost or broken, not
   * a backup restored, and the days kept alone decide there.
   */
  private async sweepOrphans(): Promise<void> {
    if (this.sweeping || !this.store || this.salvages.length) return;
    this.sweeping = true;
    try {
      await this.sweepOrphansNow();
    } catch (error) {
      // a stop closes the database under the look: not a failure to tell of
      if (!this.stopping) this.logger.warn(`The recorded files without a row were not looked for, the next look tries again: ${(error as Error).message}`);
    } finally {
      this.sweeping = false;
    }
  }

  private async sweepOrphansNow(): Promise<void> {
    // a portion at a time, between the other work: the walk must not hold the recorders
    const breathe = () => new Promise((resolve) => setImmediate(resolve));
    const files: { path: string; place: string }[] = [];
    let seen = 0;
    for (const camera of await readdir(this.recordingsDir, { withFileTypes: true })) {
      if (!camera.isDirectory()) continue;
      for (const day of await readdir(join(this.recordingsDir, camera.name), { withFileTypes: true }).catch(() => [])) {
        if (!day.isDirectory() || !RECORDED_DAY.test(day.name)) continue;
        for (const file of await readdir(join(this.recordingsDir, camera.name, day.name), { withFileTypes: true }).catch(() => [])) {
          if (this.stopping) return;
          if (++seen % 200 === 0) await breathe();
          if (!file.isFile() || !RECORDED_FILE.test(file.name)) continue;
          const path = join(this.recordingsDir, camera.name, day.name, file.name);
          files.push({ path, place: `${camera.name}/${day.name}/${file.name}` });
        }
      }
    }
    // the rows read after the files: a file and its row made between the two are both seen
    const known = new Set<string>();
    let rows = 0;
    await this.store.eachSegmentPath((path) => {
      known.add(archivePlace(path));
      rows++;
    });
    for (const c of this.cameras.values()) {
      for (const r of c.recorders.values()) {
        const live = r.liveSegmentId === undefined ? undefined : this.store.segment(r.liveSegmentId);
        if (live) known.add(archivePlace(live.path));
      }
    }
    const now = Date.now();
    const periods = this.periods(now);
    // Only unmatched files need a timestamp and size. Reading every inode competed with video writes.
    const orphans: ((typeof this.orphans)[number] & { cutoffMs: number })[] = [];
    for (const file of files) {
      if (this.stopping) return;
      if (known.has(file.place)) continue;
      const info = await lstat(file.path).catch(() => undefined);
      if (!info?.isFile() || info.mtimeMs >= now - ORPHAN_MIN_AGE_MS) continue;
      // the folder of a camera is its id
      const cutoffMs = periods.cutoffUs(file.place.slice(0, file.place.indexOf('/'))) / 1000;
      orphans.push({ path: file.path, bytes: info.size, mtimeMs: info.mtimeMs, cutoffMs });
    }
    orphans.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const kept: typeof orphans = [];
    let deleted = 0;
    let deletedBytes = 0;
    let failed = 0;
    for (const orphan of orphans) {
      if (this.stopping) return;
      if (orphan.mtimeMs >= orphan.cutoffMs) {
        kept.push(orphan);
        continue;
      }
      // the retention that runs beside the look at the start deletes a file and then its row: such a file, read before
      // and its row after, is gone already, and is no file without a row
      if ((await lstat(orphan.path).catch(() => undefined))?.mtimeMs !== orphan.mtimeMs) continue;
      try {
        await rm(orphan.path, { force: true });
        deleted++;
        deletedBytes += orphan.bytes;
      } catch {
        failed++;
        kept.push(orphan);
      }
    }
    const lost = rows === 0;
    const within = kept.filter((orphan) => orphan.mtimeMs >= orphan.cutoffMs);
    // nothing to keep for the guard when the database has no recordings: they are not files a restore left
    this.orphans = lost ? [] : within;
    this.orphanBytes = this.orphans.reduce((sum, orphan) => sum + orphan.bytes, 0);
    const count = kept.length + deleted;
    if (!count) return;
    const gb = (bytes: number) => round2(bytes / 1024 ** 3);
    const total = kept.reduce((sum, orphan) => sum + orphan.bytes, deletedBytes);
    const rest = lost
      ? `the database has no recordings at all (lost or broken, not a backup restored): the ${within.length} within the days kept stay`
      : `${within.length} within the days kept go first when room is needed`;
    const found = `${count} found (${gb(total)} GB)`;
    const gone = `${deleted} past the days kept deleted (${gb(deletedBytes)} GB)${failed ? `, ${failed} could not be deleted` : ''}`;
    this.logger.log(`Recorded files without a row: ${found}, ${gone}; ${rest}`);
  }

  /**
   * The video of the favourites for a retention pass. `keep`: a file about to go stays when a favourite was then and
   * there is room for it. What is kept already is not given up for a newer favourite, only when it is none any more, is
   * past the days of the plan or the room was made less (the oldest go first then). `released`: the files to go now.
   */
  private favoriteVideo(periods: Periods, limitBytes: number): { readonly bytes: number; released: SegmentRow[]; keep(seg: SegmentRow): boolean } {
    const plan = this.entitlements?.nvr.retentionDays ?? 0;
    const planCutoffUs = plan > 0 ? (Date.now() - plan * 86_400_000) * 1000 : 0;
    const times = new FavoriteTimes(limitBytes > 0 ? this.store.favoriteSpans() : [], Date.now());
    const wanted = (seg: SegmentRow) => seg.end_us >= planCutoffUs && times.has(seg);
    const released: SegmentRow[] = [];
    let bytes = 0;
    for (const seg of this.store.keptSegments()) {
      const over = periods.over(seg);
      if (over && wanted(seg) && bytes + seg.bytes <= limitBytes) {
        bytes += seg.bytes;
        continue;
      }
      // within its days again (they were made more, or it was kept from the guard): a file like any other
      this.store.keepSegment(seg.id, false);
      if (over) released.push(seg);
    }
    const gone = new Set(released.map((seg) => seg.id));
    // told once: small files near the limit fit and do not fit in turn
    if (this.favoritesRefusedAt && bytes < limitBytes * 0.9 && Date.now() - this.favoritesRefusedAt > 86_400_000) this.favoritesRefusedAt = 0;
    const refuse = () => {
      const told = this.favoritesRefusedAt > 0;
      this.favoritesRefusedAt = Date.now();
      if (told) return;
      const gb = round2(limitBytes / 1024 ** 3);
      this.logger.warn(`Retention: the video of favourites takes all of its ${gb} GB: that of others goes with the rest of the archive`);
      const message = `Место для видео избранного закончилось (${gb} ГБ): видео других избранных событий удаляется в обычный срок`;
      this.pushSystemEvent({ type: 'storage', severity: 'warning', message });
    };
    return {
      get bytes() {
        return bytes;
      },
      released,
      keep: (seg) => {
        if (gone.has(seg.id) || !wanted(seg)) return false;
        if (bytes + seg.bytes > limitBytes) {
          refuse();
          return false;
        }
        this.store.keepSegment(seg.id);
        bytes += seg.bytes;
        return true;
      },
    };
  }

  /** The files past the days they are kept, a batch at a time, read on past those that stay. */
  private *pastTheirDays(periods: Periods, released: SegmentRow[]): Generator<SegmentRow[]> {
    if (released.length) yield released;
    if (periods.even) {
      const cutoffUs = periods.cutoffUs('');
      for (let batch = this.store.segmentsBefore(cutoffUs, 200); batch.length; batch = this.store.segmentsBefore(cutoffUs, 200, batch.at(-1))) yield batch;
      return;
    }
    const streams = this.store.streams();
    for (const { cameraId, role } of streams) {
      const opts = { beforeUs: periods.cutoffUs(cameraId) };
      const more = (after?: SegmentRow) => this.store.oldestOfStream(cameraId, role, 200, { ...opts, after });
      for (let batch = more(); batch.length; batch = more(batch.at(-1))) yield batch;
    }
    // the better picture past its days, where a lighter stream has the time. What was looked through and stayed has no
    // lighter one and gets none any more: the next pass goes on from there, not over weeks of files again
    for (const { cameraId, role } of streams) {
      if (role === 'low' || periods.ofFull(cameraId) >= periods.ofCamera(cameraId)) continue;
      const key = `${cameraId}/${role}`;
      const beforeUs = periods.fullCutoffUs(cameraId);
      let after = { start_us: this.thinnedTo.get(key) ?? 0, id: 0 };
      let stuck = false;
      for (;;) {
        const batch = this.store.oldestOfStream(cameraId, role, 200, { beforeUs, after });
        if (!batch.length) break;
        yield batch.filter((seg) => periods.hasLighter(seg));
        after = batch.at(-1)!;
        // one that could not be deleted is looked at again: the place stays before it
        const first = batch.find((seg) => this.undeletable.has(seg.id));
        if (!stuck) this.thinnedTo.set(key, (first ?? after).start_us);
        stuck ||= first !== undefined;
      }
    }
    this.store.setMeta(THINNED_KEY, JSON.stringify(Object.fromEntries(this.thinnedTo)));
  }

  /**
   * The files in the order they go when room is needed: the oldest first, and where not every file is kept for the same
   * time the one that had the largest part of its own. Files being written are not among them.
   */
  private *firstToGo(periods: Periods): Generator<SegmentRow, undefined> {
    if (periods.even) {
      for (let rows = this.store.oldestSegments(200); rows.length; rows = this.store.oldestSegments(200, rows.at(-1))) {
        for (const row of rows) {
          // the rest is newer than a file being written
          if (this.isLiveSegment(row.id)) return undefined;
          yield row;
        }
      }
      return undefined;
    }
    const streams = this.store.streams().map((stream) => ({ ...stream, rows: [] as SegmentRow[], last: undefined as SegmentRow | undefined, done: false, share: -1 }));
    for (;;) {
      let first: (typeof streams)[number] | undefined;
      for (const stream of streams) {
        if (stream.done) continue;
        if (!stream.rows.length) {
          stream.rows = this.store.oldestOfStream(stream.cameraId, stream.role, 50, stream.last ? { after: stream.last } : {});
          stream.last = stream.rows.at(-1);
        }
        const head = stream.rows[0];
        if (!head || this.isLiveSegment(head.id)) {
          stream.done = true;
          continue;
        }
        if (stream.share < 0) stream.share = periods.share(head);
        if (!first || stream.share > first.share) first = stream;
      }
      if (!first) return undefined;
      first.share = -1;
      yield first.rows.shift()!;
    }
  }

  private async retain(guardOnly: boolean): Promise<void> {
    if (!this.store) return;
    // apart: counts that fail to go (a busy or full disk) must not stop the video's retention and the free-space guard
    try {
      if (!guardOnly) this.store.pruneCrossings(Date.now() - CROSSINGS_KEEP_MS);
    } catch (error) {
      this.logger.warn(`Retention: the old line counts were not deleted: ${(error as Error).message}`);
    }
    const pass: RetentionPass = { newFailures: 0, inARow: 0, refused: false, refusals: 0 };
    try {
      const s = this.setting;
      const periods = this.periods();
      // a disk that does not tell its size sets no part of it for the favourites; the days go on without it
      const size = await statfs(this.recordingsDir).then((fs) => fs.blocks * fs.bsize, () => 0);
      const favorites = this.favoriteVideo(periods, this.favoritesLimit(size));
      let removed = 0;
      // those a favourite does not keep any more, then what is past its days
      for (const batch of guardOnly ? [] : this.pastTheirDays(periods, favorites.released)) {
        for (const seg of batch) {
          if (this.stopping) return;
          if (pass.refused) break;
          if (this.isLiveSegment(seg.id) || this.waitsForRetry(seg) || favorites.keep(seg)) continue;
          if (await this.deleteSegmentFile(seg, pass)) removed++;
        }
        if (pass.refused) break;
        await new Promise((resolve) => setImmediate(resolve));
      }

      if (this.stopping) return;
      // quota and free-space guard: drop the oldest files first
      const GB = 1024 ** 3;
      // Files that cannot be deleted are out of the quota: counted, the guard went on past them to the next oldest, and
      // when they alone were over the quota it deleted every recording of every camera, today's too, at every pass.
      // Summed once and kept up to date below: a SUM over every segment for each deleted file made a big cleanup
      // quadratic.
      const stuckBytes = this.undeletableBytes();
      let deletableBytes: number | undefined;
      const room = { count: 0, bytes: 0, failed: 0 };
      const pauseIfFull = async (freePct: number | undefined) => {
        if (freePct === undefined || freePct >= Math.max(1, s.minFreePercent / 3) || this.paused) return;
        this.paused = true;
        this.pushSystemEvent({ type: 'storage', severity: 'error', message: 'Недостаточно места на диске: запись приостановлена' });
        this.announceManual();
        for (const c of this.cameras.values()) for (const r of c.recorders.values()) await r.stop();
      };
      // a file waiting to be tried again is passed over without a look at the disk
      const next = this.firstToGo(periods);
      let disk = await statfs(this.recordingsDir);
      // a series of its own: refusals of the files past their days must not keep the guard from the room it needs
      const refusedByDays = pass.refused;
      Object.assign(pass, { inARow: 0, refused: false });
      for (let tries = 0; tries < 10_000 && !pass.refused;) {
        if (this.stopping) return;
        // a disk that says nothing of its size (no blocks) has no free share to keep: the quota alone decides. Read as
        // a share it was NaN, never enough, and the guard deleted up to 10 000 of the oldest files at every pass
        const freePct = freePercent(disk);
        const low = freePct !== undefined && freePct < s.minFreePercent;
        // Without a quota a healthy disk needs no scan of the size index.
        if (!low && !(s.quotaGB > 0)) break;
        if (deletableBytes === undefined) {
          deletableBytes = (await this.store.retentionBytes()) - stuckBytes - favorites.bytes;
          // Other writers and cleanups could change free space while the archive was being measured.
          disk = await statfs(this.recordingsDir);
          continue;
        }
        // the files without a row are on the archive disk too: in the quota, and the first to go. The video of the
        // favourites is in the quota as well (half of it at most), and does not go
        const overQuota = s.quotaGB > 0 && deletableBytes + favorites.bytes + this.orphanBytes > s.quotaGB * GB;
        if (!overQuota && !low) break;
        // For room alone, only what can make it: when all that can be deleted would not free the share (files that
        // cannot be deleted, or others', hold the disk), nothing is, and recording pauses once the disk is nearly full.
        // Deleting the whole archive did not reach the share either.
        if (!overQuota && (s.minFreePercent / 100) * disk.blocks * disk.bsize - disk.bavail * disk.bsize > deletableBytes + this.orphanBytes) {
          await pauseIfFull(freePct);
          break;
        }
        if (await this.deleteOldestOrphan(room)) {
          removed++;
          disk = await statfs(this.recordingsDir);
          continue;
        }
        if (this.stopping) return;
        const oldest = next.next().value;
        if (!oldest) {
          await pauseIfFull(freePct);
          break;
        }
        // already out of the quota and of what can be deleted
        if (this.waitsForRetry(oldest)) continue;
        if (favorites.keep(oldest)) {
          if (!this.undeletable.has(oldest.id)) deletableBytes -= oldest.bytes;
          continue;
        }
        const counted = !this.undeletable.has(oldest.id);
        tries++;
        const deleted = await this.deleteSegmentFile(oldest, pass);
        // one that stays leaves the quota and what can be deleted; the next oldest goes in its place
        if (counted) deletableBytes -= oldest.bytes;
        if (!deleted) continue;
        removed++;
        disk = await statfs(this.recordingsDir);
      }
      pass.refused ||= refusedByDays;
      if (room.count || room.failed) {
        const could = room.failed ? `; ${room.failed} could not be deleted, looked for again at the next look` : '';
        this.logger.log(`Retention: ${room.count} recorded file(s) without a row deleted first for room (${round2(room.bytes / GB)} GB)${could}`);
      }
      if (this.stopping) return;
      if (this.paused) {
        const freePct = freePercent(await statfs(this.recordingsDir));
        if (this.stopping) return;
        if (freePct !== undefined && freePct >= s.minFreePercent) {
          this.paused = false;
          this.pushSystemEvent({ type: 'storage', severity: 'success', message: 'Место на диске освободилось: запись возобновлена' });
          for (const c of this.cameras.values()) for (const r of c.recorders.values()) r.start();
          this.announceManual();
        }
      }

      if (guardOnly) {
        this.tellUndeletable(pass);
        return;
      }
      // a detection trace is drawn over the recording: the trace of an event older than its camera's oldest video left
      // has nothing to be drawn on (the guard and the quota delete video long before events go by their days: 969 MB of
      // traces a week older than the video on the bench, 2026-10-14). A camera with no video at all keeps them
      for (const [cameraId, oldestMs] of this.store.oldestVideo()) {
        const since = this.tracesClearedTo.get(cameraId) ?? 0;
        if (since === oldestMs) continue;
        for (let n = 0; n < TRACE_PRUNE_ROUNDS; n++) {
          // fewer than a portion: the camera is cleared up to its oldest video, the next pass reads from there on
          if (this.store.pruneTracesBefore(cameraId, oldestMs, TRACE_PRUNE_EVENTS, since) < TRACE_PRUNE_EVENTS) {
            if (this.tracesClearedTo.get(cameraId) !== oldestMs) {
              this.tracesClearedTo.set(cameraId, oldestMs);
              this.store.setMeta(TRACES_CLEARED_KEY, JSON.stringify(Object.fromEntries(this.tracesClearedTo)));
            }
            break;
          }
        }
      }

      // over the size set the traces of the oldest events go too, a portion a pass: they are most of the database (1.2
      // of 1.41 GB on the bench) and those of events whose video is still there were never cleared
      const capBytes = this.traceCapBytes();
      if (capBytes > 0) {
        let cleared = 0;
        for (let n = 0; n < TRACE_PRUNE_ROUNDS && this.store.usedBytes() > capBytes; n++) {
          const step = this.store.pruneOldestTraces(TRACE_PRUNE_EVENTS);
          cleared += step;
          if (!step) break;
        }
        if (cleared) this.logger.log(`The database is over ${capBytes / 1e9} GB: the traces of ${cleared} oldest events cleared`);
      }

      // the people of a moment are kept a shorter time, favourite events too: the event itself stays
      const personDays = this.personSearchDays();
      if (personDays > 0) this.people.deleteBefore(Date.now() - personDays * 86_400_000);

      // events and their thumbnails follow the same retention (favorites are kept), of the cameras with days of their own
      // apart
      const own = this.ownDays();
      await this.removeEvents(this.store.eventsBefore(Date.now() - s.retentionDays * 86_400_000, 1000, { except: [...own.keys()] }));
      for (const [id, days] of own) await this.removeEvents(this.store.eventsBefore(Date.now() - days * 86_400_000, 1000, { only: [id] }));
      if (removed) this.logger.debug(`Retention removed ${removed} segment(s)`);
    } catch (error) {
      this.logger.warn(`Retention failed: ${(error as Error).message}`);
      this.onStoreError(error);
    }
    this.tellUndeletable(pass);
    await this.removeEmptyExportDirs();
  }

  // ------------------------------------------------------------ detection trace

  /** Stored detection-trace ticks of an event, a page at a time (time order). */
  public async getEventTrace(eventId: string, offset = 0, limit = TRACE_PAGE): Promise<EventTrace> {
    await this.ready;
    const from = Math.max(0, Math.floor(Number(offset) || 0));
    const ticks = this.store.trace(eventId, from, Math.min(Math.max(Math.floor(Number(limit) || TRACE_PAGE), 1), 500)).map((t) => JSON.parse(t) as TraceTick);
    const result: EventTrace = { eventId, offset: from, total: this.store.traceCount(eventId), exact: true, ticks };
    const row = this.store.event(eventId);
    if (row) {
      try {
        result.config = JSON.parse(readFileSync(join(this.thumbDir(row.camera_id, eventId), 'trace-config.json'), 'utf8')) as EventTrace['config'];
      } catch {
        // recorded before the NVR kept the camera config: the UI uses the current zones
      }
    }
    return result;
  }

  /** Offset of the first trace tick at or after `tMs`. */
  public async getEventTraceOffset(eventId: string, tMs: number): Promise<number> {
    await this.ready;
    return this.store.traceOffset(eventId, Number(tMs) || 0);
  }

  // ---------------------------------------------------------------- features

  /** What this NVR supports beyond the basics; the UI hides the rest. */
  public async getNvrFeatures(): Promise<NvrFeatures> {
    return {
      episodes: true,
      exportQuality: true,
      manualRecording: true,
      personSearch: true,
      h264: true,
      eventLevels: true,
      placeVisits: true,
      archivePeriods: true,
      exportStamp: true,
      exportClips: true,
      lookalikes: true,
      peopleByFace: true,
    };
  }

  // ------------------------------------------------------------ people search

  /**
   * Where a person went, camera after camera, around a recorded moment: the moments `minutes` before and after whose
   * people look like them, joined into stays per camera in time order (people.ts routeOf). A moment of several people
   * follows them all, `trackId` one of them. For admins, as the people search: the page and the assistant ask.
   */
  public async personRoute(
    query: { eventId: string; segment?: number; trackId?: number },
    opts: { minutes?: number; minScore?: number; precision?: number } = {},
  ): Promise<PersonRouteResult> {
    await this.ready;
    const minutes = Math.round(Number(opts.minutes) || PERSON_ROUTE_WINDOW_MS / 60_000);
    const windowMs = Math.min(Math.max(minutes, 1) * 60_000, PERSON_ROUTE_MAX_MS);
    const [low, high] = PERSON_SCORE_BAND;
    const middle = (low + high) / 2;
    // the precision as the page's slider gives it (0 broader … 1 more precise), for those that do not know the band
    const precise = Number.isFinite(opts.precision) ? low + Math.min(1, Math.max(0, Number(opts.precision))) * (high - low) : middle;
    const minScore = Math.max(low, Number.isFinite(opts.minScore) ? Number(opts.minScore) : precise);
    // the hops move with the precision asked as much as the stays' floor: «точнее» made only the stays stricter
    const setting = this.routeSetting;
    // a threshold of its own, under the stays' one asked: re-ID across cameras is weak (on the bench 8 % of the hop windows
    // pass 0.6, 53 % pass 0.35), and a moment over the stays' one is a stay already, over the whole window
    const hopScore = Math.round(Math.min(0.95, Math.max(PERSON_HOP_SCORE_MIN, setting.hopScore + minScore - middle)) * 1000) / 1000;
    const hop = { score: hopScore, ms: setting.hopMs, count: setting.hops };
    const none = (reason: SimilarReason): PersonRouteResult => ({
      mode: 'none',
      reason,
      visits: [],
      events: [],
      windowMs,
      minScore,
      hopScore,
      scoreBand: PERSON_SCORE_BAND,
      camerasWithPeople: [],
      indexedSince: this.people.oldest(),
    });
    if (typeof query?.eventId !== 'string' || !query.eventId) return none('unsupported');
    const row = this.store.event(query.eventId);
    if (!row) return none('no-vectors');
    // the first segment with people when none is named: the assistant knows events, not their segments
    const trackId = query.trackId === undefined ? undefined : Math.trunc(Number(query.trackId));
    const segments = query.segment === undefined ? this.people.segmentsOf(query.eventId) : [Math.trunc(Number(query.segment))];
    // one person named: the segment they are in, not the first of the event, which had others («no such person» was said)
    const segment = segments.find((seg) => trackId === undefined || this.people.vectors(query.eventId, seg, trackId).length) ?? segments[0];
    if (segment === undefined || !Number.isFinite(segment)) return none('no-vectors');
    const queries = this.people.vectors(query.eventId, segment, trackId);
    if (!queries.length) return none('no-vectors');
    const event = JSON.parse(row.data) as RecordedEvent;
    const time = event.segments?.[segment]?.firstSeen ?? row.start_ms;
    const window = { fromMs: time - windowMs, toMs: time + windowMs };
    const hits = await this.people.search(queries, { ...window, exclude: { eventId: query.eventId, seg: segment }, minScore, limit: PERSON_ROUTE_HITS });
    const origin = { eventId: query.eventId, cameraId: event.cameraId, seg: segment, trackId: queries[0].trackId, ts: time, score: 1 };
    const hops = await this.routeHops(origin, queries, hits, window, minScore, hop);
    const visits = routeOf(origin, [...hits, ...hops], PERSON_ROUTE_GAP_MS);
    const events = [...new Set(visits.map((visit) => visit.eventId))].flatMap((id) => {
      const stored = this.store.event(id);
      return stored ? [this.decorate(JSON.parse(stored.data) as RecordedEvent, stored.favorite === 1, true)] : [];
    });
    return {
      mode: 'person',
      origin: { eventId: query.eventId, segment, cameraId: event.cameraId, time, people: new Set(queries.map((q) => q.trackId)).size },
      visits,
      events,
      windowMs,
      minScore,
      hopScore,
      scoreBand: PERSON_SCORE_BAND,
      camerasWithPeople: this.people.camerasBetween(time - windowMs, time + windowMs),
      indexedSince: this.people.oldest(),
      ...(hits.length >= PERSON_ROUTE_HITS ? { capped: true } : {}),
    };
  }

  /**
   * The moments a route reaches by hops, beyond those alike to the asked person over the whole window: from the last
   * moment of a stay the best moment of another camera within minutes after it (`hop`: as set, moved by the precision), from the first one
   * the best before it; then that moment's stay on its camera, and on from its edge with the vectors seen there, where
   * the light and the angle are the next camera's. Across cameras re-ID is weak, but who appears in the next camera a
   * minute later narrows it to a few people. Each person of the moment asked is followed alone; a moment alike to the
   * asked one is walked through, a moment walked already by a chain as sure ends the chain.
   */
  private async routeHops(
    origin: PersonHit,
    queries: PersonVector[],
    matches: PersonHit[],
    window: { fromMs: number; toMs: number },
    minScore: number,
    hop: { score: number; ms: number; count: number },
  ): Promise<PersonHit[]> {
    const key = (moment: { eventId: string; seg: number }) => `${moment.eventId}/${moment.seg}`;
    const matched = new Map([[key(origin), 1], ...matches.map((moment) => [key(moment), moment.score] as const)]);
    const reached = new Map<string, PersonHit>();
    // the moments stepped on, by the surest chain to them: another person's chain may come surer and go on from there
    const walked = new Map([[key(origin), 1]]);
    const reach = (moment: PersonHit, score: number) => {
      const k = key(moment);
      const seen = reached.get(k);
      if (!matched.has(k) && (!seen || seen.score < score)) reached.set(k, { ...moment, score, hop: true });
    };
    for (const trackId of new Set(queries.map((q) => q.trackId))) {
      for (const forward of [true, false]) {
        let at: PersonHit = { ...origin, trackId };
        let vectors = queries.filter((q) => q.trackId === trackId);
        // the least cosine of the links so far
        let chain = 1;
        for (let hops = 0; ; hops++) {
          const stay = await this.stayOf(at, vectors, window, minScore);
          for (const moment of stay) reach(moment, moment === at ? chain : Math.min(chain, moment.score));
          if (hops >= hop.count) break;
          const edge = forward ? stay[stay.length - 1] : stay[0];
          const edgeVectors = edge === at ? vectors : this.people.vectors(edge.eventId, edge.seg, edge.trackId);
          const [next] = await this.people.search(edgeVectors, {
            fromMs: forward ? edge.ts : Math.max(window.fromMs, edge.ts - hop.ms),
            toMs: forward ? Math.min(window.toMs, edge.ts + hop.ms) : edge.ts,
            cameraIds: new Set([...this.cameras.keys()].filter((id) => id !== edge.cameraId)),
            minScore: hop.score,
            limit: 1,
          });
          if (!next) break;
          // a moment alike to the asked one is as sure as that, whatever the links to it
          chain = Math.max(matched.get(key(next)) ?? 0, Math.min(chain, next.score));
          if ((walked.get(key(next)) ?? -1) >= chain) break;
          walked.set(key(next), chain);
          vectors = this.people.vectors(next.eventId, next.seg, next.trackId);
          if (!vectors.length) break;
          at = next;
        }
      }
    }
    return [...reached.values()];
  }

  /** The stay of a moment on its camera: the moments alike to it there, in time order, each within the gap of the next. */
  private async stayOf(at: PersonHit, vectors: PersonVector[], window: { fromMs: number; toMs: number }, minScore: number): Promise<PersonHit[]> {
    const same = await this.people.search(vectors, { ...window, cameraIds: new Set([at.cameraId]), exclude: at, minScore, limit: 500 });
    const moments = [...same, at].sort((a, b) => a.ts - b.ts);
    let first = moments.indexOf(at);
    let last = first;
    while (first > 0 && moments[first].ts - moments[first - 1].ts <= PERSON_ROUTE_GAP_MS) first--;
    while (last < moments.length - 1 && moments[last + 1].ts - moments[last].ts <= PERSON_ROUTE_GAP_MS) last++;
    return moments.slice(first, last + 1);
  }

  /**
   * Moments whose people look like the asked one: a person of a recorded moment, one marked on a frame, a picture of
   * one, or a vector. Re-ID tells clothes and build, not who it is: the moments of the same face come first when their
   * face was seen, whatever they wore and whether the camera has re-ID or not. All that is filed is looked through unless
   * a time is asked for, the most alike first; by the clothes only cameras given «Идентификация людей» have people to find.
   */
  public async searchSimilarQuery(query: SimilarQuery, opts: SimilarOptions = {}): Promise<SimilarResult> {
    await this.ready;
    const run = this.similarChain.then(() => this.similarNow(query ?? {}, opts ?? {}));
    this.similarChain = run.catch(() => undefined);
    return run;
  }

  private async similarNow(query: SimilarQuery, opts: SimilarOptions): Promise<SimilarResult> {
    const label = typeof query.label === 'string' && query.label ? query.label : 'person';
    const none = (reason: SimilarReason): SimilarResult => ({
      mode: 'none',
      label,
      matches: [],
      events: [],
      reason,
      indexedSince: this.people.oldest(),
      scoreBand: PERSON_SCORE_BAND,
    });
    if (label !== 'person') return this.similarLooks(label, query, opts, none);

    let queries: { model: string; vec: Float32Array; trackId?: number }[];
    let origin: SimilarResult['origin'];
    let exclude: { eventId: string; seg: number } | undefined;
    let known: KnownFaces | undefined;
    if (query.event && typeof query.event.eventId === 'string') {
      const seg = Math.trunc(Number(query.event.segment)) || 0;
      const trackId = query.event.trackId === undefined ? undefined : Math.trunc(Number(query.event.trackId));
      queries = this.people.vectors(query.event.eventId, seg, trackId);
      known = await this.knownFaces(query.event.eventId, trackId, seg);
      if (!queries.length && !known) return none('no-vectors');
      exclude = { eventId: query.event.eventId, seg };
    } else if (query.image instanceof Uint8Array && query.image.length) {
      const marked = await this.markedPerson(query.marked);
      known = marked && (await this.knownFaces(marked.way.eventId, marked.way.trackId));
      if (marked?.vectors.length) {
        queries = marked.vectors;
        origin = marked.origin;
        exclude = { eventId: marked.origin!.eventId, seg: marked.origin!.segment };
      } else {
        // nobody filed at all: no camera describes people, and the picture's model would be called another one than theirs
        const embedded = !this.people.oldest()
          ? { reason: 'no-embedder' as const }
          : marked
            ? await this.embedMarked(marked.way, query.marked!.cameraId, query.image)
            : await this.embedPersonImage(query.image, query.marked ? 'marked' : 'scene');
        if ('reason' in embedded && !known) return none(embedded.reason);
        queries = 'reason' in embedded ? [] : [embedded];
      }
    } else if (Array.isArray(query.person) && query.person.length && typeof query.personModel === 'string' && query.personModel) {
      if (!this.people.hasModel(query.personModel)) return none('model-mismatch');
      queries = [{ model: query.personModel, vec: Float32Array.from(query.person.map(Number)) }];
    } else {
      return none('unsupported');
    }

    const { fromMs, toMs, cameraIds, limit, minScore } = similarScope(opts, PERSON_SCORE_BAND);
    const found = { indexedSince: this.people.oldest(), scoreBand: PERSON_SCORE_BAND, ...(origin ? { origin } : {}) };
    if (cameraIds?.size === 0) return { mode: 'person', label, matches: [], events: [], ...found };
    const filed = await this.people.countByCamera({ fromMs, toMs, cameraIds });
    const ever = await this.people.countByCamera({ cameraIds });
    const searched: SimilarSearched = {
      people: [...filed.values()].reduce((sum, n) => sum + n, 0),
      cameras: [...filed.keys()],
      without: [...(cameraIds ?? this.cameras.keys())].filter((id) => !ever.has(id)),
      ...(known ? { byFace: true as const } : {}),
    };
    // the filter and the faces thin the hits after the ranking: more are asked for, so a full page usually stays full
    const clothes = await this.people.searchLike(queries, { fromMs, toMs, cameraIds, exclude, minScore, limit: limit * 2 + 100 });
    // one person asked for: a moment whose face is somebody else's is not them, however alike the clothes
    const alone = known !== undefined && new Set([...known.tracks, ...queries.flatMap((q) => (q.trackId === undefined ? [] : [q.trackId]))]).size <= 1;
    const doubted: PersonHit[] = [];
    const dressed = (hit: PersonHit, event: RecordedEvent) => {
      const other = alone ? this.somebodyElse(known!, event, hit) : 'no';
      if (other === 'maybe') doubted.push({ ...hit, score: PERSON_SCORE_BAND[0] });
      return other === 'no' ? hit : undefined;
    };
    let doubtful = 0;
    const faced = (hit: FaceMomentHit, event: RecordedEvent) => {
      if (hit.eventId === known!.eventId) return undefined;
      const segment = event.segments?.[hit.seg];
      const face = segment?.attributes?.[hit.attr] as VectorFace | undefined;
      const ts = segment?.firstSeen ?? event.startTime;
      if (!face || ts < fromMs || ts > toMs) return undefined;
      // a name the recorder gave goes before the likeness of two pictures
      const named = known!.name !== undefined && this.isNamed(face.label);
      if (named ? face.label !== known!.name : hit.score < SAME_FACE) return undefined;
      // as sure as the scale goes
      return { trackId: face.parentTrackId, ts, score: Math.max(hit.score, PERSON_SCORE_BAND[1]) };
    };
    const moments = this.similarMoments(opts.filter ?? {});
    const byFace = known ? await moments.take(this.facesLike(known, { fromMs, toMs, cameraIds }, () => doubtful++ < NAMED_MOST), limit, 'face', faced) : [];
    // the faces go first and leave up to half of the page to who is surely dressed the same: who passes every day would
    // fill it with their face, and the cameras that saw them today from behind would not be there
    const sure = (PERSON_SCORE_BAND[0] + PERSON_SCORE_BAND[1]) / 2;
    const byClothes = await moments.take(clothes.filter((hit) => hit.score >= sure), Math.max(limit - byFace.length, Math.floor(limit / 2)), 'person', dressed);
    // the less sure ones and those whose face leaves a doubt take the places that are left, and none when asked for more
    for (const rest of [clothes.filter((hit) => hit.score < sure), ...(minScore > PERSON_SCORE_BAND[0] ? [] : [doubted])])
      byClothes.push(...(await moments.take(rest, limit - byFace.length - byClothes.length, 'person', rest === doubted ? (hit) => hit : dressed)));
    const matches = [...byFace.slice(0, limit - byClothes.length), ...byClothes];
    return { mode: 'person', label, matches, events: moments.events(matches), ...found, searched };
  }

  /** The moments of the same face, the most alike first; of those a name alone may tell, as many as `more` lets through. */
  private async *facesLike(known: KnownFaces, filter: IndexFilter, more: () => boolean): AsyncGenerator<FaceMomentHit> {
    for await (const hit of this.sameFace.alike(known.faces, known.name ? NAMED_FACE : SAME_FACE, filter)) {
      if (hit.score < SAME_FACE && !more()) return;
      yield hit;
    }
  }

  /** Whether a face's label is a person's name: one nobody matched is called «unknown». */
  private isNamed(label: string | undefined): label is string {
    return !!label && label !== 'unknown' && label !== 'face';
  }

  /**
   * The faces seen of who is asked for, with the pictures of the person when the recorder named them: of one track
   * anywhere in its event, or of everyone in a segment. Nothing when no face was seen.
   */
  private async knownFaces(eventId: string, trackId: number | undefined, seg?: number): Promise<KnownFaces | undefined> {
    const row = this.store.event(eventId);
    if (!row) return undefined;
    const faces: KnownFaces['faces'] = [];
    const tracks = new Set<number | undefined>();
    let name: string | undefined;
    ((JSON.parse(row.data) as RecordedEvent).segments ?? []).forEach((segment, index) => {
      if (trackId === undefined && seg !== undefined && seg !== index) return;
      ((segment.attributes ?? []) as VectorFace[]).forEach((face, attr) => {
        if (face?.type !== 'face' || (trackId !== undefined && face.parentTrackId !== trackId)) return;
        const filed = this.faces.sighting({ eventId, seg: index, attr });
        if (filed) faces.push(filed);
        tracks.add(face.parentTrackId);
        if (this.isNamed(face.label)) name = name === undefined || name === face.label ? face.label : '';
      });
    });
    // two names in what is asked for: two people, and the pictures of neither
    if (name) faces.push(...this.sameFace.ofPerson(name));
    return faces.length ? { eventId, faces, tracks, ...(name ? { name } : {}) } : undefined;
  }

  /**
   * Whether the person of a moment found by the clothes has a face that is another's. Two clear pictures this unlike
   * are of two people; of the pairs of moments of one person 4.4 % are as unlike, with a poor picture on one side: a
   * picture known to be poor says nothing, whichever side it is on, one filed before its quality was known leaves a doubt.
   */
  private somebodyElse(known: KnownFaces, event: RecordedEvent, hit: { seg: number; trackId?: number }): 'yes' | 'maybe' | 'no' {
    const seen = ((event.segments?.[hit.seg]?.attributes ?? []) as VectorFace[]).flatMap((face, attr) =>
      face?.type === 'face' && face.parentTrackId === hit.trackId ? [{ face, filed: this.faces.sighting({ eventId: event.id, seg: hit.seg, attr }) }] : [],
    );
    if (known.name && seen.some(({ face }) => this.isNamed(face.label))) return seen.some(({ face }) => face.label === known.name) ? 'no' : 'yes';
    const telling = (faces: (AskedFace | undefined)[]) => faces.filter((face) => face !== undefined && (face.quality === undefined || isClear(face))) as AskedFace[];
    const asked = telling(known.faces);
    const found = telling(seen.map(({ filed }) => filed));
    const likeness = FaceMoments.between(asked, found);
    if (likeness === undefined || likeness >= OTHER_FACE) return 'no';
    // unlike all pictures the user keeps of the person is as good as unlike a clear one
    return (known.name !== undefined || asked.some(isClear)) && found.some(isClear) ? 'yes' : 'maybe';
  }

  /**
   * Takes moments out of hits: those whose events pass the filter, each segment once, in the order given, and the events
   * of the moments shown. An event is a read of the disk, so the recorder goes on between them.
   */
  private similarMoments(filter: GetEventsOptions) {
    // null: read already and left out
    const events = new Map<string, { raw: RecordedEvent; shown: RecordedEvent } | null>();
    const taken = new Set<string>();
    const eventOf = (id: string) => {
      let event = events.get(id);
      if (event === undefined) {
        const row = this.store.event(id);
        const raw = row && inEventRange(row, filter) ? (JSON.parse(row.data) as RecordedEvent) : undefined;
        const shown = raw && matchesEvent(raw, filter) ? this.filteredEvent(raw, row!.favorite === 1, filter) : undefined;
        event = raw && shown ? { raw, shown } : null;
        events.set(id, event);
      }
      return event;
    };
    return {
      /** At most `limit` more. `subject` says who or what of the event the hit is, nothing when it is not the asked one. */
      take: async <T extends { eventId: string; cameraId: string; seg: number; score: number }>(
        hits: Iterable<T> | AsyncIterable<T>,
        limit: number,
        kind: NonNullable<SimilarMatch['kind']>,
        subject: (hit: T, event: RecordedEvent) => { trackId?: number; ts: number; score: number } | undefined,
      ): Promise<SimilarMatch[]> => {
        const matches: SimilarMatch[] = [];
        let began = performance.now();
        if (limit > 0)
          for await (const hit of hits) {
            if (performance.now() - began >= PORTION_MS) {
              await new Promise((resolve) => setImmediate(resolve));
              began = performance.now();
            }
            const key = `${hit.eventId}/${hit.seg}`;
            const event = taken.has(key) ? null : eventOf(hit.eventId);
            const one = event && subject(hit, event.raw);
            if (!one) continue;
            taken.add(key);
            const trackId = one.trackId === undefined ? {} : { trackId: one.trackId };
            matches.push({ eventId: hit.eventId, cameraId: hit.cameraId, segment: hit.seg, ...trackId, time: one.ts, score: one.score, kind });
            if (matches.length === limit) break;
          }
        return matches;
      },
      events: (matches: SimilarMatch[]): RecordedEvent[] => {
        const matched = new Set(matches.map((match) => match.eventId));
        return [...events].flatMap(([id, event]) => (event && matched.has(id) ? [event.shown] : []));
      },
    };
  }

  /**
   * Moments with an object that looks like the asked one: a vehicle, an animal, a class of a module. By the pictures the
   * search by description files (CLIP), so on cameras with that search and from when they have it; a look is a kind and
   * a colour, not a number plate. People are asked for by re-ID, which knows them better.
   */
  private async similarLooks(label: string, query: SimilarQuery, opts: SimilarOptions, none: (reason: SimilarReason) => SimilarResult): Promise<SimilarResult> {
    // these have a search of their own (faces.ts, the plate filter)
    if (label === 'face' || label === 'license_plate') return none('unsupported');
    let queries: { model: string; vec: Float32Array }[] = [];
    let origin: SimilarResult['origin'];
    let exclude: { eventId: string; seg: number } | undefined;
    if (query.event && typeof query.event.eventId === 'string') {
      const { eventId } = query.event;
      const seg = Math.trunc(Number(query.event.segment)) || 0;
      const trackId = query.event.trackId === undefined ? undefined : Math.trunc(Number(query.event.trackId));
      queries = this.filedLooks(eventId, label, trackId).filter((look) => look.seg === seg);
      if (!queries.length) return none('no-vectors');
      exclude = { eventId, seg };
    } else if (query.image instanceof Uint8Array && query.image.length) {
      const marked = await this.markedObject(query.marked, label);
      const looks = marked ? this.filedLooks(marked.eventId, label, marked.trackId, true) : [];
      if (marked && looks.length) {
        queries = looks;
        origin = { eventId: marked.eventId, segment: looks[0].seg, trackId: marked.trackId, ...(marked.plate ? { name: marked.plate } : {}) };
        exclude = { eventId: marked.eventId, seg: looks[0].seg };
      } else {
        const embedded = await this.embedLook((marked && (await this.pictureOfTrack(marked, query.marked!.cameraId))) ?? query.image);
        if ('reason' in embedded) return none(embedded.reason);
        queries = [embedded];
      }
    } else {
      return none('unsupported');
    }

    const scoreBand = lookBand(queries[0].model, label);
    const { fromMs, toMs, cameraIds, limit, minScore } = similarScope(opts, scoreBand);
    const found = { scoreBand, ...(origin ? { origin } : {}) };
    if (cameraIds?.size === 0) return { mode: 'look', label, matches: [], events: [], ...found };
    const hits = (await this.semantic.alike(queries, minScore, { fromMs, toMs, cameraIds })).filter(
      (hit) => hit.eventId !== exclude?.eventId || hit.seg !== exclude.seg,
    );
    const subject = (hit: LookHit, event: RecordedEvent) => {
      const segment = event.segments?.[hit.seg];
      const object = objectOf(segment, segment?.attributes?.[hit.attr]);
      return object.label === label ? { trackId: object.trackId, ts: hit.ts, score: hit.score } : undefined;
    };
    const moments = this.similarMoments(opts.filter ?? {});
    const matches = await moments.take(hits, limit, 'look', subject);
    return { mode: 'look', label, matches, events: moments.events(matches), ...found };
  }

  /**
   * The pictures filed of the objects of a class in an event. One track asked for: its own; `only`: nothing of another
   * when it has none, else the only object of the class there (its track may have got another number since).
   */
  private filedLooks(eventId: string, label: string, trackId?: number, only = false): { seg: number; model: string; vec: Float32Array }[] {
    const row = this.store.event(eventId);
    if (!row) return [];
    const { segments = [] } = JSON.parse(row.data) as RecordedEvent;
    const looks = this.semantic.looksOf(eventId).flatMap((look) => {
      const object = objectOf(segments[look.seg], segments[look.seg]?.attributes?.[look.attr]);
      return object.label === label ? [{ ...look, trackId: object.trackId }] : [];
    });
    if (trackId === undefined) return looks;
    const own = looks.filter((look) => look.trackId === trackId);
    return own.length || only || looks.length > 1 ? own : looks;
  }

  /** The object of a class the camera tracked at a mark; nothing when it saw something else there, or nothing. */
  private async markedObject(marked: SimilarQuery['marked'], label: string): Promise<TrackThere | undefined> {
    const area = boxOf(marked?.area);
    if (!marked || !area || typeof marked.cameraId !== 'string' || !Number.isFinite(marked.atMs)) return undefined;
    const way = await this.trackAt(marked.cameraId, Math.round(marked.atMs), insidePicture(area));
    return way?.label === label ? way : undefined;
  }

  /**
   * The vector of a picture of an object, by the first plugin of the search by description whose model has filed any.
   * Made square with gray as the core does before it files one: the plugins cut the ends off a wide picture otherwise.
   */
  private async embedLook(image: Uint8Array): Promise<{ model: string; vec: Float32Array } | { reason: SimilarReason }> {
    const encoders = await this.pluginProxies<ClipEncoder>('ClipDetection');
    const square = encoders.length ? await squareOf(this.ffmpegPath, image).catch(() => undefined) : undefined;
    let otherModel = false;
    for (const encoder of square ? encoders : []) {
      try {
        const [result] = (await withTimeout(encoder.embedImages!([square!]), PERSON_EMBED_TIMEOUT_MS)) ?? [];
        const vector = result?.embeddings?.[0]?.embedding;
        if (!vector?.length || !result?.embeddingModel) continue;
        if (await this.semantic.hasModel(result.embeddingModel)) return { model: result.embeddingModel, vec: Float32Array.from(vector) };
        otherModel = true;
      } catch (error) {
        this.logger.warn(`Look-alikes, picture: ${(error as Error).message}`);
      }
    }
    return { reason: otherModel ? 'model-mismatch' : 'no-embedder' };
  }

  /**
   * Whom a person marked on a frame: the one tracked there, with what was filed of them in that event (none for one too
   * small or cut by the side of the picture). A tap on somebody's jacket outlines the jacket, a box drawn by hand has the
   * neighbours in it: the camera's own box and vectors are better than what was cut out.
   */
  private async markedPerson(marked: SimilarQuery['marked']): Promise<{ way: TrackThere; origin?: SimilarResult['origin']; vectors: PersonVector[] } | undefined> {
    const area = boxOf(marked?.area);
    if (!marked || !area || typeof marked.cameraId !== 'string' || !Number.isFinite(marked.atMs)) return undefined;
    const way = await this.trackAt(marked.cameraId, Math.round(marked.atMs), insidePicture(area));
    if (way?.label !== 'person') return undefined;
    const filed = this.people.segmentsOf(way.eventId).flatMap((segment) => {
      const vectors = this.people.vectors(way.eventId, segment, way.trackId);
      return vectors.length ? [{ segment, vectors }] : [];
    });
    if (!filed.length) return { way, vectors: [] };
    const row = this.store.event(way.eventId);
    const segments = row ? ((JSON.parse(row.data) as RecordedEvent).segments ?? []) : [];
    // the segment of the marked moment: the last one with them that had begun by then
    const begun = filed.filter(({ segment }) => (segments[segment]?.firstSeen ?? 0) <= way.atMs);
    const { segment } = begun[begun.length - 1] ?? filed[0];
    return {
      way,
      origin: { eventId: way.eventId, segment, trackId: way.trackId, ...(way.name ? { name: way.name } : {}) },
      vectors: filed.flatMap(({ vectors }) => vectors),
    };
  }

  /** One tracked but not filed: cut out of the recording by the camera's own box, as marked when there is no recording. */
  private async embedMarked(way: TrackThere, cameraId: string, image: Uint8Array): Promise<{ model: string; vec: Float32Array } | { reason: SimilarReason }> {
    const picture = await this.pictureOfTrack(way, cameraId);
    return picture ? this.embedPersonImage(picture, 'tight') : this.embedPersonImage(image, 'marked');
  }

  /** What was tracked at a mark, cut out of the recording by the camera's own box; nothing when that is not recorded. */
  private pictureOfTrack(way: TrackThere, cameraId: string): Promise<Uint8Array | undefined> {
    return this.recordedPicture(cameraId, this.roleAt(cameraId, way.atMs * 1000), way.atMs, way.box, undefined, this.privacyMask(cameraId)).catch((error: Error) => {
      this.logger.warn(`Look-alikes, the marked moment of ${cameraId}: ${error.message}`);
      return undefined;
    });
  }

  /**
   * The vector of a picture of one person, by the first PersonEmbedding plugin whose model has stored people. A picture of
   * a scene is cut to its biggest person by the plugin; one marked by hand too, but it is of a person even when the
   * detector finds nobody in it (measured: in 16 % of tight pictures of people, in 34 % of their jackets); one cut by the
   * camera's own box is taken as it is, as the server takes them.
   */
  private async embedPersonImage(image: Uint8Array, cut: 'scene' | 'marked' | 'tight'): Promise<{ model: string; vec: Float32Array } | { reason: SimilarReason }> {
    const embedders = await this.pluginProxies<PersonEmbedder>('PersonEmbedding');
    let answered = false;
    let otherModel = false;
    for (const embedder of embedders) {
      try {
        // the first call may download the model
        const embed = async (config?: Record<string, unknown>) => (await withTimeout(embedder.embedPersonImages([image], config), PERSON_EMBED_TIMEOUT_MS))[0];
        let result = cut === 'tight' ? undefined : await embed({ find: 'person' });
        if (cut === 'tight' || (cut === 'marked' && result && !result.embedding?.length)) result = await embed();
        if (!result) continue;
        answered = true;
        if (!Array.isArray(result.embedding) || !result.embedding.length || !result.embeddingModel) continue;
        if (!this.people.hasModel(result.embeddingModel)) {
          otherModel = true;
          continue;
        }
        return { model: result.embeddingModel, vec: Float32Array.from(result.embedding) };
      } catch (error) {
        this.logger.warn(`People search, picture: ${(error as Error).message}`);
      }
    }
    return { reason: otherModel ? 'model-mismatch' : answered ? 'no-person' : 'no-embedder' };
  }

  private personSearchDays(): number {
    const days = Number(this.storage.values.personSearchDays ?? PERSON_SEARCH_DAYS);
    return Number.isFinite(days) && days >= 0 ? Math.trunc(days) : PERSON_SEARCH_DAYS;
  }

  // -------------------------------------------------------- manual recording

  /**
   * Starts recording a camera by hand, or extends a running manual recording, for `minutes` (default 5, at most
   * 120). A «Постоянно» camera already records: nothing changes and the answer says it is not a manual recording.
   */
  public async nvrStartRecording(cameraId: string, minutes?: number): Promise<ManualRecording> {
    await this.ready;
    const managed = this.cameras.get(cameraId);
    if (!managed) throw new Error('This camera is not recorded by VION NVR');
    if (!managed.recorders.size) throw new Error(managed.overLimit ? 'No free recording slot in the plan' : 'Recording is off for this camera');
    // the disk guard stopped every recorder: a manual window would be answered as active and write nothing
    if (this.paused) throw new Error('Recording is paused: not enough free disk space');
    if (effectiveMode(managed.device.recordingSettings?.mode) === 'continuous') return { cameraId, active: false };

    const span = Math.min(Math.max(Math.round(Number(minutes) || MANUAL_DEFAULT_MIN), 1), MANUAL_MAX_MIN);
    const untilMs = Date.now() + span * 60_000;
    const previous = this.manual.get(cameraId);
    if (previous) clearTimeout(previous.timer);
    const timer = setTimeout(() => this.endManual(cameraId), untilMs - Date.now());
    timer.unref?.();
    this.manual.set(cameraId, { startedAt: previous?.startedAt ?? Date.now(), untilMs, timer });
    for (const rec of managed.recorders.values()) rec.setManual(untilMs * 1000);
    const state = this.manualState(cameraId);
    for (const cb of this.manualListeners) this.safeCall(this.manualListeners, cb, state);
    return state;
  }

  public async nvrStopRecording(cameraId: string): Promise<ManualRecording> {
    await this.ready;
    this.endManual(cameraId);
    return this.manualState(cameraId);
  }

  public async getManualRecording(cameraId: string): Promise<ManualRecording> {
    await this.ready;
    return this.manualState(cameraId);
  }

  public async onManualRecording(callback: (state: ManualRecording) => void): Promise<Unsubscribe> {
    return this.subscribe(this.manualListeners, callback);
  }

  /**
   * While the disk guard has paused recording a manual recording writes nothing: it is reported as not active, with
   * the reason and the times it keeps. Its window stays on the recorders, so it goes on when there is room again
   * before its time is up (the timer that ends it runs through the pause).
   */
  private manualState(cameraId: string): ManualRecording {
    const m = this.manual.get(cameraId);
    if (!m) return { cameraId, active: false };
    const times = { startedAt: m.startedAt, untilMs: m.untilMs };
    return this.paused ? { cameraId, active: false, ...times, reason: 'paused' } : { cameraId, active: true, ...times };
  }

  /** The disk guard pausing or resuming changes the state of every manual recording at once: the listeners hear each. */
  private announceManual(): void {
    for (const cameraId of this.manual.keys()) {
      const state = this.manualState(cameraId);
      for (const cb of this.manualListeners) this.safeCall(this.manualListeners, cb, state);
    }
  }

  /** Ends a manual recording (stop, time up, camera gone); what detections asked for keeps recording. */
  private endManual(cameraId: string): void {
    const m = this.manual.get(cameraId);
    if (!m) return;
    clearTimeout(m.timer);
    this.manual.delete(cameraId);
    for (const rec of this.cameras.get(cameraId)?.recorders.values() ?? []) rec.setManual(0);
    const state = this.manualState(cameraId);
    for (const cb of this.manualListeners) this.safeCall(this.manualListeners, cb, state);
  }

  // ---------------------------------------------------------------- episodes

  public async getEpisodes(
    opts: { startMs?: number; endMs?: number; limit?: number; favoritesOnly?: boolean } = {},
  ): Promise<{ episodes: RecordedEpisode[]; hasMore: boolean }> {
    await this.ready;
    return this.episodes.list(opts ?? {});
  }

  /** One episode by its id, as getEpisodes lists it: a link to an episode older than the newest page opens it too. */
  public async getEpisode(episodeId: string): Promise<RecordedEpisode | undefined> {
    await this.ready;
    return typeof episodeId === 'string' ? this.episodes.get(episodeId) : undefined;
  }

  /** The pictures of up to four of the episode's events, cameras first, in one JPEG; cached until the members change. */
  public async getEpisodeMosaic(episodeId: string): Promise<Uint8Array | undefined> {
    await this.ready;
    const episode = this.episodes.get(episodeId);
    if (!episode) return undefined;
    const members = [...new Map(episode.members.map((m) => [m.cameraId, m])).values(), ...episode.members].filter(
      (m, i, all) => all.findIndex((x) => x.eventId === m.eventId) === i,
    );
    const key = members
      .slice(0, 4)
      .map((m) => m.eventId)
      .join('|');
    const dir = join(this.dataDir, 'episodes', episodeId);
    try {
      if ((await readFile(join(dir, 'mosaic.key'), 'utf8')) === key) return new Uint8Array(await readFile(join(dir, 'mosaic.jpg')));
    } catch {
      // not made yet, or the members changed since
    }
    const pictures: Uint8Array[] = [];
    for (const member of members) {
      if (pictures.length === 4) break;
      const picture = await this.memberPicture(member.eventId);
      if (picture) pictures.push(picture);
    }
    if (!pictures.length) return undefined;
    try {
      const jpeg = await mosaic(this.ffmpegPath, pictures);
      if (this.stopping || !this.store.episode(episodeId)) return undefined;
      mkdirSync(dir, { recursive: true });
      await writeFile(join(dir, 'mosaic.jpg'), jpeg);
      await writeFile(join(dir, 'mosaic.key'), key);
      return jpeg;
    } catch (error) {
      // a card still gets a picture when ffmpeg cannot compose one
      this.logger.warn(`Episode mosaic: ${(error as Error).message}`);
      return pictures[0];
    }
  }

  public async getEpisodeTrace(episodeId: string): Promise<EpisodeTrace | null> {
    await this.ready;
    return this.episodes.trace(episodeId);
  }

  /** The picture of every event of the episode, in its order, with the camera and the time into the visit. */
  public async getEpisodeTraceImages(episodeId: string): Promise<{ note: string; data?: Uint8Array }[]> {
    await this.ready;
    const trace = this.episodes.trace(episodeId);
    const episode = this.episodes.get(episodeId);
    if (!trace || !episode) return [];
    return Promise.all(episode.members.map(async (member, i) => ({ note: trace.images[i]?.note ?? member.cameraId, data: await this.memberPicture(member.eventId) })));
  }

  public async setEpisodeFavorite(episodeId: string, favorite: boolean): Promise<void> {
    await this.ready;
    const episode = this.episodes.setFavorite(episodeId, favorite === true);
    if (!episode || this.store.episode(episodeId)?.favorite !== (favorite ? 1 : 0)) throw new Error('Episode favorite was not saved');
    // other open views learn it the way they learn any episode change
    const row = this.store.event(episode.members[0]?.eventId ?? '');
    if (row) {
      const data = this.decorate(JSON.parse(row.data) as RecordedEvent, row.favorite === 1);
      for (const cb of this.detectionListeners) this.safeCall(this.detectionListeners, cb, { type: 'episode', data, episode });
    }
  }

  /** The episode's recordings in the player's order: one MP4, or a ZIP with one MP4 per camera block. */
  public async nvrExportEpisode(episodeId: string, options: { timeZone?: string } = {}): Promise<{ url: string; filename: string }> {
    await this.ready;
    const zone = this.zoneFormat(options?.timeZone);
    const episode = this.episodes.get(episodeId);
    if (!episode) throw new Error('Episode not found');
    const told = (episode.blocks ?? []).filter((b) => !b.secondAngle && b.endMs > b.startMs);
    const blocks = told.length ? told : episode.members.map((m) => ({ cameraId: m.cameraId, startMs: m.firstSeen, endMs: m.lastSeen }));
    return this.exportFiles(
      blocks.map((block) => ({ cameraId: block.cameraId, startUs: (block.startMs - EPISODE_HEAD_MS) * 1000, endUs: (block.endMs + EPISODE_TAIL_MS) * 1000 })),
      { zone, numbered: true, zipName: `vion-episode_${fileStamp(episode.startTime * 1000, zone)}.zip`, nothing: 'No recordings for this episode' },
    );
  }

  private async memberPicture(eventId: string): Promise<Uint8Array | undefined> {
    const row = this.store.event(eventId);
    if (!row) return undefined;
    try {
      return await this.scenePicture(row.camera_id, eventId);
    } catch {
      return undefined;
    }
  }

  /** The scene of an event alone, without the dozens of other pictures in its folder. */
  private async scenePicture(cameraId: string, eventId: string): Promise<Uint8Array | undefined> {
    return readPicture(join(this.thumbDir(cameraId, eventId), 'event.jpg'));
  }

  // ------------------------------------------------------ indexing (CLIP, faces)

  /** Files the event's CLIP vectors and face vectors; unmatched faces go to the unknown list. */
  private indexEvent(event: RecordedEvent, att?: EventAttachments): void {
    try {
      this.semantic.ingest(event);
    } catch (error) {
      this.logger.warn(`Semantic index: ${(error as Error).message}`);
    }
    try {
      this.people.ingest(event);
    } catch (error) {
      this.logger.warn(`People index: ${(error as Error).message}`);
    }
    const current = event.segmentIndex ?? Math.max(0, event.segments.length - 1);
    event.segments.forEach((segment, seg) => {
      (segment.attributes ?? []).forEach((raw, attr) => {
        const a = raw as FaceAttribute;
        if (a.type !== 'face' || !a.embedding?.length || !a.embeddingModel) return;
        try {
          const sighting = { eventId: event.id, seg, attr };
          const { quality, from, to } = a.passage ?? {};
          if (!this.faces.recordSighting(sighting, a.embeddingModel, a.embedding, a.confidence, quality, segment.firstSeen ?? event.startTime)) return;
          if (a.label && a.label !== 'unknown') {
            // The first crop can arrive before the track settles. Retire only that pending slot.
            this.faces.deleteUnknownAt([sighting]);
            return;
          }
          const crop = seg === current ? this.cropAt(att, attr) : undefined;
          this.faces.addUnknown({
            cameraId: event.cameraId,
            eventId: event.id,
            seg,
            attr,
            ts: (segment as { firstSeen?: number }).firstSeen ?? event.startTime,
            model: a.embeddingModel,
            embedding: a.embedding,
            confidence: a.confidence,
            quality,
            seen: Number.isFinite(from) && Number.isFinite(to) ? [from!, to!] : undefined,
            jpeg: crop ?? this.readAttributeCrop(event.cameraId, event.id, `${seg}:face.${attr}`),
          });
        } catch (error) {
          this.logger.warn(`Face index: ${(error as Error).message}`);
        }
      });
    });
  }

  private cropAt(att: EventAttachments | undefined, index: number): Uint8Array | undefined {
    const crops = att?.attributes;
    const data = Array.isArray(crops) ? crops[index] : undefined;
    return data instanceof Uint8Array && data.length ? data : undefined;
  }

  private readAttributeCrop(cameraId: string, eventId: string, key: string): Uint8Array | undefined {
    try {
      return new Uint8Array(readFileSync(join(this.thumbDir(cameraId, eventId), `attr-${encodeURIComponent(key)}.jpg`)));
    } catch {
      return undefined;
    }
  }

  /** No asynchronous work inside the transaction. Only publish deletions that actually committed. */
  private removeEvents(rows: EventRow[]): Promise<void> {
    if (rows.length) {
      const ids = rows.map((row) => row.id);
      const afterCommit: (() => void)[] = [];
      const db = this.store.sql;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const row of rows) {
          this.store.deleteEvent(row.id);
          this.store.queueCleanup('event', row.id, row.camera_id);
        }
        this.semantic.deleteEvents(ids, afterCommit);
        this.people.deleteEvents(ids, afterCommit);
        afterCommit.push(this.sameFace.dropping(ids));
        this.faces.deleteForEvents(ids, (id) => this.store.queueCleanup('face', id));
        this.describer.deleteEvents(ids);
        for (const id of this.episodes.forgetEvents(ids, afterCommit)) this.store.queueCleanup('episode', id);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      for (const apply of afterCommit) apply();
      for (const cb of this.deletedListeners) this.safeCall(this.deletedListeners, cb, ids);
    }
    // Even an empty pass retries previous failures. Serialise manual and scheduled passes.
    this.cleanup = this.cleanup.then(() => this.drainCleanup()).catch((error: Error) => {
      this.logger.warn(`File cleanup deferred: ${error.message}`);
    });
    return this.cleanup;
  }

  private async drainCleanup(): Promise<void> {
    let after = 0;
    let failed = 0;
    let reason = '';
    while (!this.stopping) {
      const batch = this.store.pendingCleanup(after);
      if (!batch.length) break;
      for (const { seq, kind, item_id: id, camera_id: camera } of batch) {
        if (this.stopping) return;
        after = seq;
        try {
          if (kind === 'event' && camera && id) {
            if (!this.store.event(id)) await rm(this.thumbDir(camera, id), { recursive: true, force: true });
          } else if (kind === 'episode' && /^[\w-]+$/.test(id)) {
            if (!this.store.episode(id)) await rm(join(this.dataDir, 'episodes', id), { recursive: true, force: true });
          } else if (kind === 'face' && id) {
            await rm(this.faces.unknownPath(id), { force: true });
          } else throw new Error('Invalid cleanup item');
          this.store.finishCleanup(seq);
        } catch (error) {
          failed++;
          reason = (error as Error).message;
        }
      }
    }
    if (failed) this.logger.warn(`File cleanup deferred for ${failed} item(s), will retry: ${reason}`);
  }

  /** RPC proxies of the plugins implementing an interface (CLIP, face embedding), cached per plugin. */
  private async pluginProxies<T>(iface: string, anew = false): Promise<T[]> {
    return (await this.pluginProxyEntries<T>(iface, anew)).map((entry) => entry.proxy);
  }

  /** The same with the package of each plugin. */
  private async pluginProxyEntries<T>(iface: string, anew = false): Promise<{ name?: string; proxy: T }[]> {
    const rpc = (this.api as unknown as { proxy?: { createProxy<P>(namespace: string): P } }).proxy;
    if (!rpc) return [];
    const infos = await this.api.coreManager.getPluginsByInterface(iface as never);
    if (iface === 'ClipDetection') this.noteClipEngines(infos);
    return infos.map((info) => {
      const key = `${iface}:${info.id}`;
      let proxy = anew ? undefined : (this.proxies.get(key) as T | undefined);
      if (!proxy) {
        proxy = rpc.createProxy<T>(`plugin.${info.id}.child.rpc`);
        this.proxies.set(key, proxy);
      }
      return { name: (info as { name?: string }).name, proxy };
    });
  }

  /** The query's vectors from each CLIP plugin; `language` is the platform's, the query may be in it. */
  private async textEmbeddings(text: string, language?: string): Promise<TextEmbedding[]> {
    const out: TextEmbedding[] = [];
    // asked beside the plugins: what happens in the recording (actions.ts), with the pictures' models or without any
    const happening = this.actions.phrase(text, language);
    for (const encoder of await this.pluginProxies<ClipEncoder>('ClipDetection')) {
      try {
        const many = await withTimeout(encoder.getTextEmbeddings!(text, ...(language ? [{ language }] : [])));
        if (Array.isArray(many) && many.length) {
          out.push(...many);
          continue;
        }
      } catch {
        // older plugins only serve one model
      }
      try {
        const one = await withTimeout(encoder.getTextEmbedding(text));
        if (one?.embedding?.length) out.push(one);
      } catch (error) {
        this.logger.warn(`CLIP text embedding failed: ${(error as Error).message}`);
      }
    }
    const phrase = await happening;
    return phrase ? [...out, phrase] : out;
  }

  /** Relabels one face attribute of a stored event and tells the UI. */
  private relabelFace(s: FaceSighting, name: string): boolean {
    const row = this.store.event(s.eventId);
    if (!row) return false;
    const event = JSON.parse(row.data) as RecordedEvent;
    const attribute = event.segments?.[s.seg]?.attributes?.[s.attr] as FaceAttribute | undefined;
    if (attribute?.type !== 'face') return false;
    attribute.label = name;
    this.store.upsertEvent(event);
    const data = this.decorate(event, row.favorite === 1, true);
    for (const cb of this.detectionListeners) this.safeCall(this.detectionListeners, cb, { type: 'update', data });
    // a name is an identity: an open episode may now read «Иван: …» or take this event in
    this.offerToEpisodes(data);
    return true;
  }

  // ------------------------------------------------------------ assistant tools

  public assistantTools(): AssistantToolSpec[] {
    return ASSISTANT_TOOLS;
  }

  public async callAssistantTool(name: string, input: Record<string, unknown>, ctx: AssistantToolContext): Promise<AssistantToolResult> {
    await this.ready;
    const analysis = name === 'smart_recap' || name === 'unusual_events' || name === 'video_synopsis';
    if (analysis && this.analyzingArchive) return { error: 'Another archive analysis is running. Please try again later.' };
    if (analysis) this.analyzingArchive = true;
    try {
      return await callAssistantTool(this.assistantHost(), name, input ?? {}, ctx);
    } finally {
      if (analysis) this.analyzingArchive = false;
    }
  }

  private async checkWatchedObjects(now = Date.now()): Promise<void> {
    if (this.stopping || this.paused || this.reviewing || this.analyzingArchive || this.exporting.size || this.checkingWatch) return;
    this.checkingWatch = true;
    try {
      const keys = this.store.sql.prepare('SELECT key FROM meta WHERE key GLOB \'object-memory.v1.*\' AND instr(value,\'"watch":{\') > 0').all();
      if (keys.length) await checkWatch(this.assistantHost(), keys.map((row) => String(row.key)), now, () => !this.stopping);
    } catch {
      if (!this.stopping) this.logger.warn('Object memory check failed');
    } finally {
      this.checkingWatch = false;
    }
  }

  private dailyRecaps(): DailyRecaps {
    return (this.dailyReports ??= new DailyRecaps({
      root: join(this.dataDir, 'exports'),
      store: this.store,
      cameras: () => [...this.cameras.values()].map(({ device }) => ({ id: device.id, name: device.name })),
      mask: (id) => this.privacyMask(id),
      busy: () => this.stopping || this.paused || this.analyzingArchive || this.reviewing || !!this.exporting.size,
      warn: (message) => this.logger.warn(message),
      download: (filePath, filename, ttlMs) => this.api.downloadManager.createDownload({ filePath, filename, mimeType: 'video/mp4', ttlMs, cleanup: 'never' }),
      render: async (query, seconds, path, current) => {
        if (this.stopping || this.analyzingArchive) return 'busy';
        this.analyzingArchive = true;
        try {
          const host = this.assistantHost();
          const { profiles, matches } = await host.review!(query);
          if (!current() || this.stopping) return 'busy';
          if (profiles.some((p) => p.partial && !p.reviewed)) throw new Error('Review incomplete');
          const coverage = await archiveCoverage(host, query);
          if (!current() || this.stopping) return 'busy';
          const reel = matches.length ? await this.smartRecap(matches, seconds, query.timezone, { path, current }) : undefined;
          if (reel === 'busy') return 'busy';
          if (reel && !reel.clips.length) throw new Error('No readable clips');
          return {
            coverage,
            events: profiles.reduce((n, p) => n + p.reviewed, 0),
            unusual: profiles.reduce((n, p) => n + p.unusualCount, 0),
            alerts: profiles.reduce((n, p) => n + p.alerts, 0),
            incomplete: profiles.some((p) => p.partial || !p.ready) || !!reel?.timedOut || !!reel?.skipped,
            selected: reel?.clips.map(({ event: e, at }) => ({ id: e.id, cameraId: e.cameraId, start: e.start, at, reasons: e.reasons })) ?? [],
          };
        } finally {
          this.analyzingArchive = false;
        }
      },
    }));
  }

  private async smartRecap(
    matches: Highlight[],
    seconds: number,
    timezone: string,
    daily?: { path: string; current: () => boolean },
    synopsis?: string,
  ): Promise<Recap | 'busy'> {
    if (this.stopping || this.reviewing || this.paused || this.exporting.size) return 'busy';
    const outDir = join(this.dataDir, 'exports', randomUUID());
    this.reviewing = true;
    this.exporting.add(outDir);
    try {
      const result = await makeRecap({
        dir: outDir,
        synopsis,
        ffmpegPath: this.ffmpegPath,
        available: (id) => !this.stopping && !this.paused && this.cameras.has(id) && (!daily || daily.current()),
        mask: (id) => this.privacyMask(id),
        segment: (event) => {
          const row = this.store.segmentAt(event.cameraId, this.roleAt(event.cameraId, event.anchor * 1000), event.anchor * 1000);
          return row && this.store.located(row);
        },
      }, matches, seconds, timezone);
      if (!result.clips.length) {
        await this.removeExportDir(outDir);
        return result;
      }
      if (daily) {
        if (!daily.current()) throw new Error('Daily report was cancelled');
        await rename(join(outDir, 'recap.mp4'), daily.path);
        await this.removeExportDir(outDir);
        return result;
      }
      const filename = (synopsis ? 'vion-synopsis-' : 'vion-recap-') + result.clips[0].event.date + '.mp4';
      const { token, url } = await this.api.downloadManager.createDownload({
        filePath: join(outDir, 'recap.mp4'), filename, mimeType: 'video/mp4', ttlMs: 3 * 3600_000, cleanup: 'on-expiry',
      });
      return { ...result, download: { token, url, filename } };
    } catch (error) {
      await this.removeExportDir(outDir);
      this.logger.warn('Smart Recap: ' + (error as Error).message);
      return { clips: [], skipped: matches.length, timedOut: false };
    } finally {
      this.exporting.delete(outDir);
      this.reviewing = false;
    }
  }

  private assistantHost(): AssistantHost {
    // a tool asks for the questions and their answers over the same while: one pass over the attributes gives both
    let attributes: { key: string; counts: ReturnType<Store['attributeCounts']> } | undefined;
    const attributeCounts = (cameraIds: string[] | undefined, startMs: number, endMs: number) => {
      const key = JSON.stringify([cameraIds ?? null, startMs, endMs]);
      if (attributes?.key !== key) attributes = { key, counts: this.store.attributeCounts({ cameraIds, startMs, endMs }) };
      return attributes.counts;
    };
    return {
      daily: (name, input, ctx) => this.dailyRecaps().tool(name, input, ctx),
      feedback: (id, rating, preview) => rateEvent(this.store.sql, id, rating, preview, this.assistantHost().cameras()),
      memory: { meta: (key) => this.store.meta(key), setMeta: (key, value) => this.store.setMeta(key, value), ffmpegPath: this.ffmpegPath },
      archiveTimes: (id, from, to) => joinTimes(STREAMS.flatMap((role) => this.store.archiveTimes(id, role, from, to))),
      review: async (query) => {
        const reader = this.store.archiveReader();
        try {
          return await reviewEvents(reader, query);
        } finally {
          reader.close();
        }
      },
      recap: (matches, seconds, timezone, synopsis) => this.smartRecap(matches, seconds, timezone, undefined, synopsis),
      events: (cameraIds, opts, limit) => this.queryEvents(cameraIds, opts, limit, STATS_SCAN_ROWS),
      scan: (cameraIds, opts, visit, maxRows) => this.scanEvents(cameraIds, opts, visit, maxRows),
      personRoute: (query, opts) => this.personRoute(query, opts),
      similar: (query, opts) => this.searchSimilarQuery(query, opts),
      objectGone: (query) => this.objectGone(query),
      markedThing: (query) => this.markedThing(query),
      placeHistory: (query) => this.placeHistory(query),
      placeVisits: (cameraId, query) => this.placeVisits(cameraId, query),
      placeVisitPicture: (cameraId, atMs, box, width) => this.placeVisitPicture(cameraId, atMs, box, width),
      trackAt: (cameraId, atMs, place) => this.trackAt(cameraId, atMs, place),
      crossings: (cameraIds, startMs, endMs, maxRows, visit) => this.scanCrossings(cameraIds, startMs, endMs, maxRows, visit),
      crossingLines: (cameraIds, startMs, endMs) => this.store.crossingLines({ cameraIds, startMs, endMs }),
      crossingLabels: (cameraIds, startMs, endMs) => this.store.crossingLabels({ cameraIds, startMs, endMs }),
      eventTypes: (cameraIds, startMs, endMs, ofAttributes) =>
        ofAttributes ? attributeCounts(cameraIds, startMs, endMs).types : this.store.eventTypeCounts({ cameraIds, startMs, endMs }),
      attributeAnswers: (cameraIds, startMs, endMs) => attributeCounts(cameraIds, startMs, endMs).answers,
      event: (eventId) => {
        const row = this.store.event(eventId);
        return row ? this.decorate(JSON.parse(row.data) as RecordedEvent, row.favorite === 1) : undefined;
      },
      cameras: () => [...this.cameras.values()].map((c) => ({ id: c.device.id, name: c.device.name })),
      search: async (text, limit, language, cameraIds, filter) =>
        cameraIds || filter?.startMs !== undefined || filter?.endMs !== undefined
          ? (await this.searchEventsByTextQuery(text, { limit, language, cameraIds, filter })).matches
          : this.searchEventsByText(text, limit, 0, language),
      recorded: (cameraId, from, to) => this.getRecordingSegments(cameraId, from, to),
      inspect: (cameraId, times, overview) => this.reviewFrames(cameraId, times, overview),
      picture: (event) => this.scenePicture(event.cameraId, event.id),
      coverage: async (cameraId, startMs, endMs) => {
        // The coverage report needs timestamps, never a week of keyframe lists. A new live file can still have zero indexed duration.
        const spans = STREAMS.flatMap((role) => this.store.archiveTimes(cameraId, role, startMs, endMs));
        for (const recorder of this.cameras.get(cameraId)?.recorders.values() ?? []) {
          if (recorder.liveSegmentId === undefined) continue;
          const live = this.store.segment(recorder.liveSegmentId);
          if (live?.camera_id !== cameraId || live.start_us >= endMs * 1000) continue;
          const startTime = Math.max(startMs, Math.round(live.start_us / 1000));
          const endTime = Math.min(endMs, Date.now());
          if (endTime > startTime) spans.push({ startTime, endTime });
        }
        return mergeRanges(spans);
      },
      systemEvents: async (cameraIds, startMs, endMs) => (await this.getSystemEvents(cameraIds, { startMs, endMs, limit: 500 })).events,
      storage: (timezone) => this.getStorageStats(timezone),
      minFreePercent: () => this.setting.minFreePercent,
      knownFaces: () => this.listKnownFaces(),
      unknownFaces: () => this.faces.unknownSightings(),
      faceCrop: (eventId, seg, attr) => {
        const row = this.store.event(eventId);
        return row ? this.readAttributeCrop(row.camera_id, eventId, `${seg}:face.${attr}`) : undefined;
      },
      nameFace: async (eventId, seg, attr, oldName, newName) => {
        // an unknown face is enrolled the way the Faces page does it: its vector and picture become the person's
        const unknown = oldName === 'unknown' ? this.faces.unknownSightings().find((f) => f.eventId === eventId && f.seg === seg && f.attr === attr) : undefined;
        if (!unknown) return this.reassignEventFace(eventId, seg, oldName, newName, { attrIndex: attr });
        await this.enrollFromEvent(newName, unknown.id);
        return 1;
      },
      ignoreFaces: (sighting) => (sighting.clusterId ? this.ignoreUnknownFacesByCluster(sighting.clusterId) : this.ignoreUnknownFaces([sighting.id])),
      forgetFace: (name) => this.deleteFace(name),
      manual: (cameraId) => this.getManualRecording(cameraId),
      startManual: (cameraId, minutes) => this.nvrStartRecording(cameraId, minutes),
      stopManual: (cameraId) => this.nvrStopRecording(cameraId),
      // what the camera does now, not only what it is set to: over the plan or paused it writes nothing, and the
      // assistant answered "records all the time" to a manual recording of such a camera
      recordingMode: (cameraId) => {
        const managed = this.cameras.get(cameraId);
        const device = managed?.device;
        if (!device || !isRecordingWanted(device)) return 'off';
        if (managed.overLimit) return 'over_plan';
        if (this.paused) return 'paused';
        return effectiveMode(device.recordingSettings?.mode) ?? device.recordingSettings.mode;
      },
      deletable: (cameraId, startMs, endMs) => {
        const segments = this.deletableSegments(cameraId, startMs * 1000, endMs * 1000);
        return { segments: segments.length, bytes: segments.reduce((sum, seg) => sum + seg.bytes, 0) };
      },
      deleteRange: (cameraId, startMs, endMs) => this.nvrDeleteRange(cameraId, startMs * 1000, endMs * 1000),
    };
  }

  // ------------------------------------------------------------ semantic search

  /** One short pass at a time. Never queue decoders behind another question that may outlive the chat. */
  private async reviewFrames(cameraId: string, times: number[], overview: boolean): Promise<Map<number, Uint8Array> | 'busy'> {
    if (this.reviewing) return 'busy';
    this.reviewing = true;
    try {
      const deadline = Date.now() + 45_000;
      const pictures = new Map<number, Uint8Array>();
      let bytes = 0;
      let failures = 0;
      for (const at of times) {
        const remaining = deadline - Date.now();
        if (remaining < 500 || !this.cameras.has(cameraId)) break;
        const segment = this.store.segmentAt(cameraId, this.roleAt(cameraId, at * 1000), at * 1000);
        if (!segment || segment.start_us > at * 1000 || segment.end_us <= at * 1000) continue;
        const picture = await frameAt(this.ffmpegPath, this.store.located(segment), at * 1000, this.privacyMask(cameraId), {
          width: overview ? 640 : 896,
          timeoutMs: Math.min(remaining, 6_000),
        }).catch(() => {
          failures++;
          return undefined;
        });
        if (!picture?.length || bytes + picture.length > 2_500_000) continue;
        pictures.set(at, picture);
        bytes += picture.length;
      }
      if (failures) this.logger.warn(`Video review of ${cameraId}: failed to decode ${failures} of ${times.length} samples`);
      return pictures;
    } finally {
      this.reviewing = false;
    }
  }

  public async searchEventsByText(text: string, limit = 50, threshold = 0, language?: string): Promise<ClipSearchResult[]> {
    await this.ready;
    const query = text?.trim();
    if (!query) return [];
    return (await this.rankByText(query, limit * 2, threshold, typeof language === 'string' ? language : undefined)).slice(0, limit);
  }

  /**
   * A page of the search by description with its events (upstream 77a8910a). The page showed the matches among the
   * events it had loaded only: a match older than the loaded pages was never shown. The page's filters (cameras,
   * time, favourites, the rest of the event filter) thin the ranking before it is paged, so a page is full and the
   * next one goes on where it ended. No `cameraIds` is every camera; an empty list is none, as in getCameraEvents
   * (a room without cameras).
   */
  public async searchEventsByTextQuery(
    text: string,
    opts: { limit?: number; offset?: number; threshold?: number; cameraIds?: string[]; filter?: GetEventsOptions; language?: string } = {},
  ): Promise<{ matches: ClipSearchResult[]; events: RecordedEvent[]; hasMore: boolean }> {
    await this.ready;
    const query = typeof text === 'string' ? text.trim() : '';
    if (!query) return { matches: [], events: [], hasMore: false };
    const limit = Math.min(Math.max(Math.trunc(Number(opts.limit) || 40), 1), 200);
    const offset = Math.max(Math.trunc(Number(opts.offset) || 0), 0);
    const filter = opts.filter ?? {};
    const cameras = Array.isArray(opts.cameraIds) ? new Set(opts.cameraIds) : undefined;
    if (cameras?.size === 0) return { matches: [], events: [], hasMore: false };
    const matches: ClipSearchResult[] = [];
    const events: RecordedEvent[] = [];
    let passed = 0;
    const language = typeof opts.language === 'string' ? opts.language : undefined;
    // the cameras and the time narrow the vectors before the best are taken (a vector is of its segment's time, inside
    // its event: a day either side keeps the events that overlap the range, but for those longer than a day)
    const from = filter.startMs ?? filter.startedSinceMs;
    const to = filter.endMs ?? filter.before;
    const narrow: IndexFilter = {
      ...(cameras ? { cameraIds: cameras } : {}),
      ...(from !== undefined ? { fromMs: from - DAY_MS } : {}),
      ...(to !== undefined ? { toMs: to + DAY_MS } : {}),
    };
    for (const match of await this.rankByText(query, TEXT_SEARCH_POOL, opts.threshold ?? 0, language, narrow)) {
      if (cameras && !cameras.has(match.cameraId)) continue;
      const row = this.store.event(match.eventId);
      if (!row || !inEventRange(row, filter)) continue;
      const raw = JSON.parse(row.data) as RecordedEvent;
      if (!matchesEvent(raw, filter)) continue;
      const ev = this.filteredEvent(raw, row.favorite === 1, filter);
      if (!ev) continue;
      if (passed++ < offset) continue;
      if (matches.length === limit) return { matches, events, hasMore: true };
      matches.push(match);
      events.push(ev);
    }
    return { matches, events, hasMore: false };
  }

  /**
   * Where the words of a search are in the stored pictures of events: the search by description finds the events, the
   * text finder of a detection plugin (ONNX 1.7.0: OWL-ViT, the query put into English) boxes the thing in each picture
   * and crops it. A call ends after 30 s whatever it does, and the finder takes longer than that to load and seconds a
   * picture: the answer comes at once with the finds made, the events still looked at are `pending` and are asked
   * again. The pictures go to the finder one at a time, one search after another; an event without a picture has no
   * boxes. A failure of the finder ends the looking of its query and is said to its next call, once. The query asked
   * last goes first; one nobody asks for any more is left (FIND_LEFT_MS).
   */
  public async findInEvents(text: string, eventIds: string[], language?: string): Promise<FindInEventsResult> {
    await this.ready;
    const query = typeof text === 'string' ? text.trim() : '';
    const ids = [...new Set(Array.isArray(eventIds) ? eventIds.filter((id): id is string => typeof id === 'string' && !!id) : [])].slice(0, FIND_EVENTS_A_CALL);
    if (!query || !ids.length) return { query, results: [] };
    // the platform's language: a query without Cyrillic is in it, and is put into English from it
    const lang = typeof language === 'string' && language ? language : '';
    const asked = `${query}\u0000${lang}`;
    const now = Date.now();
    const before = this.findAsked.get(asked);
    this.findAsked.delete(asked);
    this.findAsked.set(asked, now);
    for (const [left, at] of this.findAsked) {
      if (now - at <= FIND_LEFT_MS) break;
      this.findAsked.delete(left);
      this.findProblems.delete(left);
    }
    const problem = this.findProblems.get(asked);
    if (problem !== undefined) {
      this.findProblems.delete(asked);
      // told to the search that waited for it; the same words asked after a pause are a new search, tried anew (an old
      // failure told instead, the page stopped at once and the words could not be searched again)
      if (before !== undefined && now - before <= FIND_LEFT_MS)
        return problem === NO_FINDER ? { query, results: [], reason: 'no-finder' } : { query, results: [], reason: 'failed', error: problem };
    }
    const key = (id: string) => `${asked}\u0000${id}`;
    const pending: string[] = [];
    for (const id of ids) {
      if (this.finds.has(key(id))) continue;
      const row = this.store.event(id);
      // an event with no stored picture (none was saved, or it is gone) has nothing to find in, now or later
      if (!row || !this.eventPicture(row.camera_id, id)) {
        this.keepFind(key(id), { eventId: id, boxes: [], found: false });
        continue;
      }
      pending.push(id);
      if (!this.findQueue.some((item) => item.query === query && item.language === lang && item.id === id)) this.findQueue.push({ query, language: lang, id });
    }
    if (pending.length) void this.findWork();
    const told = this.findQueries.get(asked);
    return {
      query,
      ...(told ? { english: told.english, ...(told.foundScore !== undefined ? { foundScore: told.foundScore } : {}) } : {}),
      results: ids.filter((id) => this.finds.has(key(id))).map((id) => this.finds.get(key(id))!),
      ...(pending.length ? { pending } : {}),
    };
  }

  /** Looks at the queued pictures one at a time until none is left. */
  private async findWork(): Promise<void> {
    if (this.findWorking) return;
    this.findWorking = true;
    try {
      while (this.findQueue.length) {
        // the pictures of a query typed before another (asked no more) held up all of the new one: the query asked last
        // goes first, one left is dropped
        const askedAt = (item: { query: string; language: string }) => this.findAsked.get(`${item.query}\u0000${item.language}`) ?? 0;
        this.findQueue = this.findQueue.filter((item) => !this.findLeft(askedAt(item)));
        if (!this.findQueue.length) break;
        const item = this.findQueue.reduce((newest, other) => (askedAt(other) > askedAt(newest) ? other : newest));
        const { query, language, id } = item;
        // nobody awaits this loop: a throw (the bus not answering which plugins find, the store closed at a stop) left
        // unhandled ended the recorder's process, the recording with it
        const problem = await this.findOne(query, language, id).catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          this.logger.warn(`Search in pictures failed: ${message}`);
          return message;
        });
        // kept queued while looked at: asked again meanwhile, it is not queued twice
        this.findQueue = this.findQueue.filter((other) => other !== item);
        if (problem !== undefined) {
          // nobody asking any more is told nothing (its query is not swept from the problems once it is not asked)
          if (!this.findLeft(askedAt(item))) this.findProblems.set(`${query}\u0000${language}`, problem);
          this.findQueue = this.findQueue.filter((other) => other.query !== query || other.language !== language);
        }
      }
    } finally {
      this.findWorking = false;
    }
  }

  /** Whether a query asked for at `at` is left: nobody has asked for it since FIND_LEFT_MS. */
  private findLeft(at: number): boolean {
    return Date.now() - at > FIND_LEFT_MS;
  }

  /** One event's picture through the finder, waiting while it loads; what went wrong, or nothing. */
  private async findOne(query: string, language: string, id: string): Promise<string | undefined> {
    const asked = `${query}\u0000${language}`;
    const key = `${asked}\u0000${id}`;
    const row = this.store.event(id);
    const picture = row ? this.eventPicture(row.camera_id, id) : undefined;
    if (!picture) {
      this.keepFind(key, { eventId: id, boxes: [], found: false });
      return undefined;
    }
    // nobody waits for it any more (the load goes on in the plugin): asked again, it is queued again
    const answer = await this.askFinder(query, language, picture, () => !this.findLeft(this.findAsked.get(asked) ?? 0));
    if (answer === undefined || typeof answer === 'string') return answer;
    this.findQueries.delete(asked);
    this.findQueries.set(asked, { english: answer.query || query, ...(answer.foundScore !== undefined ? { foundScore: answer.foundScore } : {}) });
    while (this.findQueries.size > FIND_QUERIES_KEPT) this.findQueries.delete(this.findQueries.keys().next().value!);
    const found = answer.pictures?.[0];
    const boxes = Array.isArray(found?.boxes) ? found.boxes : [];
    const sure = answer.foundScore !== undefined && (boxes[0]?.score ?? 0) >= answer.foundScore;
    this.keepFind(key, { eventId: id, boxes, found: sure, ...(sure && found?.crop ? { crop: new Uint8Array(found.crop) } : {}) });
    return undefined;
  }

  /**
   * A picture through the text finder of a detection plugin, waiting while it loads: its answer, what went wrong (a
   * failure's message, or NO_FINDER), or nothing when `wanted` says nobody waits for it any more.
   */
  private async askFinder(query: string, language: string, picture: Uint8Array, wanted: () => boolean = () => true): Promise<TextFindAnswer | string | undefined> {
    const started = Date.now();
    let anew = false;
    let madeAnew = false;
    for (;;) {
      const entries = await this.pluginProxyEntries<ClipEncoder>('ClipDetection', anew);
      const encoders = entries.map((entry) => entry.proxy);
      anew = false;
      // the engine chosen in the settings first, then the one that answered before: a plugin without the finder answers
      // its call with an error. A chosen one not here (removed, stopped) leaves the order as it was
      const chosen = entries.find((entry) => entry.name && entry.name === this.storage.values.pictureSearchEngine)?.proxy;
      const first = [chosen, this.findEncoder].filter((encoder, i, all): encoder is ClipEncoder => !!encoder && encoders.includes(encoder) && all.indexOf(encoder) === i);
      const ordered = [...first, ...encoders.filter((e) => !first.includes(e))];
      let answer: TextFindAnswer | undefined;
      const errors: string[] = [];
      for (const encoder of ordered) {
        try {
          answer = await withTimeout(encoder.findInPictures!(query, [picture], language ? { language } : undefined), FIND_CALL_MS);
          this.findEncoder = encoder;
          break;
        } catch (e) {
          errors.push((e as Error).message);
        }
      }
      if (!answer) {
        // none has the method: nothing finds words in pictures here; else the finder's own failure is said. A plugin
        // without it answers no call ('no responders': a subject a method)
        const real = errors.find((message) => !/is not a function|unknown method|no such method|no responders/i.test(message));
        if (!real) {
          // a proxy knows the methods its plugin had when it first answered: an engine updated since (ONNX 1.7.0 brought
          // the finder) had none until the recorder restarted. Once more through proxies made anew, which ask the plugin
          if (!madeAnew) {
            madeAnew = anew = true;
            continue;
          }
          return NO_FINDER;
        }
        this.logger.warn(`Search in pictures failed: ${real}`);
        return real;
      }
      if (answer.loading) {
        if (Date.now() - started > FIND_LOAD_WAIT_MS) return `the text finder did not load in ${FIND_LOAD_WAIT_MS / 60_000} minutes`;
        await new Promise((resolve) => setTimeout(resolve, FIND_LOAD_POLL_MS));
        if (!wanted()) return undefined;
        continue;
      }
      return answer;
    }
  }

  /**
   * When a thing that lay in a camera's picture went (gone.ts): its words found in the recording by the text finder,
   * the recording halved, the last minute compared with how the place looked. The recording of the camera's main
   * stream (a phone is small); the pictures of the two moments are given as crops around the place. One at a time:
   * each decodes the recording and asks the finder dozens of times.
   */
  public async objectGone(query: { cameraId: string; words: string; language?: string; fromMs: number; toMs: number }): Promise<GoneAnswer> {
    await this.ready;
    const run = this.goneChain.then(() => this.objectGoneNow(query));
    this.goneChain = run.catch(() => undefined);
    return run;
  }

  private async objectGoneNow(query: { cameraId: string; words: string; language?: string; fromMs: number; toMs: number }): Promise<GoneAnswer> {
    const { cameraId, fromMs, toMs } = query;
    const words = query.words.trim();
    const language = typeof query.language === 'string' ? query.language : '';
    const ffmpeg = this.ffmpegPath;
    const mask = this.privacyMask(cameraId);
    const answer = await whenGone(
      {
        recorded: (from, to) => this.recordedRuns(cameraId, from, to).map((run) => ({ startMs: run.startTime, endMs: run.endTime })),
        frame: async (atMs) => {
          const segment = this.store.segmentAt(cameraId, this.roleAt(cameraId, atMs * 1000), atMs * 1000);
          return segment && segment.start_us <= atMs * 1000 + 2_000_000 ? frameAt(ffmpeg, this.store.located(segment), atMs * 1000, mask) : undefined;
        },
        find: async (picture) => {
          const found = await this.askFinder(words, language, picture);
          if (found === undefined) return { problem: 'the search was stopped' };
          if (typeof found === 'string') return { problem: found };
          return { english: found.query || words, foundScore: found.foundScore ?? 0.1, boxes: found.pictures?.[0]?.boxes ?? [] };
        },
        patchOf: (picture, region) => patchOfPicture(ffmpeg, picture, region),
        colourOf: (picture) => colourOfPicture(ffmpeg, picture),
        patches: (from, to, region, stepMs) =>
          patchesOf(
            ffmpeg,
            this.store.segments(cameraId, this.roleAt(cameraId, from * 1000), from * 1000, to * 1000).map((s) => this.store.located(s)),
            from * 1000,
            to * 1000,
            region,
            stepMs,
            mask,
          ),
      },
      fromMs,
      toMs,
    );
    // the two moments around the place, wide enough to see who was by it
    if (answer.place && (answer.before || answer.after)) {
      const around = widened(answer.place, 2.5);
      const crop = (picture: Uint8Array | undefined) => (picture ? cropOfPicture(ffmpeg, picture, around) : Promise.resolve(undefined));
      const [before, after] = await Promise.all([crop(answer.before), crop(answer.after)]);
      return { ...answer, ...(before ? { before } : {}), ...(after ? { after } : {}) };
    }
    return answer;
  }

  /** A region of the recording's picture at a time, as JPEG (privacy zones black). */
  private async recordedPicture(cameraId: string, role: string, atMs: number, region: Place, maxWidth: number | undefined, mask: string | undefined) {
    const ffmpeg = this.ffmpegPath;
    const segment = this.pictureSegmentAt(cameraId, role, atMs * 1000);
    const frame = segment && segment.start_us <= atMs * 1000 + 2_000_000 ? await frameAt(ffmpeg, this.store.located(segment), atMs * 1000, mask) : undefined;
    return frame ? cropOfPicture(ffmpeg, frame, region, maxWidth) : undefined;
  }

  /** The camera's privacy zones over what is read out of its recording (privacy.ts), as they are now. */
  private privacyMask(cameraId: string): string | undefined {
    return privacyFilter(this.cameras.get(cameraId)?.device.zones?.privacy);
  }

  /**
   * What became of a place the person marked on a frame of a camera's recording (place.ts): its look at keyframes
   * compared with the marked moment. The camera's main stream (a phone is small); the pictures of each change as
   * crops around the place, whole frames where the camera turned. One at a time with objectGone: each decodes
   * hundreds of keyframes.
   */
  /**
   * A thing the person marked on a frame of a camera's recording (thing.ts): when it went and, `carried`, where it was
   * carried and with whom, by its outline (SAM 2 of a detection plugin, on the CPU: about 2 s a picture, minutes for an
   * answer). One at a time with objectGone and placeHistory: each decodes the recording for minutes.
   */
  public async markedThing(query: ThingQuery): Promise<ThingAnswer> {
    await this.ready;
    // the question's time counts from now: a wait behind another question was not in it, and the assistant's call ended
    // after 10 minutes while the work went on
    const asked = Date.now();
    const run = this.goneChain.then(() => this.markedThingNow(query, asked));
    this.goneChain = run.catch(() => undefined);
    return run;
  }

  private async markedThingNow(query: ThingQuery, asked: number): Promise<ThingAnswer> {
    const { cameraId } = query;
    const deadline = asked + THING_BUDGET_MS;
    const ffmpeg = this.ffmpegPath;
    const mask = this.privacyMask(cameraId);
    const recorded = (from: number, to: number) => this.recordedRuns(cameraId, from, to).map((run) => ({ startMs: run.startTime, endMs: run.endTime }));
    let unreadable = 0;
    let problem: string | undefined;
    // whether a picture is the night one (infrared, no colour), once a picture: its things' colours are not compared
    const nights = new WeakMap<Uint8Array, boolean>();
    // Box, grid and person prompts may all outline the same object. Decode a crop
    // once per frame and rectangle while applying each distinct mask separately.
    const crops = new WeakMap<Uint8Array, Map<string, Uint8Array>>();
    const nightOf = async (picture: Uint8Array) => {
      if (!nights.has(picture)) nights.set(picture, ((await colourOfPicture(ffmpeg, picture)) ?? 0) < NIGHT_COLOUR);
      return nights.get(picture)!;
    };
    const answer = await followThing(
      {
        recorded,
        frame: async (atMs) => {
          const segment = this.pictureSegmentAt(cameraId, this.roleAt(cameraId, atMs * 1000), atMs * 1000);
          if (!segment || segment.start_us > atMs * 1000 + 2_000_000) return undefined;
          return frameAt(ffmpeg, this.store.located(segment), atMs * 1000, mask).catch((error: Error) => {
            unreadable++;
            problem ??= error.message;
            return undefined;
          });
        },
        outline: (picture, prompts) => this.askOutliner(picture, prompts, deadline),
        lookOf: async (picture, outline) => {
          try {
            let regions = crops.get(picture);
            if (!regions) {
              regions = new Map();
              crops.set(picture, regions);
            }
            const key = JSON.stringify(outline.box);
            const rgb = regions.get(key) ?? (await rgbPatchOfPicture(ffmpeg, picture, outline.box));
            if (rgb) regions.set(key, rgb);
            return rgb ? thingLook(rgb, outline, await nightOf(picture)) : undefined;
          } catch (error) {
            // one outline that cannot be cut is no thing there; the question goes on
            unreadable++;
            problem ??= (error as Error).message;
            return undefined;
          }
        },
        // the place's keyframe looks, as placeHistory takes them: the cheap first pass that finds the moments
        changes: async (place, from, to, backwards) => {
          const read = new Map<number, PlaceLook | undefined>();
          const looks = await placeHistory(
            {
              recorded,
              look: async (atMs) => {
                const segment = this.pictureSegmentAt(cameraId, this.roleAt(cameraId, atMs * 1000), atMs * 1000);
                if (!segment || segment.start_us > atMs * 1000 + 2_000_000) return undefined;
                const keyframe = keyframeAtOrBefore(segment, atMs * 1000);
                if (!keyframe) return undefined;
                if (read.has(keyframe.tsUs)) return read.get(keyframe.tsUs);
                const look = await lookOf(ffmpeg, this.store.located(segment), keyframe.tsUs, place, mask).catch((error: Error) => {
                  unreadable++;
                  problem ??= error.message;
                  return undefined;
                });
                const seen = look ? { atMs: Math.round(keyframe.tsUs / 1000), ...look } : undefined;
                read.set(keyframe.tsUs, seen);
                return seen;
              },
            },
            { place, atMs: backwards ? to : from, fromMs: from, toMs: to, mode: backwards ? 'appeared' : 'gone' },
          );
          const turn = looks.changes.find((change) => change.kind === 'turned');
          return {
            changes: looks.changes.filter((change) => change.kind === 'changed').map(({ beforeMs, afterMs }) => ({ beforeMs, afterMs })),
            ...(turn ? { turnedMs: backwards ? turn.afterMs : turn.beforeMs } : {}),
          };
        },
        people: async (atMs) => this.peopleAt(cameraId, atMs),
      },
      { place: insidePicture(query.place), atMs: query.atMs, fromMs: query.fromMs, toMs: query.toMs, carried: query.carried, budgetMs: deadline - Date.now() },
    );
    if (unreadable) this.logger.warn(`The marked thing of ${cameraId}: ${unreadable} picture(s) could not be read: ${problem}`);
    // the pictures as crops around the thing (whole frames of the main stream are megabytes for the model to look at)
    const crop = async (picture: Uint8Array | undefined, region: Place | undefined, margin: number) =>
      picture && region ? cropOfPicture(ffmpeg, picture, widened(region, margin), 640).catch(() => picture) : picture;
    const thing = answer.outline;
    return {
      ...answer,
      pictures: {
        marked: await crop(answer.pictures.marked, thing ?? insidePicture(query.place), 2.5),
        before: await crop(answer.pictures.before, thing, 2.5),
        after: await crop(answer.pictures.after, thing, 2.5),
        lastSeen: await crop(answer.pictures.lastSeen, answer.carried?.lastBox, 4),
      },
    };
  }

  /**
   * The outlines the prompts mark on a picture, from a detection plugin's outliner (SAM 2 on the CPU): the first answers
   * are `loading` while its model loads (longer than a call may last), and it is asked again; a plugin without it
   * answers with an error, and the next is asked.
   */
  private async askOutliner(picture: Uint8Array, prompts: Prompt[], deadline: number): Promise<Outlined[] | { problem: string }> {
    const started = Date.now();
    let anew = false;
    let madeAnew = false;
    for (;;) {
      const entries = await this.pluginProxyEntries<Outliner>('Segmentation', anew);
      anew = false;
      const proxies = entries.map((entry) => entry.proxy);
      const ordered = [this.outliner, ...proxies].filter((p, i, all): p is Outliner => !!p && proxies.includes(p) && all.indexOf(p) === i);
      let answer: Awaited<ReturnType<NonNullable<Outliner['outlineMarked']>>> | undefined;
      const errors: string[] = [];
      for (const outliner of ordered) {
        try {
          answer = await withTimeout(outliner.outlineMarked!([{ image: picture, prompts }]), FIND_CALL_MS);
          this.outliner = outliner;
          break;
        } catch (e) {
          errors.push((e as Error).message);
        }
      }
      if (!answer) {
        const real = errors.find((message) => !/is not a function|unknown method|no such method|no responders/i.test(message));
        if (!real) {
          // a proxy knows the methods its plugin had when it first answered: an engine updated since has none of the new
          if (!madeAnew) {
            madeAnew = anew = true;
            continue;
          }
          return { problem: NO_OUTLINER };
        }
        this.logger.warn(`Outlining a marked thing failed: ${real}`);
        return { problem: real };
      }
      if (answer.loading) {
        // the model's first load (a download of 155 MB) may take longer than the question has
        if (Date.now() + FIND_LOAD_POLL_MS > deadline) return { problem: 'the outliner is still loading its model: ask again in a few minutes' };
        if (Date.now() - started > FIND_LOAD_WAIT_MS) return { problem: `the outliner did not load in ${FIND_LOAD_WAIT_MS / 60_000} minutes` };
        await new Promise((resolve) => setTimeout(resolve, FIND_LOAD_POLL_MS));
        continue;
      }
      const answers = answer.pictures[0]?.answers;
      if (answers?.length !== prompts.length) return { problem: 'incomplete outline response' };
      return answers.map((a) => ({
        score: Number(a.score) || 0,
        present: a.present === true,
        ...(a.mask ? { mask: { ...a.mask, data: new Uint8Array(a.mask.data) } } : {}),
      }));
    }
  }

  /**
   * Whom the camera tracked at a place of its picture at a moment, and their way through that event; undefined when
   * nobody was tracked there. The ticks nearest the moment first, then those a few seconds off: a person at rest is
   * told of rarely.
   */
  private async trackAt(cameraId: string, atMs: number, place: Place): Promise<TrackThere | undefined> {
    for (const span of [PEOPLE_NEAR_MS, TRACK_NEAR_MS]) {
      const near = this.store.traceNear(cameraId, atMs, span, EVENT_LONGEST_MS).flatMap(({ eventId, data }) => {
        try {
          return [{ eventId, tick: JSON.parse(data) as VisitTick }];
        } catch {
          return [];
        }
      });
      const found = trackedThere(near, place, atMs);
      if (found) return wayThrough(found.eventId, this.traceOf(found.eventId, TRACK_TICKS), found.trackId, atMs);
    }
    return undefined;
  }

  /** The people the camera tracked about a time, with their boxes: the trace tick of each event nearest it. */
  private peopleAt(cameraId: string, atMs: number): PersonThere[] {
    const people: PersonThere[] = [];
    let unread = 0;
    for (const { eventId, data } of this.store.traceNear(cameraId, atMs, PEOPLE_NEAR_MS, EVENT_LONGEST_MS)) {
      let tick: { tMs?: number; world?: { id?: number; label?: string; box?: number[] }[] };
      try {
        tick = JSON.parse(data) as typeof tick;
      } catch {
        // a tick cut short (the disk full while it was written) has no people: the others still do
        unread++;
        continue;
      }
      for (const tracked of tick.world ?? []) {
        const box = tracked.box;
        if (tracked.label !== 'person' || !Array.isArray(box) || box.length < 4 || typeof tracked.id !== 'number') continue;
        if (!box.slice(0, 4).every(Number.isFinite) || box[2] <= 0 || box[3] <= 0) continue;
        const tickMs = Math.round(Number(tick.tMs));
        if (!Number.isSafeInteger(tickMs) || Math.abs(tickMs - atMs) > PEOPLE_NEAR_MS) continue;
        people.push({ eventId, trackId: tracked.id, tickMs, box: { x: box[0], y: box[1], width: box[2], height: box[3] } });
      }
    }
    if (unread) this.logger.debug(`${unread} trace tick(s) of ${cameraId} about ${atMs} could not be read`);
    return people;
  }

  public async placeHistory(query: PlaceQuery): Promise<PlaceHistoryAnswer> {
    await this.ready;
    const run = this.goneChain.then(() => this.placeHistoryNow(query));
    this.goneChain = run.catch(() => undefined);
    return run;
  }

  /**
   * Who was at a place of a camera's picture (visits.ts): the tracks its events kept, newest first, a page at a time.
   * Read by a connection of its own, a slice at a time: a week of a busy yard is some hundred thousand ticks, and the
   * recorder writes on this thread. Out of time it answers with what it has and where to go on.
   */
  public async placeVisits(cameraId: string, query: { area: Place; fromMs: number; toMs: number; beforeMs?: number; limit?: number }): Promise<PlaceVisits> {
    await this.ready;
    const drawn = boxOf(query?.area);
    if (!drawn) throw new Error('area must be x, y, width, height as shares of the picture');
    const place = insidePicture(drawn);
    const toMs = Math.min(Math.round(Number(query.toMs)) || 0, Date.now());
    const fromMs = Math.max(Math.round(Number(query.fromMs)) || 0, toMs - PLACE_VISITS_MAX_MS);
    const before = Number.isFinite(query.beforeMs) ? Math.min(Number(query.beforeMs), toMs + 1) : toMs + 1;
    const limit = Math.min(Math.max(Math.floor(Number(query.limit) || PLACE_VISITS), 1), PLACE_VISITS_LIMIT);
    const answer = { fromMs, toMs, events: 0, untracked: 0 };
    if (fromMs >= toMs || before <= fromMs - EVENT_LONGEST_MS) return { ...answer, visits: [] };
    const raw: RawVisit[] = [];
    let beforeMs: number | undefined;
    let unread = 0;
    const db = this.store.archiveReader();
    try {
      const events = Store.eventsAbout(db, cameraId, fromMs, before, EVENT_LONGEST_MS);
      const deadline = Date.now() + PLACE_VISITS_BUDGET_MS;
      let slice = Date.now();
      for (const [index, event] of events.entries()) {
        const rows = Store.ticksOf(db, event.id);
        const ticks: VisitTick[] = [];
        for (const row of rows) {
          try {
            ticks.push(JSON.parse(row) as VisitTick);
          } catch {
            // a tick cut short (the disk full while it was written): the others still tell
            unread++;
          }
        }
        answer.events++;
        if (ticks.length) raw.push(...visitsOfTrace(event.id, ticks, place, fromMs, toMs));
        else {
          const data = Store.eventData(db, event.id);
          const segments = data ? (JSON.parse(data) as Partial<RecordedEvent>).segments : undefined;
          if (segments?.some((segment) => segment.detections?.length)) answer.untracked++;
          raw.push(...visitsOfSegments(event.id, segments ?? [], place, fromMs, toMs));
        }
        const next = events[index + 1];
        // the page ends between events of different starts: the next one begins before the last start read
        if (next && next.startMs !== event.startMs && (Date.now() > deadline || (raw.length >= limit && joinVisits(raw).length >= limit))) {
          beforeMs = event.startMs;
          break;
        }
        if (Date.now() - slice > PLACE_VISITS_SLICE_MS) {
          await new Promise((resolve) => setImmediate(resolve));
          slice = Date.now();
        }
      }
    } finally {
      db.close();
    }
    if (unread) this.logger.debug(`${unread} trace tick(s) of ${cameraId} could not be read for the visits of a place`);
    return { ...answer, ...(beforeMs === undefined ? {} : { beforeMs, fromMs: Math.max(fromMs, beforeMs) }), visits: joinVisits(raw).map(publicVisit) };
  }

  /** The one of a visit as they were at the place: a small picture out of the recording (privacy zones black). */
  public async placeVisitPicture(cameraId: string, atMs: number, box: Place, width = 240): Promise<Uint8Array | undefined> {
    await this.ready;
    const about = boxOf(box);
    if (!about || !Number.isFinite(atMs)) return undefined;
    if (this.visitPictures.waiting >= PLACE_PICTURES_WAITING) throw new Error('Too many pictures are asked for at once');
    this.visitPictures.waiting++;
    // one after another: each is an ffmpeg
    const run = this.visitPictures.chain.then(async () => {
      const { role } = this.readRole(cameraId, 'low', atMs * 1000);
      const across = Math.min(Math.max(Number(width) || 240, 120), 640);
      return this.recordedPicture(cameraId, role, atMs, widened(insidePicture(about), 0.25), across, this.privacyMask(cameraId));
    });
    this.visitPictures.chain = run.catch(() => undefined).then(() => void this.visitPictures.waiting--);
    return run;
  }

  private async placeHistoryNow(query: PlaceQuery): Promise<PlaceHistoryAnswer> {
    const { cameraId } = query;
    const ffmpeg = this.ffmpegPath;
    const mask = this.privacyMask(cameraId);
    const place = insidePicture(query.place);
    const read = new Map<number, PlaceLook | undefined>();
    let unreadable = 0;
    let problem: string | undefined;
    const answer = await placeHistory(
      {
        // A live mark can cover a week. Keep keyframe lists on disk except for sampled times.
        // Leave gaps intact so that a missing interval is never reported as an observed change.
        recorded: (from, to) => (query.liveArrival
          ? joinTimes(STREAMS.flatMap((role) => this.store.archiveTimes(cameraId, role, from, to)))
          : this.recordedRuns(cameraId, from, to)).map((run) => ({ startMs: run.startTime, endMs: run.endTime })),
        look: async (atMs) => {
          const us = atMs * 1000;
          const low = query.liveArrival ? this.pictureSegmentAt(cameraId, 'low', us) : undefined;
          const segment = low && low.start_us <= us && low.end_us >= us && keyframeAtOrBefore(low, us)
            ? low
            : this.pictureSegmentAt(cameraId, this.roleAt(cameraId, us), us);
          if (!segment || segment.start_us > atMs * 1000 + 2_000_000) return undefined;
          const keyframe = keyframeAtOrBefore(segment, atMs * 1000);
          if (!keyframe) return undefined;
          // halving asks the same keyframe by many times between it and the next: decoded once
          if (read.has(keyframe.tsUs)) return read.get(keyframe.tsUs);
          const row = this.store.located(segment);
          const readLook = query.liveArrival ? indexedLook(ffmpeg, row, keyframe, place, mask) : lookOf(ffmpeg, row, keyframe.tsUs, place, mask);
          const look = await readLook.catch((error: Error) => {
            unreadable++;
            problem ??= error.message;
            return undefined;
          });
          const seen = look ? { atMs: Math.round(keyframe.tsUs / 1000), ...look } : undefined;
          read.set(keyframe.tsUs, seen);
          return seen;
        },
      },
      { ...query, place },
    );
    if (unreadable) this.logger.warn(`Place history of ${cameraId}: ${unreadable} keyframe(s) could not be read: ${problem}`);

    // the pictures of the changes one after another (each an ffmpeg): the place's own first, then the turns. One that
    // cannot be made (its file deleted by the retention since the looks) is left out: it lost the whole answer of a
    // search of minutes
    let unpictured = 0;
    const pictureAt = (atMs: number, region: Place, maxWidth?: number) =>
      this.recordedPicture(cameraId, this.roleAt(cameraId, atMs * 1000), atMs, region, maxWidth, mask).catch((error: Error) => {
        unpictured++;
        problem ??= error.message;
        return undefined;
      });
    const around = widened(place, 2.5);
    const whole = { x: 0, y: 0, width: 1, height: 1 };
    const pictures: PlaceHistoryAnswer['pictures'] = [];
    const shown = answer.changes
      .map((change, index) => ({ change, index }))
      .filter(({ change }) => change.kind !== 'light')
      // of a place looked back from, the last change first: it is the one asked about
      .sort((a, b) => (a.change.kind === 'changed' ? 0 : 1) - (b.change.kind === 'changed' ? 0 : 1) || (query.newest ? b.index - a.index : a.index - b.index))
      .slice(0, PICTURED_CHANGES);
    for (const { change, index } of shown) {
      const region = change.kind === 'turned' ? whole : around;
      const before = await pictureAt(change.beforeMs, region, 640);
      const after = await pictureAt(change.afterMs, region, 640);
      // who stood in front: wider, a person is taller than what they took
      const busy = change.busy && pictures.length === 0 ? await pictureAt((change.busy.fromMs + change.busy.toMs) / 2, widened(place, 4), 640) : undefined;
      pictures.push({ change: index, ...(before ? { before } : {}), ...(after ? { after } : {}), ...(busy ? { busy } : {}) });
    }
    const stillMs = query.mode === 'gone' && !shown.length ? answer.lastSameMs : query.mode === 'appeared' && !shown.length ? answer.firstSameMs : undefined;
    const still = stillMs === undefined ? undefined : await pictureAt(stillMs, around, 640);
    if (unpictured) this.logger.warn(`Place history of ${cameraId}: ${unpictured} picture(s) could not be made: ${problem}`);
    return { ...answer, place, pictures, ...(still ? { still } : {}), ...(unreadable ? { unreadable, problem } : {}) };
  }

  private keepFind(key: string, find: FoundInEvent): void {
    this.finds.set(key, find);
    while (this.finds.size > FIND_KEPT) this.finds.delete(this.finds.keys().next().value!);
  }

  /** Hybrid ranking: CLIP/SigLIP vectors of the pictures + full text of the AI descriptions, best first. */
  private async rankByText(query: string, pool: number, threshold: number, language?: string, narrow: IndexFilter = {}): Promise<ClipSearchResult[]> {
    const queries = await this.textEmbeddings(query, language);
    const visual = queries.length ? await this.semantic.search(queries, pool, threshold, narrow) : [];
    const textual = this.describer.search(query, pool, narrow);
    const merged = new Map<string, ClipSearchResult>(visual.map((r) => [r.eventId, r]));
    for (const t of textual) {
      const v = merged.get(t.eventId);
      // both agree: above either alone, by how much of the search the description answers
      if (v) merged.set(t.eventId, { ...v, score: Math.min(1, Math.max(v.score, t.score) + 0.15 * t.score) });
      else if (t.score >= threshold)
        merged.set(t.eventId, {
          eventId: t.eventId,
          cameraId: t.cameraId,
          score: Math.round(t.score * 1000) / 1000,
          timestamp: t.timestamp,
          label: this.primaryLabel(t.eventId),
        });
    }
    return [...merged.values()].sort((a, b) => b.score - a.score || b.timestamp - a.timestamp);
  }

  private primaryLabel(eventId: string): string {
    const row = this.store.event(eventId);
    if (!row) return '';
    const ev = JSON.parse(row.data) as RecordedEvent;
    return String((ev.segments?.[0]?.detections?.[0] as { label?: string } | undefined)?.label ?? ev.types?.[0] ?? '');
  }

  // --------------------------------------------------------- AI descriptions

  /** Describes one event now (UI action "Описать ИИ"), whatever the automatic setting. */
  public async describeEvent(eventId: string): Promise<EventDescription | undefined> {
    await this.ready;
    const row = this.store.event(eventId);
    if (!row) return undefined;
    return this.describer.describe(JSON.parse(row.data) as RecordedEvent);
  }

  /**
   * What the model describes an event by: the whole picture at up to three moments of the recording and the people close
   * up, as its trace has them (scene.ts). Without a recording of it (a camera that is not recorded, a file gone
   * meanwhile) the cards of the event, as it was with all of them: one small crop of each segment.
   */
  private async describePictures(event: RecordedEvent): Promise<EventPictures> {
    const cards = this.describeCards(event);
    const plan = planScene(event, this.traceOf(event.id));
    const recorded = plan
      ? await this.scenePictures(event.cameraId, plan).catch((error: Error) => {
          this.logger.warn(`AI description of event ${event.id}: the recording could not be read, its cards are described: ${error.message}`);
          return undefined;
        })
      : undefined;
    const known = { ...(plan?.facts.length ? { facts: plan.facts } : {}), ...(cards.length ? { card: cards[0] } : {}) };
    return recorded ? { ...known, ...recorded } : { ...known, pictures: cards.map((data) => ({ data })) };
  }

  private traceOf(eventId: string, most = SCENE_TICKS): VisitTick[] {
    return this.store.ticksThinned(eventId, most).flatMap((data) => {
      try {
        return [JSON.parse(data) as VisitTick];
      } catch {
        // a tick cut short (the disk full while it was written): the others still tell
        return [];
      }
    });
  }

  /**
   * The sheet of frames of a piece of an event. Of the files that have the piece, the lightest whose cut is no smaller
   * than a frame of the sheet: four seconds of a 4K stream cost seconds of a processor and give the same few pixels.
   */
  private async pieceSheet(cameraId: string, piece: ActionPiece): Promise<Uint8Array | undefined> {
    const [fromUs, toUs] = [piece.fromMs * 1000, piece.toMs * 1000];
    const files = STREAMS.flatMap((role) => this.store.segments(cameraId, role, fromUs, toUs)).map((segment) => ({
      segment,
      has: Math.min(toUs, segment.end_us) - Math.max(fromUs, segment.start_us),
      cut: Math.max(piece.box.width * segment.width, piece.box.height * segment.height),
    }));
    const most = Math.max(0, ...files.map(({ has }) => has));
    const whole = files.filter(({ has }) => has >= most * 0.9).sort((a, b) => a.segment.width - b.segment.width);
    const best = whole.find(({ cut }) => cut >= SHEET.frame) ?? whole[whole.length - 1];
    if (!best) return undefined;
    return sheetOf(this.ffmpegPath, this.store.located(best.segment), fromUs, toUs, piece.box, SHEET, this.privacyMask(cameraId));
  }

  /** The pictures of a plan out of the recording; undefined when it has none of the whole ones. */
  private async scenePictures(cameraId: string, plan: ScenePlan): Promise<Pick<EventPictures, 'pictures' | 'night'> | undefined> {
    const ffmpeg = this.ffmpegPath;
    const mask = this.privacyMask(cameraId);
    const frames = new Map<number, Uint8Array | undefined>();
    const frame = async (atMs: number) => {
      if (!frames.has(atMs)) {
        const segment = this.pictureSegmentAt(cameraId, this.roleAt(cameraId, atMs * 1000), atMs * 1000);
        // not the file before a gap or a file just begun: its last picture is of another time than the event
        const recorded = segment && segment.start_us <= atMs * 1000 + 2_000_000 && segment.end_us >= atMs * 1000 - SCENE_LATE_US;
        frames.set(atMs, recorded ? await frameAt(ffmpeg, this.store.located(segment), atMs * 1000, mask, undefined, SCENE_FRAME_WIDTH) : undefined);
      }
      return frames.get(atMs);
    };
    const clock = (atMs: number) => new Date(atMs).toLocaleTimeString('ru-RU');
    const pictures: EventPictures['pictures'] = [];
    for (const atMs of plan.whole) {
      const picture = await frame(atMs);
      if (!picture) continue;
      const data = await cropOfPicture(ffmpeg, picture, { x: 0, y: 0, width: 1, height: 1 }, atMs === plan.main ? SCENE_MAIN_WIDTH : SCENE_WIDTH);
      if (!data) continue;
      pictures.push({ data, shows: `весь кадр, ${clock(atMs)}` });
    }
    if (!pictures.length) return undefined;
    for (const { atMs, box, who, label } of plan.close) {
      const picture = await frame(atMs);
      const data = picture && (await closeOfPicture(ffmpeg, picture, widened(box, SCENE_MARGIN), SCENE_CLOSE));
      if (data) pictures.push({ data, shows: `${who} крупно, ${clock(atMs)}`, one: { who, label } });
    }
    // by the people too: a gray hall with one in red in it is as little coloured as a night picture
    let night = true;
    for (const { data } of pictures) night &&= ((await colourOfPicture(ffmpeg, data)) ?? NIGHT_COLOUR) < NIGHT_COLOUR;
    return { pictures, ...(night ? { night } : {}) };
  }

  /** Up to three stored pictures of the event: the card of each segment, else the scene. */
  private describeCards(event: RecordedEvent): Uint8Array[] {
    const dir = this.thumbDir(event.cameraId, event.id);
    // an empty file (an empty attachment, a write cut short) is no picture: it went to the model as an empty image
    const picture = (name: string): Uint8Array | undefined => {
      try {
        const data = readFileSync(join(dir, name));
        return data.length ? new Uint8Array(data) : undefined;
      } catch {
        return undefined;
      }
    };
    const out: Uint8Array[] = [];
    for (let seg = 0; seg < Math.max(1, event.segments?.length ?? 0) && out.length < 3; seg++) {
      const found = picture(`card-${seg}.jpg`) ?? picture(`strip-${seg}.jpg`);
      if (found) out.push(found);
    }
    if (!out.length) {
      const scene = picture('event.jpg');
      if (scene) out.push(scene);
    }
    return out;
  }

  private saveDescription(eventId: string, description: EventDescription): void {
    const row = this.store.event(eventId);
    if (!row) return;
    const event = { ...(JSON.parse(row.data) as RecordedEvent), ai: description };
    this.store.upsertEvent(event);
    const data = this.decorate(event, row.favorite === 1, true);
    for (const cb of this.detectionListeners) this.safeCall(this.detectionListeners, cb, { type: 'update', data });
    // the description comes after the event ended; the episode's text quotes it
    this.offerToEpisodes(data);
  }

  private async notifyDescription(event: RecordedEvent, description: EventDescription, picture: Uint8Array | undefined): Promise<void> {
    const camera = this.cameras.get(event.cameraId)?.device.name ?? event.cameraId;
    // as it is by now: a rule may have raised the event while the model looked at it
    const kept = this.store.event(event.id);
    const level = (kept && (JSON.parse(kept.data) as RecordedEvent).level) ?? event.level ?? 'green';
    await this.api.notificationManager.publish({
      title: `${camera}: ${description.title}`,
      body: description.description,
      thumbnail: picture,
      tag: `ai:${event.id}`,
      deepLink: `/cameras/${encodeURIComponent(camera)}?startTs=${event.startTime}`,
      // the list of notifications shows the colour of the event; the notice stays as quiet as it was
      data: { cameraId: event.cameraId, eventId: event.id, level },
    });
  }

  public async getClipReindexStatus(): Promise<ClipReindexStatus> {
    return { ...this.clipStatus };
  }

  public async startClipReindex(): Promise<ClipReindexStatus> {
    await this.ready;
    if (!this.clipStatus.running) void this.runClipReindex();
    return { ...this.clipStatus };
  }

  public async cancelClipReindex(): Promise<void> {
    this.clipCancel = true;
  }

  public async onClipReindex(callback: (status: ClipReindexStatus) => void): Promise<Unsubscribe> {
    this.clipListeners.add(callback);
    return () => this.clipListeners.delete(callback);
  }

  private emitClip(patch: Partial<ClipReindexStatus>): void {
    this.clipStatus = { ...this.clipStatus, ...patch };
    for (const cb of this.clipListeners) this.safeCall(this.clipListeners, cb, { ...this.clipStatus });
  }

  /** Embeds the stored pictures of events that have no vector of the current CLIP model yet. */
  private async runClipReindex(): Promise<void> {
    this.clipCancel = false;
    this.emitClip({ running: true, total: 0, done: 0, skipped: 0, error: undefined });
    try {
      const [encoder] = await this.pluginProxies<ClipEncoder>('ClipDetection');
      if (!encoder) throw new Error('Нет плагина с CLIP (ONNX, OpenVINO или CoreML)');
      const model = (await withTimeout(encoder.getTextEmbedding('a photo'))).embeddingModel;

      // an event that has a vector of the model is not this job's work: counted as skipped, the dialog said
      // "N failed" for every event that was already fine, and "up to date" never
      const pending: PendingScene[] = [];
      for (let before: number | undefined; ;) {
        const rows = this.store.events({ before, limit: 500 });
        if (!rows.length) break;
        for (const row of rows) {
          if (this.semantic.hasVectors(row.id, model)) continue;
          const ev = JSON.parse(row.data) as RecordedEvent;
          const label = String((ev.segments?.[0]?.detections?.[0] as { label?: string } | undefined)?.label ?? ev.types?.[0] ?? '');
          pending.push({ id: row.id, cameraId: row.camera_id, startTime: row.start_ms, label });
        }
        before = rows[rows.length - 1].start_ms;
        if (rows.length < 500) break;
      }
      this.emitClip({ total: pending.length, done: 0, skipped: 0 });

      // done: events that got their vector; skipped: events whose picture could not be turned into one
      let done = 0;
      let skipped = 0;
      for (let i = 0; i < pending.length && !this.clipCancel; i += CLIP_EMBED_BATCH) {
        const batch = pending.slice(i, i + CLIP_EMBED_BATCH);
        const embedded = (await this.embedScenes(encoder, batch)).length;
        done += embedded;
        skipped += batch.length - embedded;
        this.emitClip({ done, skipped });
      }
      this.emitClip({ running: false });
    } catch (error) {
      // the dialog shows it, but only while it is open: the reason must also be where it can be read afterwards
      this.logger.warn(`Search index: the re-index stopped: ${(error as Error).message}`);
      this.emitClip({ running: false, error: (error as Error).message });
    }
  }

  /** Embeds the stored pictures of `events` and files the vectors; answers the events that got one. */
  private async embedScenes(encoder: ClipEncoder, events: PendingScene[]): Promise<PendingScene[]> {
    const pictures = events.map((e) => this.eventPicture(e.cameraId, e.id));
    const usable = events.filter((_, j) => pictures[j]);
    const images = pictures.filter((p): p is Uint8Array => !!p);
    let results: Awaited<ReturnType<NonNullable<ClipEncoder['embedImages']>>> = [];
    if (images.length) results = (await withTimeout(encoder.embedImages!(images), 120_000)) ?? [];
    return usable.filter((e, j) => {
      const vector = results[j]?.embeddings?.[0]?.embedding;
      if (vector?.length) this.semantic.addScene(e, results[j]!.embeddingModel, vector);
      return !!vector?.length;
    });
  }

  /**
   * Keeps the search index complete by itself. An event gets its vector from the detection plugin only when that
   * plugin saw an object in it; an event of motion alone had none until somebody ran the re-index by hand, so the
   * search found nothing among most events of a day and nothing said why. A portion of the events without a vector
   * is embedded from their stored picture, newest first, so what just happened is found first and an old archive
   * fills in behind it.
   */
  private async indexPending(): Promise<void> {
    if (this.clipAutoBusy || this.clipStatus.running || !this.store) return;
    this.clipAutoBusy = true;
    let more = false;
    try {
      const [encoder] = await this.pluginProxies<ClipEncoder>('ClipDetection');
      // no plugin that embeds pictures: the search by description is not there at all, nothing to keep complete
      if (!encoder) return;
      const model = (await withTimeout(encoder.getTextEmbedding('a photo'))).embeddingModel;

      // the events passed over are still without a vector and come first in the list: ask for that many more, and
      // for one beyond the portion: a full portion alone does not tell whether anything is left behind it
      const ids = this.semantic.unindexed(model, CLIP_AUTO_BATCH + 1 + this.clipAutoSkipped.size).filter((id) => !this.clipAutoSkipped.has(id));
      const pending: PendingScene[] = [];
      for (const id of ids.slice(0, CLIP_AUTO_BATCH)) {
        const row = this.store.event(id);
        if (!row) continue;
        const ev = JSON.parse(row.data) as RecordedEvent;
        const label = String((ev.segments?.[0]?.detections?.[0] as { label?: string } | undefined)?.label ?? ev.types?.[0] ?? '');
        pending.push({ id: row.id, cameraId: row.camera_id, startTime: row.start_ms, label });
      }
      if (!pending.length) {
        if (this.clipAutoAdded) this.logger.log(`Search index: ${this.clipAutoAdded} event(s) added, every event with a picture can be found now`);
        this.clipAutoAdded = 0;
        this.clipProblem = undefined;
        return;
      }

      for (let i = 0; i < pending.length; i += CLIP_EMBED_BATCH) {
        const batch = pending.slice(i, i + CLIP_EMBED_BATCH);
        const indexed = new Set((await this.embedScenes(encoder, batch)).map((e) => e.id));
        this.clipAutoAdded += indexed.size;
        // an ended event without a stored picture will never have one, and a picture the plugin could not embed
        // would take the plugin's time again in every pass: both are passed over until a restart
        for (const e of batch) if (!indexed.has(e.id)) this.clipAutoSkipped.add(e.id);
      }
      this.clipProblem = undefined;
      more = ids.length > CLIP_AUTO_BATCH;
    } catch (error) {
      // nothing is passed over: the same events are tried again by the next pass
      const problem = `Search index: new events are not being added: ${(error as Error).message}`;
      if (problem !== this.clipProblem) this.logger.warn(problem);
      this.clipProblem = problem;
    } finally {
      this.clipAutoBusy = false;
    }
    // an archive that was never indexed is caught up in portions close together, not one portion per interval
    if (more && this.clipAutoTimer) {
      clearTimeout(this.clipAutoSoon);
      this.clipAutoSoon = setTimeout(() => void this.indexPending(), CLIP_AUTO_BACKLOG_MS);
    }
  }

  /** The best stored picture of an event: a segment card, else the scene. */
  private eventPicture(cameraId: string, eventId: string): Uint8Array | undefined {
    const dir = this.thumbDir(cameraId, eventId);
    for (const name of ['card-0.jpg', 'strip-0.jpg', 'event.jpg']) {
      try {
        // an empty file (an empty attachment, a write cut short) is no picture: sent to the finder, it failed the call
        const data = readFileSync(join(dir, name));
        if (data.length) return new Uint8Array(data);
      } catch {
        // next candidate
      }
    }
    return undefined;
  }

  // --------------------------------------------------------------------- faces

  public async matchFaces(embeddings: number[][], embeddingModel: string, sensitivity = 'balanced'): Promise<(FaceMatchResult | null)[]> {
    await this.ready;
    return this.faces.match(embeddings, embeddingModel, sensitivity);
  }

  /** What the server of VION 2.3.0 asks instead of matchFaces: a face that is not named says whom it came closest to. */
  public async matchFacesNearest(embeddings: number[][], embeddingModel: string, sensitivity = 'balanced'): Promise<(FaceNearestResult | null)[]> {
    await this.ready;
    return this.faces.matchNearest(embeddings, embeddingModel, sensitivity);
  }

  public async enrollFace(name: string, imageData: Uint8Array): Promise<void> {
    await this.ready;
    const [embedder] = await this.pluginProxies<FaceEmbedder>('FaceEmbedding');
    if (!embedder) throw new Error('Нет плагина распознавания лиц (ONNX, OpenVINO, CoreML или NCNN)');
    const [result] = await withTimeout(embedder.embedFaceImages([imageData]));
    if (!result?.embedding?.length) throw new Error('На фото не найдено лицо');
    this.faces.enroll(name, result.embeddingModel, result.embedding, imageData, result.quality, result.quality);
  }

  public async enrollFromEvent(name: string, unknownFaceId: string): Promise<void> {
    await this.enrollCluster(name, [unknownFaceId]);
  }

  public async enrollCluster(name: string, faceIds: string[]): Promise<void> {
    await this.ready;
    for (const sighting of this.faces.enrollUnknown(name, faceIds)) this.relabelFace(sighting, name.trim());
  }

  public async listKnownFaces(): Promise<FaceProfile[]> {
    await this.ready;
    return this.faces.knownProfiles();
  }

  public async deleteFace(name: string): Promise<void> {
    await this.ready;
    this.faces.deleteFace(name);
  }

  public async getFaceImages(name: string): Promise<FaceImageData[]> {
    await this.ready;
    return this.faces.images(name);
  }

  public async removeFaceImage(name: string, imageId: string): Promise<void> {
    await this.ready;
    this.faces.removeImage(name, imageId);
  }

  public async getUnknownFaces(limit = 500): Promise<UnknownFace[]> {
    await this.ready;
    return this.faces.listUnknown(limit, true, true);
  }

  public async listUnknownFaceMeta(limit = 500): Promise<UnknownFace[]> {
    await this.ready;
    return this.faces.listUnknown(limit, false, false);
  }

  public async getUnknownFaceThumbnails(unknownFaceIds: string[]): Promise<Record<string, Uint8Array>> {
    await this.ready;
    return this.faces.thumbnails(unknownFaceIds);
  }

  public async deleteUnknownFace(unknownFaceId: string): Promise<void> {
    await this.deleteUnknownFaces([unknownFaceId]);
  }

  public async deleteUnknownFaces(unknownFaceIds: string[]): Promise<void> {
    await this.ready;
    this.faces.deleteUnknown(unknownFaceIds);
  }

  public async deleteAllUnknownFaces(): Promise<void> {
    await this.ready;
    this.faces.deleteUnknown(this.faces.idsWhere('all'));
  }

  public async deleteUnknownFacesByCluster(clusterId: string): Promise<void> {
    await this.ready;
    this.faces.deleteUnknown(this.faces.idsWhere({ cluster: clusterId }));
  }

  public async deleteUngroupedUnknownFaces(): Promise<void> {
    await this.ready;
    this.faces.deleteUnknown(this.faces.idsWhere('ungrouped'));
  }

  public async removeFromCluster(unknownFaceId: string): Promise<void> {
    await this.removeFacesFromCluster([unknownFaceId]);
  }

  public async removeFacesFromCluster(unknownFaceIds: string[]): Promise<void> {
    await this.ready;
    this.faces.removeFromCluster(unknownFaceIds);
  }

  public async ignoreUnknownFaces(unknownFaceIds: string[]): Promise<void> {
    await this.ready;
    this.faces.ignore(unknownFaceIds);
  }

  public async ignoreUnknownFacesByCluster(clusterId: string): Promise<void> {
    await this.ready;
    this.faces.ignore(this.faces.idsWhere({ cluster: clusterId }));
  }

  public async listIgnoredFaces(): Promise<IgnoredFace[]> {
    await this.ready;
    return this.faces.listIgnored(true);
  }

  public async listIgnoredFaceMeta(): Promise<IgnoredFace[]> {
    await this.ready;
    return this.faces.listIgnored(false);
  }

  public async getIgnoredFaceThumbnails(ignoredFaceIds: string[]): Promise<Record<string, Uint8Array>> {
    await this.ready;
    return this.faces.thumbnails(ignoredFaceIds);
  }

  public async deleteIgnoredFaces(ignoredFaceIds: string[]): Promise<void> {
    await this.ready;
    this.faces.deleteUnknown(ignoredFaceIds);
  }

  /**
   * The user corrected who a face in an event is. The new name also learns from that face, so the
   * same person is recognised next time; clearing the name puts nobody's face back into the unknown list.
   */
  public async reassignEventFace(eventId: string, segIndex: number, oldName: string, newName: string, options?: { attrIndex?: number }): Promise<number> {
    await this.ready;
    const row = this.store.event(eventId);
    if (!row) return 0;
    const event = JSON.parse(row.data) as RecordedEvent;
    const attrs = (event.segments?.[segIndex]?.attributes ?? []) as FaceAttribute[];
    const indices =
      options?.attrIndex !== undefined
        ? [options.attrIndex]
        : attrs.flatMap((a, i) => (a.type === 'face' && (a.label ?? 'unknown') === (oldName || 'unknown') ? [i] : []));
    const name = newName?.trim() || 'unknown';
    let changed = 0;
    for (const attr of indices) {
      const sighting = { eventId, seg: segIndex, attr };
      if (!this.relabelFace(sighting, name)) continue;
      changed++;
      const seen = this.faces.sighting(sighting);
      if (name !== 'unknown' && seen) {
        this.faces.enroll(name, seen.model, seen.vec, this.readAttributeCrop(row.camera_id, eventId, `${segIndex}:face.${attr}`), seen.confidence, seen.quality);
        this.faces.deleteUnknownAt([sighting]);
      } else if (name === 'unknown' && seen) {
        this.faces.addUnknown({
          cameraId: row.camera_id,
          eventId,
          seg: segIndex,
          attr,
          ts: row.start_ms,
          model: seen.model,
          embedding: Array.from(seen.vec),
          confidence: seen.confidence,
          quality: seen.quality,
          jpeg: this.readAttributeCrop(row.camera_id, eventId, `${segIndex}:face.${attr}`),
        });
      }
    }
    return changed;
  }

  /** Re-matches the unknown faces against the enrolled people (after enrolling someone new). */
  public async rescanFaces(): Promise<number> {
    await this.ready;
    const found = this.faces.rescan();
    for (const s of found) this.relabelFace(s, s.identity);
    this.faces.deleteUnknownAt(found);
    return found.length;
  }

  public async getFacesRescanStatus(): Promise<FacesRescanStatus> {
    return { ...this.rescanStatus };
  }

  public async startFacesRescan(): Promise<FacesRescanStatus> {
    await this.ready;
    if (this.rescanStatus.running) return { ...this.rescanStatus };
    const emit = (patch: Partial<FacesRescanStatus>) => {
      this.rescanStatus = { ...this.rescanStatus, ...patch };
      for (const cb of this.rescanListeners) this.safeCall(this.rescanListeners, cb, { ...this.rescanStatus });
    };
    emit({ running: true, total: 1, done: 0, matched: 0 });
    setImmediate(() => {
      void this.rescanFaces()
        .then((matched) => emit({ running: false, done: 1, matched }))
        .catch(() => emit({ running: false, done: 1 }));
    });
    return { ...this.rescanStatus };
  }

  public async onFacesRescan(callback: (status: FacesRescanStatus) => void): Promise<Unsubscribe> {
    this.rescanListeners.add(callback);
    return () => this.rescanListeners.delete(callback);
  }

  public async getFacesReindexStatus(): Promise<FacesReindexStatus> {
    return { ...this.facesReindexStatus };
  }

  public async startFacesReindex(): Promise<FacesReindexStatus> {
    await this.ready;
    if (!this.facesReindexStatus.running) void this.runFacesReindex();
    return { ...this.facesReindexStatus };
  }

  public async cancelFacesReindex(): Promise<void> {
    this.facesReindexCancel = true;
  }

  public async onFacesReindex(callback: (status: FacesReindexStatus) => void): Promise<Unsubscribe> {
    this.facesReindexListeners.add(callback);
    return () => this.facesReindexListeners.delete(callback);
  }

  /** After a face-model change: embeds the enrolled pictures with the current model (old vectors stay). */
  private async runFacesReindex(): Promise<void> {
    const emit = (patch: Partial<FacesReindexStatus>) => {
      this.facesReindexStatus = { ...this.facesReindexStatus, ...patch };
      for (const cb of this.facesReindexListeners) this.safeCall(this.facesReindexListeners, cb, { ...this.facesReindexStatus });
    };
    this.facesReindexCancel = false;
    emit({ running: true, total: 0, done: 0, skipped: 0, skippedNames: [], error: undefined, embeddingModel: undefined });
    try {
      const [embedder] = await this.pluginProxies<FaceEmbedder>('FaceEmbedding');
      if (!embedder) throw new Error('Нет плагина распознавания лиц');
      const pictures = this.faces.knownPictures();
      emit({ total: pictures.length });
      let model: string | undefined;
      const skippedNames = new Set<string>();
      let done = 0;
      let skipped = 0;
      // names re-embedded in this run; a name that already had the new model before is left alone
      const touched = new Set<string>();
      for (const picture of pictures) {
        if (this.facesReindexCancel) break;
        done++;
        if (!picture.jpeg || (model && (picture.model === model || (!touched.has(picture.name) && this.faces.nameHasModel(picture.name, model))))) {
          if (!picture.jpeg) {
            skipped++;
            skippedNames.add(picture.name);
          }
          emit({ done, skipped, skippedNames: [...skippedNames] });
          continue;
        }
        const [result] = await withTimeout(embedder.embedFaceImages([picture.jpeg]));
        if (!result?.embedding?.length) {
          skipped++;
          skippedNames.add(picture.name);
        } else {
          model = result.embeddingModel;
          if (result.embeddingModel !== picture.model && (touched.has(picture.name) || !this.faces.nameHasModel(picture.name, result.embeddingModel))) {
            this.faces.addModelVector(picture.id, picture.name, result.embeddingModel, result.embedding);
            touched.add(picture.name);
          }
        }
        emit({ done, skipped, skippedNames: [...skippedNames], embeddingModel: model });
      }
      emit({ running: false });
    } catch (error) {
      emit({ running: false, error: (error as Error).message });
    }
  }

  // ----------------------------------------------------------------- helpers

  private isLiveSegment(id: number): boolean {
    return [...this.cameras.values()].some((c) => [...c.recorders.values()].some((r) => r.liveSegmentId === id));
  }

  private primaryRole(cameraId: string): string {
    const roles = [...(this.cameras.get(cameraId)?.recorders.keys() ?? [])];
    return roles.includes('high') ? 'high' : (roles[0] ?? 'high');
  }

  /** Maps a requested role to one that has recordings (scrub/preview prefer the lightest stream). */
  /**
   * The file of a stream that holds a time. The row of the file being written ends where its index was last written
   * (every few seconds, and by the time of its frames, which lag the clock as much as the camera's clock does): a time
   * past it, up to the moment, is in that file. It ended at the clock before, and the newest seconds of the archive
   * read nothing now and then.
   */
  private segmentAt(cameraId: string, role: string, tsUs: number): SegmentRow | undefined {
    const row = this.store.segmentAt(cameraId, role, tsUs);
    if (row) return row;
    const id = this.cameras.get(cameraId)?.recorders.get(role as Role)?.liveSegmentId;
    const live = id === undefined ? undefined : this.store.segment(id);
    return live && live.start_us <= tsUs && tsUs <= Date.now() * 1000 ? live : undefined;
  }

  /**
   * The file a picture of a time is read from: a file just begun has nothing in its index for the first seconds, and
   * the last picture before it stands for the moment. A place marked in the live picture is asked about in them too.
   */
  private pictureSegmentAt(cameraId: string, role: string, tsUs: number): SegmentRow | undefined {
    const segment = this.segmentAt(cameraId, role, tsUs);
    if (!segment || segment.start_us > tsUs + 2_000_000 || parseKeyframes(segment.keyframes).length) return segment;
    const before = this.store.segments(cameraId, role, tsUs - PICTURE_BEFORE_US, tsUs).filter((row) => row.id !== segment.id && parseKeyframes(row.keyframes).length);
    return before.at(-1) ?? segment;
  }

  /**
   * The stream to read a moment from: the one the camera is played from, or the best that has the time when that one
   * does not (the better picture is kept for fewer days than the light one, or it dropped while the light one went on).
   */
  private roleAt(cameraId: string, tsUs: number): string {
    const main = this.primaryRole(cameraId);
    const has = (role: string) => {
      const segment = this.segmentAt(cameraId, role, tsUs);
      return segment !== undefined && segment.start_us <= tsUs;
    };
    return has(main) ? main : (STREAMS.find((role) => role !== main && has(role)) ?? main);
  }

  /** What a camera has recorded, in whichever stream. */
  private recordedRuns(cameraId: string, startMs: number, endMs: number): RecordingSegment[] {
    const runs = STREAMS.map((role) => this.merged(cameraId, role, startMs, endMs)).filter((list) => list.length);
    return runs.length > 1 ? mergeRanges(runs.flat()) : (runs[0] ?? []);
  }

  private resolveRole(cameraId: string, requested?: string): string {
    const roles = [...(this.cameras.get(cameraId)?.recorders.keys() ?? [])] as string[];
    if (requested && roles.includes(requested)) return requested;
    if (requested === 'scrub' || requested === 'low') return roles.includes('low') ? 'low' : roles.includes('mid') ? 'mid' : this.primaryRole(cameraId);
    return this.primaryRole(cameraId);
  }

  private merged(cameraId: string, role: string, startMs: number, endMs: number, closed?: (endMs: number) => void): RecordingSegment[] {
    const live = new Set([...(this.cameras.get(cameraId)?.recorders.values() ?? [])].map((r) => r.liveSegmentId).filter((v): v is number => v !== undefined));
    const out: RecordingSegment[] = [];
    for (const seg of this.store.segments(cameraId, role, startMs * 1000, endMs * 1000)) {
      if (!parseKeyframes(seg.keyframes).length && !live.has(seg.id)) continue;
      const startTime = Math.round(seg.start_us / 1000);
      const endTime = Math.round((live.has(seg.id) ? Math.max(seg.end_us, Date.now() * 1000) : seg.end_us) / 1000);
      // A live tip can absorb all preceding files when the timeline is merged.
      if (!live.has(seg.id) && endTime > startTime && endTime >= startMs && endTime <= endMs) closed?.(endTime);
      const last = out.at(-1);
      if (last && startTime - last.endTime <= MERGE_GAP_US / 1000) {
        last.endTime = Math.max(last.endTime, endTime);
        last.liveTip = live.has(seg.id) || undefined;
      } else {
        out.push({ startTime, endTime, cameraId, ...(live.has(seg.id) ? { liveTip: true } : {}) });
      }
    }
    return out;
  }

  private filteredEvent(event: RecordedEvent, favorite: boolean, opts: GetEventsOptions): RecordedEvent | undefined {
    const result = this.decorate(event, favorite, opts.hasRecording ? true : opts.withRecordingInfo);
    if (opts.hasRecording && !result.hasRecording) return undefined;
    if (opts.withRecordingInfo === false) delete result.hasRecording;
    return result;
  }

  private decorate(event: RecordedEvent, favorite: boolean, withRecording?: boolean): RecordedEvent {
    const ev: RecordedEvent = { ...event, favorite };
    if (withRecording) ev.hasRecording = this.hasRecording(event.cameraId, event.startTime, event.endTime);
    return ev;
  }

  /** Whether there is a recording of the time, in whichever stream (until now, for an event still going on). */
  private hasRecording(cameraId: string, startMs: number, endMs: number | null | undefined): boolean {
    const main = this.primaryRole(cameraId);
    const has = (role: string) => this.store.hasSegments(cameraId, role, startMs * 1000, (endMs ?? Date.now()) * 1000);
    return has(main) || STREAMS.some((role) => role !== main && has(role));
  }

  private emitRecordingState(cameraId: string, recording: boolean): void {
    const set = this.stateListeners.get(cameraId);
    if (!set) return;
    const state: RecordingState = { cameraId, state: recording ? 'recording' : 'stopped', timestamp: Date.now() };
    for (const cb of set) this.safeCall(set, cb, state);
  }

  private pushSystemEvent(e: Omit<SystemEvent, 'id' | 'timestamp'>): void {
    const event: SystemEvent = { id: randomUUID(), timestamp: Date.now(), ...e };
    this.systemEvents.push(event);
    if (this.systemEvents.length > MAX_SYSTEM_EVENTS) this.systemEvents.shift();
    for (const cb of this.systemListeners) this.safeCall(this.systemListeners, cb, event);
  }

  /**
   * The calendar of the viewer: a formatter for the IANA zone the interface sent, or nothing for the server's own
   * zone, which is also what a name this server does not know falls back to (said once for a name).
   */
  private zoneFormat(timeZone: string | undefined): Intl.DateTimeFormat | undefined {
    if (!timeZone) return undefined;
    try {
      return new Intl.DateTimeFormat('en-US', {
        timeZone,
        calendar: 'gregory',
        numberingSystem: 'latn',
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
    } catch {
      const name = String(timeZone).slice(0, 64);
      // bounded: the name comes from the client
      if (!this.unknownZones.has(name) && this.unknownZones.size < 20) {
        this.unknownZones.add(name);
        this.logger.warn(`Unknown time zone "${name}": calendar days and export file names use the time zone of the server`);
      }
      return undefined;
    }
  }

  private cameraSlug(cameraId: string): string {
    const name = this.cameras.get(cameraId)?.device.name ?? cameraId;
    return name.replace(/[^\p{L}\p{N}_-]+/gu, '_').slice(0, 60) || 'camera';
  }

  private subscribe<T>(set: Set<(v: T) => void>, cb: (v: T) => void): Unsubscribe {
    set.add(cb);
    return () => {
      set.delete(cb);
    };
  }

  /** Remote callbacks may reject once the client is gone: drop them then. */
  private safeCall<T>(set: Set<(v: T) => void>, cb: (v: T) => void, value: T): void {
    try {
      const res = cb(value) as unknown;
      if (res && typeof (res as Promise<unknown>).catch === 'function') (res as Promise<unknown>).catch(() => set.delete(cb));
    } catch {
      set.delete(cb);
    }
  }
}

function safeDecode(key: string): string {
  try {
    return decodeURIComponent(key);
  } catch {
    return key;
  }
}

function mergeEvent(prev: RecordedEvent, next: RecordedEvent): RecordedEvent {
  // an event the server still sends as going on has no end: one written when it was taken for lost (no update for 10
  // minutes, a restart in the middle of it) stayed, and the event read as ended back then while it went on. An update
  // older than an end already written is one sent before it, read late: it does not open the event again
  const late = next.state === 'active' && prev.state === 'ended' && prev.endTime !== undefined && (next.lastUpdate ?? 0) <= prev.endTime;
  const base = next.state === 'active' && next.endTime === undefined && !late ? { ...prev, endTime: undefined } : prev;
  next = late ? { ...next, state: 'ended', endTime: prev.endTime } : next;
  let segments = [...(base.segments ?? [])];
  if (next.segmentIndex !== undefined && next.segments?.length === 1) {
    segments[next.segmentIndex] = keepPeople(segments[next.segmentIndex], next.segments[0]);
  } else if (next.segments?.length) {
    segments = next.segments.map((segment, index) => keepPeople(base.segments?.[index], segment));
  }
  const types = new Set([...(base.types ?? []), ...(next.types ?? [])]);
  // The decoder can withdraw a provisional OCR majority. Only remove the filter when its last
  // supporting segment has actually been replaced, never on a keep-alive or a partial type list.
  if (!late && next.segments?.length && types.has('license_plate') && next.types && !next.types.includes('license_plate')) {
    const hasPlate = (s: RecordedSegment) => s?.attributes?.some((a) => a.type === 'license_plate');
    if (base.segments?.some(hasPlate) && !segments.some(hasPlate) && !segments.some((s) => s?.detections?.some((d) => d.label === 'license_plate'))) {
      types.delete('license_plate');
    }
  }
  return keepLevel(prev, { ...base, ...next, segments, types: [...types] });
}

const LEVEL_RANK: Record<EventLevel, number> = { green: 0, yellow: 1, red: 2 };

/**
 * The level of an event only rises (the server never lowers it): a message read late — sent before the one that raised
 * the event — would make an alarm green again in the list, and lose the rule that raised it.
 */
function keepLevel(prev: RecordedEvent, merged: RecordedEvent): RecordedEvent {
  if (!prev.level) return merged;
  const level = LEVEL_RANK[prev.level] > LEVEL_RANK[merged.level ?? 'green'] ? prev.level : merged.level;
  const levelReasons = [...(prev.levelReasons ?? [])];
  for (const reason of merged.levelReasons ?? []) if (!levelReasons.some((kept) => kept.rule === reason.rule)) levelReasons.push(reason);
  return { ...merged, level, levelReasons };
}

/**
 * The vectors come with the update that ends a segment only: a later update of the same segment (the event's end)
 * keeps the number of its people, or its card would offer no people search.
 */
function keepPeople(prev: RecordedSegment | undefined, next: RecordedSegment): RecordedSegment {
  if (next.personVectors !== undefined || personEmbeddings(next).length || !prev?.personVectors) return next;
  return { ...next, personVectors: prev.personVectors };
}

/** Whether a filed face is known to be a picture the embedder reads. */
function isClear(face: { quality?: number }): boolean {
  return face.quality !== undefined && face.quality >= READABLE;
}

/** What a search for look-alikes is held to; the least score never falls below the bottom of the band. */
function similarScope(opts: SimilarOptions, band: [number, number]) {
  const precise = Number.isFinite(opts.precision) ? band[0] + Math.min(1, Math.max(0, Number(opts.precision))) * (band[1] - band[0]) : band[0];
  return {
    fromMs: Number.isFinite(opts.startMs) ? Number(opts.startMs) : 0,
    toMs: Number.isFinite(opts.endMs) ? Number(opts.endMs) : Number.MAX_SAFE_INTEGER,
    cameraIds: Array.isArray(opts.cameraIds) ? new Set(opts.cameraIds) : undefined,
    limit: Math.min(Math.max(Math.trunc(Number(opts.limit) || 100), 1), 500),
    minScore: Math.max(band[0], Number.isFinite(opts.minScore) ? Number(opts.minScore) : precise),
  };
}

/** Page size of an event query: the client's `limit`, within 1…500. */
function pageLimit(limit: number | undefined): number {
  return Math.min(Math.max(Number(limit) || 40, 1), 500);
}

/** The times of several streams of a camera as one list. */
function joinTimes(spans: { startTime: number; endTime: number }[]): { startTime: number; endTime: number }[] {
  const out: { startTime: number; endTime: number }[] = [];
  for (const span of spans.sort((a, b) => a.startTime - b.startTime)) {
    const last = out.at(-1);
    if (last && span.startTime <= last.endTime) last.endTime = Math.max(last.endTime, span.endTime);
    else out.push({ ...span });
  }
  return out;
}

function mergeRanges(ranges: RecordingSegment[]): RecordingSegment[] {
  const sorted = [...ranges].sort((a, b) => a.startTime - b.startTime);
  const out: RecordingSegment[] = [];
  for (const r of sorted) {
    const last = out.at(-1);
    if (last && r.startTime <= last.endTime + MERGE_GAP_US / 1000) {
      last.endTime = Math.max(last.endTime, r.endTime);
      if (r.liveTip) last.liveTip = true;
    } else out.push({ ...r });
  }
  return out;
}

/** go2rtc serves MPEG-TS next to its snapshot endpoint: `/api/frame.jpeg?src=x` -> `/api/stream.ts?src=x&video=all`. */
function go2rtcTsUrl(snapshotUrl: string | undefined): string | undefined {
  if (!snapshotUrl) return undefined;
  try {
    const url = new URL(snapshotUrl);
    const src = url.searchParams.get('src');
    if (!src || !url.pathname.endsWith('/frame.jpeg')) return undefined;
    url.pathname = url.pathname.replace(/frame\.jpeg$/, 'stream.ts');
    url.search = '';
    url.searchParams.set('src', src);
    url.searchParams.set('video', 'all');
    return url.toString();
  } catch {
    return undefined;
  }
}

function isRecordingWanted(device: CameraDevice): boolean {
  const rs = device.recordingSettings;
  const disabled = (device as unknown as { disabled?: boolean }).disabled === true;
  return !!rs?.enabled && !disabled && !!effectiveMode(rs.mode);
}

/**
 * How the recorder runs for a camera's recording mode. `adhoc` («По запросу») runs like «по событию» (the
 * pre-buffer is kept) but only a manual start records: detections do not trigger it (ingestNow).
 */
function effectiveMode(mode: string | undefined): 'continuous' | 'event' | undefined {
  if (mode === 'continuous') return 'continuous';
  if (mode === 'event' || mode === 'adhoc') return 'event';
  return undefined;
}

/**
 * The mode a camera records in, for the storage statistics: `adhoc` stays «По запросу» though it runs like «по
 * событию», and a camera whose recording is switched off, or which is disabled, is `off` whatever mode it keeps.
 */
function shownMode(device: CameraDevice | undefined): string {
  return device && isRecordingWanted(device) ? device.recordingSettings.mode : 'off';
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** The calendar date and the time of a moment: in the zone of `zone`, or in the server's own zone without one. */
function wallClock(ms: number, zone?: Intl.DateTimeFormat): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  // a formatter throws for a time that is not one
  if (!zone || !Number.isFinite(ms)) {
    const d = new Date(ms);
    return { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), hour: d.getHours(), minute: d.getMinutes(), second: d.getSeconds() };
  }
  const parts: Record<string, number> = {};
  for (const part of zone.formatToParts(ms)) parts[part.type] = Number(part.value);
  return { year: parts.year, month: parts.month, day: parts.day, hour: parts.hour, minute: parts.minute, second: parts.second };
}

/**
 * The first moment of a calendar day (a day past the end of the month is a day of the next one). In a zone it is the
 * midnight of that date read as UTC, moved back by the zone's offset. The offset is taken at that midnight and again
 * at the moment it gives, because the clock may change between the two; of the two results the day starts at the
 * earlier one that lies in the day, so a midnight skipped by a clock change starts the day an hour later.
 */
function dayStart(year: number, month: number, day: number, zone?: Intl.DateTimeFormat): number {
  if (!zone) return new Date(year, month - 1, day).getTime();
  const wall = Date.UTC(year, month - 1, day);
  const offsetAt = (ms: number) => {
    const c = wallClock(ms, zone);
    return Date.UTC(c.year, c.month - 1, c.day, c.hour, c.minute, c.second) - ms;
  };
  const first = wall - offsetAt(wall);
  const second = wall - offsetAt(first);
  const inDay = (ms: number) => ms + offsetAt(ms) >= wall;
  const [early, late] = first <= second ? [first, second] : [second, first];
  return inDay(early) ? early : late;
}

function localDay(ms: number, zone?: Intl.DateTimeFormat): string {
  const c = wallClock(ms, zone);
  return `${c.year}-${pad2(c.month)}-${pad2(c.day)}`;
}

function fileStamp(us: number, zone?: Intl.DateTimeFormat): string {
  const c = wallClock(us / 1000, zone);
  return `${c.year}-${pad2(c.month)}-${pad2(c.day)}_${pad2(c.hour)}-${pad2(c.minute)}-${pad2(c.second)}`;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * The version of the VION server this process runs under. Neither the API of the SDK nor the environment of the
 * plugin's process tells it; the process is started by the server's own runner (plugins/runtime/node/child.js,
 * `script`), and the server's package.json is above it. Undefined when there is none to read (a remote worker, an
 * install laid out otherwise).
 */
export function serverVersion(script: string | undefined): string | undefined {
  if (!script) return undefined;
  for (let dir = dirname(script), up = 0; up < 8; dir = dirname(dir), up++) {
    try {
      const pjson = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name?: unknown; version?: unknown };
      if (pjson.name === SERVER_PACKAGE) return typeof pjson.version === 'string' ? pjson.version : undefined;
    } catch {
      // no package.json here (or not one to read): the next folder up
    }
    if (dirname(dir) === dir) break;
  }
  return undefined;
}

/** `version` (x.y.z, a prerelease below its release) is `least` or later. */
function versionAtLeast(version: string, least: string): boolean {
  const parse = (v: string) => /^(\d+)\.(\d+)\.(\d+)(-.*)?$/.exec(v.trim());
  const have = parse(version);
  const need = parse(least);
  if (!have || !need) return false;
  for (let i = 1; i <= 3; i++) if (Number(have[i]) !== Number(need[i])) return Number(have[i]) > Number(need[i]);
  return !have[4];
}

/**
 * Where a segment's file lies in the archive, `<camera>/<day>/<file>`, from its stored path: relative to the
 * recordings for new rows, absolute for rows of older versions and of an archive that was moved (Store.file).
 */
function archivePlace(path: string): string {
  return path.split(/[\\/]/).slice(-3).join('/');
}

/** The free share of a disk in percent; undefined when the disk does not tell its size (some network and FUSE mounts). */
function freePercent(fs: { bavail: number; blocks: number }): number | undefined {
  const pct = (fs.bavail / fs.blocks) * 100;
  return Number.isFinite(pct) ? pct : undefined;
}
