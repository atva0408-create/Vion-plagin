/**
 * Gates set up in words: "add the gate, relay 2 opens it, the contact on the leaf is Ворота закрыты". The assistant
 * names panels, cameras and devices as people do; here the names become the same input the page Plugins → Intercom →
 * Panels sends, and it passes the same checks (inputs.ts checkPanel).
 */
import { IntercomError } from './access.js';
import { contactOf, kindOf } from './passage.js';

import type { PanelWorld } from './inputs.js';
import type { DoorVia, Panel, PanelDoor } from './types.js';

const DEVICES: Record<string, string> = { lock: 'lock', switch: 'relay', garage: 'gate control', contact: 'contact' };
const fold = (value: string) => value.trim().toLowerCase();
const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
const given = (input: Record<string, unknown>, key: string) => input[key] !== undefined && input[key] !== null;

/** What the user named, by its id or its name; two of one name are told apart by the id. */
function find<T extends { id: string; name: string }>(items: T[], ref: string, what: string): T {
  const byId = items.find((item) => item.id === ref);
  if (byId) return byId;
  const same = items.filter((item) => fold(item.name) === fold(ref));
  if (same.length === 1) return same[0];
  if (same.length) throw new IntercomError('invalid', `${what}: several are called "${ref}", give the id: ${same.map((item) => item.id).join(', ')}`);
  throw new IntercomError('invalid', `${what}: no "${ref}"; intercom_setup lists them`);
}

const outputsOf = (panel: Pick<Panel, 'driver'> | undefined, world: PanelWorld) =>
  (panel?.driver ? (world.profile(panel.driver.profileId)?.doors ?? []) : []).map((door) => ({ id: door.key, name: door.name }));

function viaName(via: DoorVia | undefined, panel: Panel, world: PanelWorld): string | undefined {
  if (!via) return undefined;
  if (via.kind === 'panel') return `output of the panel: ${outputsOf(panel, world).find((o) => o.id === via.doorKey)?.name ?? via.doorKey}`;
  const sensor = world.sensors.find((s) => s.id === via.sensorId);
  return sensor ? `${DEVICES[via.kind]}: ${sensor.name}` : `${DEVICES[via.kind]}: removed`;
}

export function panelView(panel: Panel, world: PanelWorld): Record<string, unknown> {
  const outputs = outputsOf(panel, world);
  return {
    id: panel.id,
    name: panel.name,
    camera: world.cameras.find((camera) => camera.id === panel.cameraId)?.name,
    enabled: panel.enabled,
    rings: Boolean(panel.driver) || panel.doorbellSensorIds.length > 0,
    openByPlate: panel.openByPlate === true,
    unknownCars: panel.unknownCars === true,
    plateZone: panel.plateZone,
    outputs: outputs.length ? outputs.map((output) => output.name) : undefined,
    doors: panel.doors.map((door) => {
      const contact = contactOf(panel, door);
      return {
        id: door.id,
        name: door.name,
        kind: kindOf(door),
        opens: viaName(door.via, panel, world),
        closing: door.closing,
        closes: viaName(door.closeVia, panel, world),
        contact: contact && (world.sensors.find((sensor) => sensor.id === contact)?.name ?? 'removed'),
        travelSeconds: door.travelSeconds,
        leftOpenMinutes: door.leftOpenMinutes,
      };
    }),
  };
}

/** How every panel is set up, and what a new gate can be made of. */
export function setupView(panels: Panel[], world: PanelWorld): Record<string, unknown> {
  return {
    panels: panels.map((panel) => panelView(panel, world)),
    cameras: world.cameras.map(({ id, name }) => ({ id, name })),
    devices: world.sensors.filter((sensor) => DEVICES[sensor.type]).map((sensor) => ({ id: sensor.id, name: sensor.name, is: DEVICES[sensor.type] })),
  };
}

/** The output the user named: a lock, a relay or a gate control of any extension, or an output of the panel itself. */
function viaOf(ref: string, kinds: DoorVia['kind'][], pulseSeconds: number, panel: Panel | undefined, world: PanelWorld, what: string): DoorVia {
  const outputs = kinds.includes('panel') ? outputsOf(panel, world).map((output) => ({ ...output, type: 'panel' })) : [];
  const found = find([...outputs, ...world.sensors.filter((sensor) => kinds.includes(sensor.type as DoorVia['kind']))], ref, what);
  if (found.type === 'panel') return { kind: 'panel', doorKey: found.id };
  return found.type === 'switch' ? { kind: 'switch', sensorId: found.id, pulseSeconds } : { kind: found.type as 'lock' | 'garage', sensorId: found.id };
}

const pulseOf = (input: Record<string, unknown>, via: DoorVia | undefined) =>
  given(input, 'pulseSeconds') ? Number(input.pulseSeconds) : via?.kind === 'switch' ? via.pulseSeconds : 3;

/** The door as it will be: what was named changes, the rest stays. */
function changed(door: Partial<PanelDoor>, input: Record<string, unknown>, panel: Panel | undefined, world: PanelWorld): Partial<PanelDoor> {
  const next: Partial<PanelDoor> = { ...door };
  if (text(input.name)) next.name = text(input.name);
  if (given(input, 'kind')) next.kind = input.kind as PanelDoor['kind'];
  if (text(input.opens)) next.via = viaOf(text(input.opens)!, ['lock', 'switch', 'garage', 'panel'], pulseOf(input, door.via), panel, world, 'opens');
  else if (given(input, 'pulseSeconds') && next.via?.kind === 'switch') next.via = { ...next.via, pulseSeconds: Number(input.pulseSeconds) };
  if (text(input.closes)) {
    next.closeVia = viaOf(text(input.closes)!, ['switch', 'panel'], pulseOf(input, door.closeVia), panel, world, 'closes') as PanelDoor['closeVia'];
    next.closing = 'separate';
  }
  if (given(input, 'closing')) next.closing = input.closing as PanelDoor['closing'];
  if (next.closing !== 'separate') delete next.closeVia;
  if (typeof input.contact === 'string') {
    if (text(input.contact))
      next.contactSensorId = find(
        world.sensors.filter((sensor) => sensor.type === 'contact'),
        text(input.contact)!,
        'contact',
      ).id;
    else delete next.contactSensorId;
  }
  // 0 takes the value away: the usual time of the gate, no notice
  for (const key of ['travelSeconds', 'leftOpenMinutes'] as const) {
    if (!given(input, key)) continue;
    if (Number(input[key]) === 0) delete next[key];
    else next[key] = Number(input[key]);
  }
  return next;
}

/** What is asked, as the input of `savePanel`: a door of a panel changed, added or removed, or a gate at a camera. */
export function gateInput(input: Record<string, unknown>, panels: Panel[], world: PanelWorld): Record<string, unknown> {
  const options = {
    ...(typeof input.openByPlate === 'boolean' ? { openByPlate: input.openByPlate } : {}),
    ...(typeof input.unknownCars === 'boolean' ? { unknownCars: input.unknownCars } : {}),
    ...(typeof input.plateZone === 'string' ? { plateZone: input.plateZone } : {}),
  };
  const panelRef = text(input.panel);
  if (!panelRef) {
    const camera = text(input.camera);
    if (!camera) throw new IntercomError('invalid', 'panel: the panel whose gate it is; or camera: the camera that sees the gate, for a gate with no door panel');
    if (!text(input.name)) throw new IntercomError('invalid', 'name: what the new gate is called');
    if (!text(input.opens)) throw new IntercomError('invalid', 'opens: the relay, the lock or the gate control that opens it');
    const { id: cameraId } = find(world.cameras, camera, 'camera');
    return { name: text(input.name), cameraId, doors: [changed({ kind: 'gate' }, input, undefined, world)], ...options };
  }
  const panel = find(panels, panelRef, 'panel');
  // one contact stood for the whole panel before 0.4.0: each door keeps the one it had, whatever is added beside it
  const doors: Partial<PanelDoor>[] = panel.doors.map((door) => {
    const contactSensorId = contactOf(panel, door);
    return { ...door, ...(contactSensorId ? { contactSensorId } : {}) };
  });
  const save = (next: Partial<PanelDoor>[]) => ({ id: panel.id, doors: next, ...(panel.contactSensorId ? { contactSensorId: '' } : {}), ...options });
  const doorRef = text(input.door);
  if (doorRef) {
    const { id } = find(panel.doors, doorRef, 'door');
    if (input.remove === true) return save(doors.filter((door) => door.id !== id));
    return save(doors.map((door) => (door.id === id ? changed(door, input, panel, world) : door)));
  }
  if (input.remove === true) throw new IntercomError('invalid', 'door: which one to remove');
  if (text(input.opens)) {
    if (!text(input.name)) throw new IntercomError('invalid', 'name: what the new gate is called');
    return save([...doors, changed({ kind: 'gate' }, input, panel, world)]);
  }
  if (!Object.keys(options).length) throw new IntercomError('invalid', 'door: which one to change; or name and opens for a new one');
  return { id: panel.id, ...options };
}
