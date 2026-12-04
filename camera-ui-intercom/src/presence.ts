/**
 * Whether someone stands at a panel, from its camera's analytics: the «rang and ran» check before the agent answers.
 *
 * A person detected now or a moment ago, any face (an unknown one too), or an event of the camera still going on
 * (motion, a person). A visitor at the panel's own camera stands close and still: an RV-3430 showed one face-on at
 * its button for minutes (2026-12-01) while its person detector found nobody and only the motion event went on, and
 * the agent hung up on a real visitor as «nobody there». Someone who pressed and ran ends that event when the
 * motion's timeout runs out, so the check still catches them.
 */
export interface PanelSight {
  /** the object sensors of the camera report a person now */
  personNow: boolean;
  /** the last time the camera's events showed a person or a face */
  personAt?: number;
  /** events of the camera still going on */
  activeEvents: number;
  /** the camera has object detection at all: without it nothing can be said */
  canSee: boolean;
}

export function someoneAtPanel(sight: PanelSight, now: number, withinMs: number): boolean | undefined {
  if (sight.personNow) return true;
  if (sight.personAt !== undefined && now - sight.personAt < withinMs) return true;
  if (sight.activeEvents > 0) return true;
  return sight.canSee || sight.personAt !== undefined ? false : undefined;
}

/** Keeps the camera's events that still go on, after one of its messages. */
export function trackEvent(active: Set<string>, type: string, event: { id: string; state?: string }): void {
  if (type === 'end' || event.state === 'ended') active.delete(event.id);
  else active.add(event.id);
}

/** A segment shows someone: a person, or a face of any one (an unknown face too). */
export function segmentShowsSomeone(segment: { detections?: { label?: string }[]; attributes?: { type?: string }[] }): boolean {
  return (segment.detections ?? []).some((d) => d.label === 'person') || (segment.attributes ?? []).some((a) => a.type === 'face');
}
