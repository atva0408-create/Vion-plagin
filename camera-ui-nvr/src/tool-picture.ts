import type { AssistantToolImage } from '@camera.ui/sdk';

/**
 * A picture of an assistant tool's answer; the SDK has no field for whose it is. By `cameraId` the core decides whether
 * the model of the chat may see it (the camera's «Приватность»); one that names no camera is taken for the most private.
 */
export type CameraImage = AssistantToolImage & { cameraId?: string };

/** The JPEG of a camera for an answer; none when there is no picture. */
export function jpeg(data: Uint8Array | undefined, caption: string, cameraId: string | undefined): CameraImage[] {
  return data?.length ? [{ data: Buffer.from(data).toString('base64'), mimeType: 'image/jpeg', caption, ...(cameraId ? { cameraId } : {}) }] : [];
}
