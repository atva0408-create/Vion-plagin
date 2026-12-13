/**
 * A visit for the house as NIKA's plugin takes it (DOOR.md 5 of the NIKA plugin): she shows on a TV that is on who came,
 * and opens the panel camera's live video herself by the go2rtc name of its stream.
 */
import type { DoorNotice } from './intercom.js';

interface StreamSource {
  urls?: { rtsp?: { base?: string } };
}

/** The part of a camera the house needs. */
export interface HouseCamera {
  id: string;
  name: string;
  highResolutionSource?: StreamSource;
  lowResolutionSource?: StreamSource;
  streamSource?: StreamSource;
}

/**
 * The go2rtc names of a camera's main and small streams, as a stream ticket takes them (`src`): the path of the
 * source's RTSP address, which the server builds from that name (`cui_<camera>_<source>`, Cyrillic as it is).
 */
export function cameraStreams(camera: HouseCamera): { main?: string; sub?: string } {
  const nameOf = (source: StreamSource | undefined): string | undefined => {
    const base = source?.urls?.rtsp?.base;
    if (!base) return undefined;
    try {
      return decodeURIComponent(new URL(base).pathname.replace(/^\/+/, '')) || undefined;
    } catch {
      return undefined;
    }
  };
  const main = nameOf(camera.highResolutionSource ?? camera.streamSource);
  const sub = nameOf(camera.lowResolutionSource);
  return { ...(main ? { main } : {}), ...(sub && sub !== main ? { sub } : {}) };
}

/** The `door` event of NIKA's plugin for a notice of the intercom; the camera when VION has it. */
export function houseEvent(notice: DoorNotice, camera: HouseCamera | undefined): Record<string, unknown> {
  return {
    kind: notice.kind,
    visit: notice.visitId,
    at: new Date(notice.at).toISOString(),
    panel: { id: notice.panel.id, name: notice.panel.name },
    ...(camera ? { camera: { id: camera.id, name: camera.name, streams: cameraStreams(camera) } } : {}),
    ...(notice.snapshot ? { snapshot: { mimeType: 'image/jpeg', data: notice.snapshot } } : {}),
    // known: whether VION recognized who rang; said with the ring only
    ...(notice.who?.length ? { who: notice.who, known: true } : notice.kind === 'ring' ? { known: false } : {}),
    ...(notice.mode ? { mode: notice.mode } : {}),
    ...(notice.rung !== undefined ? { rung: notice.rung } : {}),
    ...(notice.by ? { by: notice.by } : {}),
    ...(notice.outcome ? { outcome: notice.outcome } : {}),
    ...(notice.title ? { title: notice.title } : {}),
    ...(notice.summary ? { summary: notice.summary } : {}),
    ...(notice.spoke !== undefined ? { spoke: notice.spoke } : {}),
    // of `recorded` (DOOR.md 5a): what the visit's file holds; she asks for the file itself with door_clip
    ...(notice.recording ? { recording: notice.recording } : {}),
  };
}
