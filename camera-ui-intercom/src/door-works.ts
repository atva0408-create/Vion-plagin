/**
 * The hardware of the doors: a lock, a relay, an output of the panel, a gate control; and what a contact or a control
 * says of them. What may be sent and when is decided before (passage.ts, intercom.ts); this only sends and reads.
 */
import { GarageState, LockState } from '@camera.ui/sdk';

import { contactOf } from './passage.js';

import type { DoorResult } from './intercom.js';
import type { DoorFacts, Position } from './passage.js';
import type { PanelEngine } from './panels/engine.js';
import type { DoorVia, Panel, PanelDoor } from './types.js';

/** What is needed of a sensor of VION. */
export interface DoorSensor {
  id: string;
  connected: boolean;
  getValue(property: string): unknown;
  updateValue(property: string, value: unknown): unknown;
}

export interface DoorHardware {
  sensor(id: string): DoorSensor | undefined;
  engine(panelId: string): Pick<PanelEngine, 'open'> | undefined;
  /** when the panel itself last said that its door opened */
  openedAt(panelId: string): number | undefined;
  /** the plugin's own lock of a panel's door: it shows what was sent */
  lock(panelId: string, doorId: string): { reflect(value: LockState): Promise<void> } | undefined;
}

/** A door counts as opened when its contact or lock says so within this. */
const CONFIRM_MS = 10_000;
const LOOK_EVERY_MS = 250;
/** A relay stays off this long between two presses: the board of a gate takes them as one otherwise. */
const PULSE_GAP_MS = 400;
const NO_SENSOR: DoorResult = { result: 'failed', error: 'the sensor of the door is not available' };

const GARAGE_POSITION: Record<GarageState, Position> = {
  [GarageState.Open]: 'open',
  [GarageState.Closed]: 'closed',
  [GarageState.Opening]: 'opening',
  [GarageState.Closing]: 'closing',
  [GarageState.Stopped]: 'stopped',
};

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class DoorWorks {
  /** relays pressed now, by their sensor */
  private pulses = new Map<string, NodeJS.Timeout>();

  constructor(
    private readonly hardware: DoorHardware,
    private readonly confirmMs = CONFIRM_MS,
  ) {}

  /** Opens by the door's way and waits for the door to say it opened. */
  async open(panel: Panel, door: PanelDoor): Promise<DoorResult> {
    const started = Date.now();
    const via = door.via;
    try {
      if (via.kind === 'panel') {
        const sent = await this.pulse(panel, via);
        if (sent.result === 'failed') return sent;
        const lock = this.hardware.lock(panel.id, door.id);
        void lock?.reflect(LockState.Unsecured);
        setTimeout(() => void lock?.reflect(LockState.Secured), Math.max(door.relockSeconds, 3) * 1000).unref();
        return await this.confirm(panel, door, () => (this.hardware.openedAt(panel.id) ?? 0) >= started);
      }
      if (via.kind === 'switch') {
        const sent = await this.pulse(panel, via);
        // a relay tells nothing of the door: with no contact there is no answer to wait for
        if (sent.result === 'failed' || this.facts(panel, door).contactOpen === undefined) return sent;
        return await this.confirm(panel, door, () => false);
      }
      const sensor = this.hardware.sensor(via.sensorId);
      if (!sensor) return NO_SENSOR;
      if (via.kind === 'garage') {
        await sensor.updateValue('targetState', GarageState.Open);
        return await this.confirm(panel, door, () => [GarageState.Open, GarageState.Opening].includes(sensor.getValue('currentState') as GarageState));
      }
      await sensor.updateValue('targetState', LockState.Unsecured);
      if (door.relockSeconds > 0) setTimeout(() => void sensor.updateValue('targetState', LockState.Secured), door.relockSeconds * 1000).unref();
      return await this.confirm(panel, door, () => sensor.getValue('currentState') === LockState.Unsecured);
    } catch (error) {
      return { result: 'failed', error: (error as Error).message };
    }
  }

  /** "Close" to a gate that takes it: its control, its own output for closing, or its one button. */
  async close(panel: Panel, door: PanelDoor): Promise<DoorResult> {
    if (door.via.kind === 'garage') {
      const sensor = this.hardware.sensor(door.via.sensorId);
      if (!sensor) return NO_SENSOR;
      await sensor.updateValue('targetState', GarageState.Closed);
      return { result: 'sent' };
    }
    const via = door.closing === 'separate' ? door.closeVia : door.closing === 'same' ? door.via : undefined;
    return via ? this.pulse(panel, via) : { result: 'failed', error: 'no output closes this gate' };
  }

  async stop(panel: Panel, door: PanelDoor): Promise<DoorResult> {
    return door.closing === 'same' ? this.pulse(panel, door.via) : { result: 'failed', error: 'no output stops this gate' };
  }

  /** One pulse of a relay or of the panel's output. A pulse during the last one of the same relay is a press of its own. */
  private async pulse(panel: Panel, via: DoorVia): Promise<DoorResult> {
    if (via.kind === 'panel') {
      const engine = this.hardware.engine(panel.id);
      if (!engine) return { result: 'failed', error: 'the panel is not connected' };
      const result = await engine.open(via.doorKey);
      return result.ok ? { result: 'sent' } : { result: 'failed', error: result.error ?? `status ${result.status}` };
    }
    const sensor = this.hardware.sensor(via.sensorId);
    if (!sensor || via.kind !== 'switch') return NO_SENSOR;
    const running = this.pulses.get(sensor.id);
    if (running) {
      clearTimeout(running);
      await sensor.updateValue('on', false);
      await pause(PULSE_GAP_MS);
    }
    await sensor.updateValue('on', true);
    const timer = setTimeout(() => {
      this.pulses.delete(sensor.id);
      void sensor.updateValue('on', false);
    }, via.pulseSeconds * 1000);
    this.pulses.set(sensor.id, timer);
    return { result: 'sent' };
  }

  /** What the door's contact or control says now; a sensor that is away says nothing (its last word may be old). */
  facts(panel: Panel, door: PanelDoor): DoorFacts {
    const sensorOf = (id: string | undefined) => {
      const sensor = id ? this.hardware.sensor(id) : undefined;
      return sensor?.connected ? sensor : undefined;
    };
    const control = door.via.kind === 'garage' ? sensorOf(door.via.sensorId) : undefined;
    const position = control ? GARAGE_POSITION[control.getValue('currentState') as GarageState] : undefined;
    const contact = sensorOf(contactOf(panel, door))?.getValue('detected');
    return {
      ...(typeof contact === 'boolean' ? { contactOpen: contact } : {}),
      ...(position ? { position } : {}),
      ...(control?.getValue('obstructionDetected') === true ? { obstructed: true } : {}),
    };
  }

  /** "Confirmed" when the door's contact opened or the check holds within ten seconds; else the command went out unconfirmed. */
  private async confirm(panel: Panel, door: PanelDoor, check: () => boolean): Promise<DoorResult> {
    const end = Date.now() + this.confirmMs;
    while (Date.now() < end) {
      if (check() || this.facts(panel, door).contactOpen === true) return { result: 'confirmed' };
      await pause(LOOK_EVERY_MS);
    }
    return { result: 'sent' };
  }
}
