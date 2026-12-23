import { API_EVENT, BasePlugin } from '@camera.ui/sdk';

import { callHaTool, HA_TOOLS } from './assistant.js';
import { commandToService } from './controls.js';
import { HaClient, linkTarget, resolveTarget } from './ha.js';
import { asGrant, asHomeActor, callFor, HomeBook, HomeError, isAdmin, isInternal, mayControl, mayOpenPage, mayView, NO_GRANT, pagesOf } from './home.js';
import { entityDisplayName } from './mapping.js';
import { HaNotifier } from './notifier.js';
import { applyEntityState, createImportedSensor, entityUnavailable, importableSensorType } from './sensors.js';

import type {
  AdoptedSensor,
  AssistantToolContext,
  AssistantToolProvider,
  AssistantToolResult,
  AssistantToolSpec,
  DeviceStorage,
  DiscoveredSensor,
  JsonSchema,
  LoggerService,
  Notification,
  NotifierDevice,
  NotifierInterface,
  PluginAPI,
  Sensor,
  SensorDiscoveryProvider,
} from '@camera.ui/sdk';
import type { HaAssistantHost, HaEntity } from './assistant.js';
import type { CommandFn, ControlKind } from './controls.js';
import type { HomeActor, HomeDevice, HomeGrant, HomePage, HomePicture, HomeRoom } from './home.js';
import type { HaConnectionTarget } from './ha.js';
import type { ImportedSensor } from './sensors.js';
import type { HaConfig, HaDevice, HaRegistryEntry, HaRegistryEvent, HaState, StorageValues } from './types.js';

// 'camera.ui' is kept so devices announced by older servers are still recognised as our own
const OWN_MANUFACTURERS = new Set(['VION', 'camera.ui']);
const OWN_PLATFORM = 'cameraui';
const OWN_ID_PREFIX = 'cameraui_';
const RESYNC_INTERVAL_MS = 15 * 60_000;
/** a burst of changes in the registries (a device added brings a dozen entities) is read once */
const RESYNC_SOON_MS = 2_000;
/** VION Home is Home Assistant with this component in it */
const VION_HOME_COMPONENT = 'bighome';
/** a lamp tells its new state within this time after the service is done; a slower one arrives with the next question */
const COMMAND_ECHO_MS = 1_500;

/** the address of the home for an add-on of it */
const SUPERVISOR = 'http://supervisor';

type RuntimeSensor = Sensor<any, any, any>;

/** The VION Home bound to the server by a code (the server's link/home/plugin.ts). */
interface HomeLink {
  bound: boolean;
  url?: string;
  token?: string;
}

interface BoundSensor {
  nativeId: string;
  imported: ImportedSensor;
  entityId?: string;
}

interface Registry {
  byId: Map<string, HaRegistryEntry>;
  byEntityId: Map<string, HaRegistryEntry>;
  areas: Map<string, string>;
  devices: Map<string, HaDevice>;
}

type Resolution = 'connected' | 'unavailable' | 'removed' | 'legacy';

/** The answer to the page. `same`: nothing has changed since the number it asked with. */
export interface HomeStateAnswer extends Partial<HomePicture> {
  connected: boolean;
  problem?: 'not_configured' | 'connecting' | 'token' | 'network';
  vionHome: boolean;
  name?: string;
  version?: string;
  /** the address of the home, for the link of an admin */
  url?: string;
  /** bound by a code: no address and token are kept here */
  linked?: true;
  admin: boolean;
  /** an admin has given this user something to see */
  granted: boolean;
  /** this user may open the pages of the home itself */
  page: boolean;
  rev: number;
  same?: true;
}

export interface HomeAccessAnswer {
  grants: Record<string, HomeGrant>;
  rooms: HomeRoom[];
  devices: Pick<HomeDevice, 'id' | 'name' | 'room' | 'kind' | 'guarded'>[];
}

/** For the server alone: it shows the home in a window and does not tell the address. */
export interface HomePageAnswer {
  url: string;
  pages: HomePage[];
}

export default class HomeAssistant extends BasePlugin<StorageValues> implements NotifierInterface, SensorDiscoveryProvider, AssistantToolProvider {
  private client?: HaClient;
  private target?: HaConnectionTarget;
  private bound = new Map<string, BoundSensor>();
  private byEntityId = new Map<string, BoundSensor>();
  private registry?: Registry;
  private lastStates = new Map<string, HaState>();
  private legacyLogged = false;
  private lastSummary?: string;
  private resyncInterval?: NodeJS.Timeout;
  private reconnectTimer?: NodeJS.Timeout;
  /** the server was asked where the home is; until then «not connected» would be a guess */
  private looked = false;
  /** the home is the one bound to the server by a code */
  private linked = false;
  private starts = 0;
  private linkWatch?: { unsubscribe(): void };
  private resyncTimer?: NodeJS.Timeout;
  private config?: HaConfig;
  /** the news that came while the whole home was being read: newer than what was read */
  private meanwhile?: Map<string, HaState | null>;
  private book = new HomeBook((entityId) => this.placeOf(entityId));
  private echoes = new Set<(entityId: string) => void>();
  private notifier = new HaNotifier(this.storage, this.logger, () => this.client);

  constructor(logger: LoggerService, api: PluginAPI, storage: DeviceStorage<StorageValues>) {
    super(logger, api, storage);

    this.api.on(API_EVENT.FINISH_LAUNCHING, () => {
      this.watchLink();
      void this.start();
    });
    this.api.on(API_EVENT.SHUTDOWN, () => {
      this.linkWatch?.unsubscribe();
      void this.stop();
    });
  }

  get storageSchema(): JsonSchema[] {
    return [
      {
        type: 'boolean',
        key: 'debug',
        title: 'Debug',
        description: 'Enable debug mode',
        required: false,
        defaultValue: false,
        store: true,
      },
      {
        type: 'string',
        key: 'host',
        title: 'Address of the home',
        description:
          'VION Home or Home Assistant with its port, for example http://homeassistant.local:8123. ' +
          'Leave empty when the home is connected by a code or VION runs as Home Assistant add-on.',
        required: false,
        store: true,
        onSet: async () => this.reconnectSoon(),
      },
      {
        type: 'string',
        key: 'token',
        title: 'Access Token',
        description:
          'Long-lived access token: in VION Home or Home Assistant open your profile, Security, Create token. ' +
          'Leave empty when the home is connected by a code or VION runs as Home Assistant add-on.',
        format: 'password',
        required: false,
        store: true,
        onSet: async () => this.reconnectSoon(),
      },
      {
        type: 'string',
        key: 'excludeEntities',
        title: 'Excluded Entities',
        description: 'Comma-separated entity ids that should not be offered for adoption.',
        required: false,
        store: true,
      },
      {
        type: 'string',
        key: 'assistantDomains',
        title: 'Assistant Domains',
        description:
          'The VION assistant can call services of scenes, scripts, automations, lights, switches, covers, climate, media players and notify. ' +
          'Comma-separated further domains it may call, for example fan, vacuum. Each call is confirmed in the chat.',
        required: false,
        store: true,
      },
    ];
  }

  // ---- assistant: the entities and a service call (src/assistant.ts) ----------------------------------------------

  assistantTools(): AssistantToolSpec[] {
    return HA_TOOLS;
  }

  async callAssistantTool(name: string, input: Record<string, unknown>, ctx: AssistantToolContext): Promise<AssistantToolResult> {
    return callHaTool(this.assistantHost(), name, input, ctx);
  }

  private assistantHost(): HaAssistantHost {
    return {
      connected: () => Boolean(this.client?.connected),
      entities: async () => {
        const client = this.client;
        if (!client) return [];
        const [states, registry] = await Promise.all([client.fetchStates(), this.loadRegistry(client)]);
        return states.map((state): HaEntity => {
          const area = areaName(registry, registry.byEntityId.get(state.entity_id));
          return { entityId: state.entity_id, name: entityDisplayName(state), state: state.state, ...(area ? { area } : {}) };
        });
      },
      extraDomains: () =>
        (this.storage.values.assistantDomains ?? '')
          .split(',')
          .map((domain) => domain.trim().toLowerCase())
          .filter(Boolean),
      callService: async (domain, service, data) => {
        if (!this.client) throw new Error('Home Assistant is not connected');
        await this.client.callService(domain, service, data);
      },
    };
  }

  // ---- the page «VION Home»: the server's /api/vion-home calls these with the user of the session (home.ts) --------

  async homeState(who: unknown, since?: unknown): Promise<HomeStateAnswer> {
    const actor = asHomeActor(who);
    const grant = this.grantOf(actor);
    const admin = isAdmin(actor);
    const own = this.linked ? undefined : this.ownTarget;
    const configured = this.linked || !this.looked || Boolean(own);
    const connected = Boolean(this.client?.connected) && this.book.size > 0;
    const base: HomeStateAnswer = {
      connected,
      ...(connected ? {} : { problem: configured ? (this.client?.problem ?? 'connecting') : 'not_configured' }),
      vionHome: this.config?.components?.includes(VION_HOME_COMPONENT) ?? false,
      ...(this.config?.location_name ? { name: this.config.location_name } : {}),
      ...(admin && this.config?.version ? { version: this.config.version } : {}),
      ...(admin && own && !own.apiUrl.startsWith(SUPERVISOR) ? { url: own.apiUrl.replace(/\/api$/, '') } : {}),
      ...(this.linked ? { linked: true as const } : {}),
      admin,
      granted: admin || grant.all || grant.rooms.length > 0 || grant.devices.length > 0,
      page: Boolean(this.pageAddress) && mayOpenPage(actor, grant),
      rev: this.book.rev,
    };
    if (since === this.book.rev) return { ...base, same: true };
    return { ...base, ...this.book.picture(actor, grant) };
  }

  async homeCommand(who: unknown, entityId: unknown, action: unknown, value?: unknown): Promise<{ device?: HomeDevice }> {
    const actor = asHomeActor(who);
    const grant = this.grantOf(actor);
    const device = typeof entityId === 'string' ? this.book.get(entityId) : undefined;
    // a device the user may not see is not there for them: the answer does not tell it exists
    if (!device || !mayView(actor, grant, device)) throw new HomeError('not_found', 'no such device');
    if (!mayControl(actor, grant, device)) throw new HomeError('forbidden', `you may not switch ${device.name}`);
    const client = this.client;
    if (!client?.connected) throw new HomeError('unavailable', 'VION Home does not answer');
    const call = callFor(device, String(action), value);

    const by = `${actor.name || actor.userId}: ${device.name} (${device.id}) ${String(action)}${typeof value === 'number' ? ` ${value}` : ''}`;
    const echo = this.echoOf(device.id);
    try {
      await client.callService(call.domain, call.service, call.data);
    } catch (error) {
      echo.cancel();
      this.logger.warn(`${by}: not done, ${error instanceof Error ? error.message : String(error)}`);
      throw new HomeError('unavailable', `${device.name}: VION Home did not carry it out`);
    }
    this.logger.log(by);
    await echo.heard;
    const now = this.book.get(device.id);
    return now ? { device: now } : {};
  }

  /** Where the home itself answers, for the window of VION. An add-on of the home has none: VION stands in the home already. */
  private get pageAddress(): string | undefined {
    const { apiUrl } = this.target ?? {};
    return apiUrl && !apiUrl.startsWith(SUPERVISOR) ? apiUrl.replace(/\/api$/, '') : undefined;
  }

  /** `list`: the pages of its menu too, asked of the home itself. */
  async homePage(who: unknown, list?: unknown): Promise<HomePageAnswer> {
    const actor = asHomeActor(who);
    if (!mayOpenPage(actor, this.grantOf(actor))) throw new HomeError('forbidden', 'the home itself is not open to you');
    const url = this.pageAddress;
    if (!url) throw new HomeError('not_found', 'the home has no page to show');
    if (list !== true) return { url, pages: [] };
    if (!this.client?.connected) throw new HomeError('unavailable', 'VION Home is not connected');
    return { url, pages: pagesOf(await this.client.fetchPanels()) };
  }

  async homeAccess(who: unknown): Promise<HomeAccessAnswer> {
    const actor = this.adminOnly(who);
    const { devices, rooms } = this.book.picture(actor, NO_GRANT);
    const grants = Object.fromEntries(Object.entries(this.storage.values.homeAccess ?? {}).map(([id, grant]) => [id, asGrant(grant)]));
    return { grants, rooms, devices: devices.map(({ id, name, room, kind, guarded }) => ({ id, name, ...(room ? { room } : {}), kind, guarded })) };
  }

  /** What a user may see and switch; an empty grant takes everything back. */
  async homeSetAccess(who: unknown, userId: unknown, value: unknown): Promise<HomeGrant> {
    const actor = this.adminOnly(who);
    if (typeof userId !== 'string' || !userId || userId.length > 64) throw new HomeError('invalid', 'whose access');
    const grant = asGrant(value);
    const grants = new Map(Object.entries(this.storage.values.homeAccess ?? {}));
    if (grant.all || grant.rooms.length || grant.devices.length || grant.page) grants.set(userId, grant);
    else grants.delete(userId);
    this.storage.values.homeAccess = Object.fromEntries(grants);
    await this.storage.save();
    this.logger.log(`${actor.name || actor.userId} changed what the user ${userId} may do at home`);
    return grant;
  }

  private adminOnly(who: unknown): HomeActor {
    const actor = asHomeActor(who);
    if (!isAdmin(actor)) throw new HomeError('forbidden', 'only an administrator can do this');
    return actor;
  }

  private grantOf(actor: HomeActor): HomeGrant {
    const kept = this.storage.values.homeAccess;
    return kept && Object.hasOwn(kept, actor.userId) ? asGrant(kept[actor.userId]) : NO_GRANT;
  }

  // ---- where the home is ------------------------------------------------------------------------------------------

  private get ownAddress(): boolean {
    return Boolean(this.storage.values.host && this.storage.values.token);
  }

  /** Entered in the settings, or the home VION is an add-on of. */
  private get ownTarget(): HaConnectionTarget | undefined {
    return resolveTarget({ host: this.storage.values.host, token: this.storage.values.token });
  }

  /** An address entered here comes first, then the home bound by a code, then the one VION is an add-on of. */
  private async findTarget(): Promise<{ target?: HaConnectionTarget; linked: boolean }> {
    if (!this.ownAddress) {
      const link = await this.homeLink();
      if (link?.bound && link.url) return { target: linkTarget(link.url, () => this.linkKey()), linked: true };
    }
    return { target: this.ownTarget, linked: false };
  }

  /** Undefined on a VION server from before the link, and when the server does not answer. */
  private async homeLink(): Promise<HomeLink | undefined> {
    const core = this.api.coreManager as unknown as { homeLink?: () => Promise<HomeLink> };
    try {
      return await core.homeLink?.();
    } catch (error) {
      this.logger.debug('The connected home was not asked for:', error);
      return undefined;
    }
  }

  private async linkKey(): Promise<string> {
    const core = this.api.coreManager as unknown as { homeLink: () => Promise<HomeLink> };
    const { token } = await core.homeLink();
    if (!token) throw new Error('VION Home is not connected');
    return token;
  }

  /** The home bound by a code connected, left, or was unbound. */
  private watchLink(): void {
    const events = (this.api.coreManager as unknown as { onEvent?: { subscribe?(next: (event: { type?: string; data?: unknown }) => void): { unsubscribe(): void } } })
      .onEvent;
    this.linkWatch = events?.subscribe?.((event) => {
      if (event.type !== 'homeLinkChanged' || this.ownAddress) return;
      const { connected } = (event.data ?? {}) as { connected?: boolean };
      if (!this.linked) {
        this.reconnectSoon();
      } else if (connected) {
        this.client?.retryNow();
      } else {
        // away for now: what was known of it stays on the page; unbound: nothing of it does
        void this.homeLink().then((link) => {
          if (link && !link.bound) this.reconnectSoon();
        });
      }
    });
  }

  /** Whether an entity is shown at home, and in which room; ours that VION itself passed on never comes back. */
  private placeOf(entityId: string): { shown: boolean; room?: string } {
    const registry = this.registry;
    if (!registry) return { shown: false };
    const entry = registry.byEntityId.get(entityId);
    if (isInternal(entry) || this.isExcluded(entityId) || this.isOwnEntity(registry, entityId)) return { shown: false };
    const room = areaIdOf(registry, entry);
    return { shown: true, ...(room ? { room } : {}) };
  }

  /** The first news of the device after a command, or the end of the wait: the page is answered with how it stands now. */
  private echoOf(entityId: string): { heard: Promise<void>; cancel: () => void } {
    let done = () => {};
    const heard = new Promise<void>((resolve) => {
      const listener = (id: string) => {
        if (id === entityId) done();
      };
      const timer = setTimeout(() => done(), COMMAND_ECHO_MS);
      done = () => {
        clearTimeout(timer);
        this.echoes.delete(listener);
        resolve();
      };
      this.echoes.add(listener);
    });
    return { heard, cancel: () => done() };
  }

  async getDevices(ownerUserIds: string[]): Promise<NotifierDevice[]> {
    return this.notifier.getDevices(ownerUserIds);
  }

  async getDevice(deviceId: string): Promise<NotifierDevice | null> {
    return this.notifier.getDevice(deviceId);
  }

  async sendNotification(deviceIds: string[], n: Notification): Promise<void> {
    return this.notifier.sendNotification(deviceIds, n);
  }

  async registerDevice(): Promise<NotifierDevice> {
    return this.notifier.registerDevice();
  }

  async revokeDevice(deviceId: string): Promise<void> {
    return this.notifier.revokeDevice(deviceId);
  }

  async updateDevice(deviceId: string, patch: Record<string, unknown>): Promise<NotifierDevice | null> {
    return this.notifier.updateDevice(deviceId, patch);
  }

  async notificationSettings(): Promise<JsonSchema[] | undefined> {
    return this.notifier.notificationSettings();
  }

  async configureCameras(): Promise<void> {}

  async onCameraAdded(): Promise<void> {}

  async onCameraReleased(): Promise<void> {}

  async onDiscoverSensors(): Promise<DiscoveredSensor[]> {
    const client = this.client;
    if (!client?.connected) return [];

    let registry: Registry;
    try {
      registry = await this.loadRegistry(client);
    } catch (error) {
      this.logger.warn('Could not load the Home Assistant registry, discovery is paused:', error);
      return [];
    }
    const states = await client.fetchStates();
    this.rememberStates(states);

    const result: DiscoveredSensor[] = [];
    for (const state of states) {
      const entityId = state.entity_id;
      if (this.isOwnEntity(registry, entityId) || this.isExcluded(entityId)) continue;
      const type = importableSensorType(state);
      if (!type) continue;
      const entry = registry.byEntityId.get(entityId);
      result.push({ id: entry?.id ?? entityId, address: entityId, name: entityDisplayName(state), type, room: areaName(registry, entry) });
    }
    return result;
  }

  async configureAdoptedSensors(records: AdoptedSensor[]): Promise<RuntimeSensor[]> {
    const sensors: RuntimeSensor[] = [];
    for (const record of records) {
      const bound = this.bind(record);
      if (bound) sensors.push(bound.imported.sensor);
    }
    if (this.registry && this.client?.connected) this.resolveAll(this.registry);
    return sensors;
  }

  async onSensorAdopted(record: AdoptedSensor): Promise<RuntimeSensor> {
    const bound = this.bind(record);
    if (!bound) throw new Error(`No sensor type for "${record.name}" (${record.type})`);
    if (this.registry && this.client?.connected) this.resolve(bound, this.registry);
    return bound.imported.sensor;
  }

  async onSensorUnadopted(nativeId: string): Promise<void> {
    const bound = this.bound.get(nativeId);
    if (!bound) return;
    this.detach(bound);
    this.bound.delete(nativeId);
  }

  private bind(record: AdoptedSensor): BoundSensor | undefined {
    const imported = createImportedSensor({ type: record.type, name: record.name, nativeId: record.nativeId, address: record.address }, (kind) =>
      this.commandFor(record.nativeId, kind),
    );
    if (!imported) {
      this.logger.warn(`No sensor type for adopted "${record.name}" (${record.type}), it stays disconnected`);
      return undefined;
    }
    imported.sensor.setSourceState('unavailable');
    const bound: BoundSensor = { nativeId: record.nativeId, imported };
    this.bound.set(record.nativeId, bound);
    if (this.storage.values.debug) this.logger.log(`Adopted ${record.address ?? record.nativeId} as ${record.type} sensor`);
    return bound;
  }

  private commandFor(nativeId: string, kind: ControlKind): CommandFn {
    // a command not carried out is thrown: the server tells whoever gave it. Dropped and logged, it was answered
    // «done» to the assistant and the page while Home Assistant was never asked or said no
    return async (property, value) => {
      const entityId = this.bound.get(nativeId)?.entityId;
      if (!entityId) throw new Error('The entity is not found in Home Assistant');
      if (!this.client) throw new Error('Home Assistant is not connected');
      const call = commandToService(kind, entityId, property, value);
      if (!call) throw new Error(`${property} of ${entityId} is not sent to Home Assistant`);
      try {
        await this.client.callService(call.domain, call.service, call.data ?? {});
      } catch (error) {
        this.logger.error(`Command for ${entityId} failed:`, error);
        throw error;
      }
      return call.value;
    };
  }

  private async start(): Promise<void> {
    const turn = ++this.starts;
    const { target, linked } = await this.findTarget();
    // stopped, or started again with other settings, while the server was asked
    if (turn !== this.starts) return;
    this.looked = true;
    this.linked = linked;
    this.target = target;
    if (!target) {
      this.logger.warn('No home is connected: enter the address and the access token, or connect VION Home by a code');
      return;
    }

    this.client = new HaClient(target, this.logger, {
      onStateChanged: (entityId, state) => this.handleStateChanged(entityId, state),
      onRegistryUpdated: (event) => {
        this.handleRegistryUpdated(event);
        this.resyncSoon();
      },
      onPlacesUpdated: () => this.resyncSoon(),
      onConnected: () => this.syncEntities(),
      onDisconnected: () => this.markAllUnavailable(),
    });
    this.client.connect();
    this.resyncInterval = setInterval(() => this.syncEntities(), RESYNC_INTERVAL_MS);
  }

  private async stop(): Promise<void> {
    this.starts++;
    if (this.resyncInterval) clearInterval(this.resyncInterval);
    this.resyncInterval = undefined;
    if (this.resyncTimer) clearTimeout(this.resyncTimer);
    this.resyncTimer = undefined;
    this.client?.stop();
    this.client = undefined;
    this.looked = false;
    this.linked = false;
    this.target = undefined;
    // another address may be another home: nothing of the old one is shown as the new one's
    this.config = undefined;
    this.registry = undefined;
    this.book.replace([], []);
  }

  private reconnectSoon(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.logger.log('The connection to the home changed, connecting again');
      this.stop().then(() => this.start());
    }, 500);
  }

  private resyncSoon(): void {
    this.resyncTimer ??= setTimeout(() => {
      this.resyncTimer = undefined;
      void this.syncEntities();
    }, RESYNC_SOON_MS);
  }

  private async syncEntities(): Promise<void> {
    const client = this.client;
    if (!client?.connected) return;

    const meanwhile = (this.meanwhile = new Map<string, HaState | null>());
    let states: HaState[];
    try {
      states = await client.fetchStates();
    } catch (error) {
      this.markAllUnavailable();
      this.logger.error('Home Assistant sync failed:', error);
      return;
    }
    this.rememberStates(states);
    await this.notifier.refreshTargets(states);

    let registry: Registry;
    try {
      registry = await this.loadRegistry(client);
    } catch (error) {
      this.markAllUnavailable();
      this.logger.warn('Could not load the Home Assistant entity registry, adopted entities stay unavailable until the next sync:', error);
      return;
    }
    if (this.client !== client) return;
    this.resolveAll(registry);
    this.config = await client.fetchConfig().catch(() => this.config);
    this.book.replace(
      states,
      [...registry.areas].map(([id, name]) => ({ id, name })),
    );
    for (const [entityId, state] of meanwhile) this.book.update(entityId, state);
    if (this.meanwhile === meanwhile) this.meanwhile = undefined;
  }

  private async loadRegistry(client: HaClient): Promise<Registry> {
    const [entries, areas, devices] = await Promise.all([client.fetchEntityRegistry(), client.fetchAreaRegistry(), client.fetchDeviceRegistry()]);
    const registry: Registry = {
      byId: new Map(entries.map((entry) => [entry.id, entry])),
      byEntityId: new Map(entries.map((entry) => [entry.entity_id, entry])),
      areas: new Map(areas.map((area) => [area.area_id, area.name])),
      devices: new Map(devices.map((device) => [device.id, device])),
    };
    this.registry = registry;
    return registry;
  }

  private resolveAll(registry: Registry): void {
    const counts: Record<Resolution, number> = { connected: 0, unavailable: 0, removed: 0, legacy: 0 };
    for (const bound of this.bound.values()) counts[this.resolve(bound, registry)]++;

    if (counts.legacy > 0 && !this.legacyLogged) {
      this.legacyLogged = true;
      // prettier-ignore
      this.logger.warn(
        `${counts.legacy} adopted entities still carry the identity from plugin 1.0.11 and are marked as removed. ` +
        'Delete them on the sensors page and adopt the entities again.',
      );
    }

    const summary = `${this.bound.size} adopted entities: ${counts.connected} connected, ${counts.unavailable} unavailable, ${counts.removed + counts.legacy} removed`;
    if (summary !== this.lastSummary) {
      this.lastSummary = summary;
      this.logger.log(`Home Assistant sync: ${summary}`);
    }
  }

  private resolve(bound: BoundSensor, registry: Registry): Resolution {
    const sensor = bound.imported.sensor;
    const entry = registry.byId.get(bound.nativeId);
    let entityId = entry?.entity_id;

    if (!entry && bound.nativeId.includes('.')) {
      if (registry.byEntityId.has(bound.nativeId)) {
        this.detach(bound);
        sensor.setSourceState('removed');
        return 'legacy';
      }
      if (this.lastStates.has(bound.nativeId)) entityId = bound.nativeId;
    }

    if (!entityId) {
      this.detach(bound);
      sensor.setSourceState('removed');
      return 'removed';
    }

    this.attach(bound, entityId);
    const state = this.lastStates.get(entityId);
    if (!state) {
      sensor.setSourceState('unavailable');
      return 'unavailable';
    }
    return this.applyState(bound, state, false);
  }

  private applyState(bound: BoundSensor, state: HaState, live: boolean): 'connected' | 'unavailable' {
    if (entityUnavailable(bound.imported, state)) {
      bound.imported.sensor.setSourceState('unavailable');
      return 'unavailable';
    }
    applyEntityState(bound.imported, state, live);
    bound.imported.sensor.setSourceState('connected');
    return 'connected';
  }

  private attach(bound: BoundSensor, entityId: string): void {
    if (bound.entityId === entityId) return;
    this.detach(bound);
    bound.entityId = entityId;
    this.byEntityId.set(entityId, bound);
    bound.imported.sensor.setAddress(entityId);
  }

  private detach(bound: BoundSensor): void {
    if (bound.entityId && this.byEntityId.get(bound.entityId) === bound) this.byEntityId.delete(bound.entityId);
    bound.entityId = undefined;
  }

  private markAllUnavailable(): void {
    this.lastSummary = undefined;
    for (const bound of this.bound.values()) {
      if (bound.entityId) bound.imported.sensor.setSourceState('unavailable');
    }
  }

  private handleStateChanged(entityId: string, state: HaState | null): void {
    this.meanwhile?.set(entityId, state);
    this.book.update(entityId, state);
    for (const heard of [...this.echoes]) heard(entityId);
    const bound = this.byEntityId.get(entityId);
    if (state && (bound || importableSensorType(state))) {
      this.lastStates.set(entityId, state);
    } else if (!state) {
      this.lastStates.delete(entityId);
    }
    if (!bound) return;

    if (!state) {
      bound.imported.sensor.setSourceState('unavailable');
      return;
    }
    this.applyState(bound, state, true);
  }

  private handleRegistryUpdated(event: HaRegistryEvent): void {
    const registry = this.registry;

    if (event.action === 'remove') {
      const entry = registry?.byEntityId.get(event.entity_id);
      if (registry && entry) {
        registry.byEntityId.delete(event.entity_id);
        registry.byId.delete(entry.id);
      }
      const bound = this.byEntityId.get(event.entity_id);
      if (!bound) return;
      this.detach(bound);
      bound.imported.sensor.setSourceState('removed');
      this.logger.log(`${event.entity_id} was removed in Home Assistant`);
      return;
    }

    if (event.action === 'update' && event.old_entity_id && event.old_entity_id !== event.entity_id) {
      const entry = registry?.byEntityId.get(event.old_entity_id);
      if (registry && entry) {
        registry.byEntityId.delete(event.old_entity_id);
        entry.entity_id = event.entity_id;
        registry.byEntityId.set(event.entity_id, entry);
      }
      const bound = this.byEntityId.get(event.old_entity_id);
      if (!bound) return;
      this.attach(bound, event.entity_id);
      const state = this.lastStates.get(event.entity_id);
      if (state) this.applyState(bound, state, false);
      this.logger.log(`${event.old_entity_id} was renamed to ${event.entity_id} in Home Assistant`);
    }
  }

  private rememberStates(states: HaState[]): void {
    const relevant = states.filter((state) => this.byEntityId.has(state.entity_id) || importableSensorType(state));
    this.lastStates = new Map(relevant.map((state) => [state.entity_id, state]));
  }

  private isOwnEntity(registry: Registry, entityId: string): boolean {
    const entry = registry.byEntityId.get(entityId);
    if (entry?.platform === OWN_PLATFORM) return true;
    const device = entry?.device_id ? registry.devices.get(entry.device_id) : undefined;
    if (!device) return false;
    if (device.manufacturer && OWN_MANUFACTURERS.has(device.manufacturer)) return true;
    return device.identifiers?.some(([domain, id]) => domain === OWN_PLATFORM || (typeof id === 'string' && id.startsWith(OWN_ID_PREFIX))) ?? false;
  }

  private isExcluded(entityId: string): boolean {
    const raw = this.storage.values.excludeEntities;
    if (!raw) return false;
    return raw
      .split(',')
      .map((item) => item.trim())
      .includes(entityId);
  }
}

function areaIdOf(registry: Registry, entry: HaRegistryEntry | undefined): string | undefined {
  if (!entry) return undefined;
  return entry.area_id ?? (entry.device_id ? registry.devices.get(entry.device_id)?.area_id : undefined) ?? undefined;
}

function areaName(registry: Registry, entry: HaRegistryEntry | undefined): string | undefined {
  const areaId = areaIdOf(registry, entry);
  return areaId ? registry.areas.get(areaId) : undefined;
}
