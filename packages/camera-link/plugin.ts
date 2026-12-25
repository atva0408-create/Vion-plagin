import { randomUUID } from 'node:crypto';

import { asLinkError, Bridge, LinkError } from './bridge.js';
import { form, hikProfiles, mergeProfiles, nativeId, parseInput } from './forms.js';
import { Connections } from './store.js';

import type { Brand, Connection } from './bridge.js';
import type { Countries, Fields, Mode } from './forms.js';
import type { Channel, Profile } from './store.js';
import type {
  API_EVENT,
  BasePlugin,
  CameraConfig,
  CameraDevice,
  DeviceStorage,
  DiscoveredCamera,
  DiscoveryProvider,
  FormSubmitResponse,
  JsonSchema,
  LoggerService,
  PluginAPI,
  StreamingInterface,
} from '@camera-link/sdk-types';

type Transport = Pick<Bridge, 'stream' | 'discover' | 'probe' | 'revoke' | 'stop' | 'closed'>;
type Start = (connection: Connection, onClose: () => void) => Transport;
interface Choice {
  device: Profile;
  item: Channel;
  id: string;
}

const next = 'Open Cameras → Discovered and select the channels to add. Check live video and recording after adding.';
const saved = 'Connection saved. Refresh the camera list if discovery is unavailable.';

function done(title: string, value: string, description = ''): FormSubmitResponse {
  return { schema: [{ type: 'string', key: 'done', readonly: true, format: 'textarea', title, description, defaultValue: value }] };
}

function label({ device, item }: Choice): string {
  return [item.name, device.connection.mode === 'lan' ? 'RTSP' : 'P2P', 'CH ' + item.channel, device.id.slice(0, 5)].join(' · ');
}

class CameraStream implements StreamingInterface {
  constructor(private resolve: () => Promise<string>) {}
  async streamUrl(_sourceId: string): Promise<string> {
    return this.resolve();
  }
}

// The entry point supplies the SDK from its own plugin package, the bundle uses
// the host's runtime SDK. One implementation keeps discovery and renewal aligned.
export function cameraPlugin(
  brand: Brand,
  Base: typeof BasePlugin,
  events: typeof API_EVENT,
  open: Start = (config, close) => new Bridge(config, close),
  countries?: Countries,
) {
  const start: Start = ({ country, ...connection }, close) => open(country && countries ? { ...connection, server: countries.server(country) } : connection, close);
  return class CameraLink extends Base implements DiscoveryProvider {
    private readonly store: Connections;
    private profiles: Profile[];
    private readonly active = new Map<string, CameraDevice>();
    private readonly children = new Map<string, Transport>();
    private readonly verified = new Map<string, number>();
    private readonly pending = new Set<string>();
    private writing = false;
    private stopped = false;

    constructor(logger: LoggerService, api: PluginAPI, storage: DeviceStorage) {
      super(logger, api, storage);
      this.store = new Connections(api.storagePath);
      this.profiles = this.store.load();
      this.api.on(events.FINISH_LAUNCHING, () => {
        void this.publish();
      });
      this.api.on(events.SHUTDOWN, () => {
        this.stopped = true;
        for (const bridge of this.children.values()) bridge.stop();
        this.children.clear();
        this.active.clear();
      });
    }

    get storageSchema(): JsonSchema[] {
      const hik = brand === 'Hikvision';
      return [
        {
          type: 'submit',
          key: 'cloud',
          title: hik ? 'Connect Hik-Connect' : 'Connect via Dahua P2P',
          description: hik
            ? 'Find cameras and recorder channels in your Hik-Connect account. Video comes directly from the device, or through the Hik-Connect servers if its network does not allow that.'
            : 'Enter the device serial number and its own credentials, not the DMSS account.',
          onClick: (values: Fields) => this.connectForm('cloud', values),
        },
        {
          type: 'submit',
          key: 'lan',
          title: 'Connect by IP',
          description: 'Use local RTSP on the same private network as the NVR.',
          color: 'info',
          onClick: (values: Fields) => this.connectForm('lan', values),
        },
        {
          type: 'string',
          key: 'channels',
          title: 'Saved channels',
          format: 'textarea',
          description: next,
          placeholder: 'No saved channels',
          readonly: true,
          onGet: async () => this.choices().map(label).join('\n'),
        },
        {
          type: 'submit',
          key: 'check',
          title: 'Check video',
          description: 'Check that the selected channel sends video packets.',
          color: 'info',
          onClick: (values: Fields) => this.manage(false, values),
        },
        {
          type: 'submit',
          key: 'forget',
          title: 'Disconnect a channel',
          description: 'Stops access to the selected channel. Cameras and recordings stay in VION.',
          color: 'danger',
          onClick: (values: Fields) => this.manage(true, values),
        },
      ];
    }

    private lastCountry(): string | undefined {
      return this.profiles.flatMap((p) => p.connection.country ?? []).at(-1);
    }

    private choices(): Choice[] {
      return this.profiles.flatMap((device) => device.channels.map((item) => ({ device, item, id: nativeId(device, item) })));
    }

    private choice(id: unknown): Choice {
      const entry = this.choices().find((candidate) => candidate.id === id);
      if (!entry || this.stopped) throw new LinkError('stale');
      return entry;
    }

    private bridge(device: Profile): Transport {
      if (this.stopped) throw new LinkError('stale');
      const current = this.children.get(device.id);
      if (current && !current.closed) return current;
      if (this.children.size >= 64) throw new LinkError('busy');
      const link = start(device.connection, () => {
        if (this.children.get(device.id) === link) this.children.delete(device.id);
      });
      this.children.set(device.id, link);
      return link;
    }

    private stopDevice(id: string): void {
      const child = this.children.get(id);
      this.children.delete(id);
      child?.stop();
      for (const key of this.verified.keys()) if (key.startsWith(id + '-')) this.verified.delete(key);
    }

    private async dropChannel(device: Profile, item: Channel): Promise<void> {
      this.verified.delete(nativeId(device, item));
      if (!this.profiles.some((p) => p.id === device.id)) return this.stopDevice(device.id);
      try {
        await this.children.get(device.id)?.revoke(item.channel);
      } catch {
        this.logger.warn(brand, 'restarting device session after a failed channel close');
        this.stopDevice(device.id);
      }
    }

    private async publish(): Promise<boolean> {
      if (this.stopped) return false;
      try {
        await this.api.deviceManager.pushDiscoveredCameras(await this.onDiscoverCameras());
        return true;
      } catch {
        this.logger.warn(brand, 'discovery publication failed');
        return false;
      }
    }

    private async run(op: string, work: () => Promise<FormSubmitResponse>): Promise<FormSubmitResponse> {
      if (this.writing || this.pending.size) throw new LinkError('busy');
      if (this.stopped) throw new LinkError('stale');
      this.writing = true;
      const id = randomUUID().slice(0, 8);
      try {
        const result = await work();
        this.logger.log(brand, op, id, 'complete');
        return result;
      } catch (error) {
        const safe = asLinkError(error);
        this.logger.warn(brand, op, id, safe.reason, ...(safe.code === undefined ? [] : [safe.code]));
        throw safe;
      } finally {
        this.writing = false;
      }
    }

    private async connectForm(mode: Mode, values: Fields): Promise<FormSubmitResponse | void> {
      if (values.done !== undefined) return;
      if (values.username === undefined && values.password === undefined) return { schema: form(brand, mode, countries, this.lastCountry()) };
      return this.run(mode, async () => {
        const profile = parseInput(brand, mode, values, countries);
        const account = profile.connection.mode === 'discover';
        let entries: Profile[];
        let baseline = this.profiles;
        if (account) {
          const discovery = start(profile.connection, () => {});
          try {
            entries = hikProfiles(profile.connection, await discovery.discover());
          } catch (error) {
            // every server but the one of its country calls an account unknown
            const refused = asLinkError(error);
            throw countries && refused.reason === 'auth' ? new LinkError('country', refused.code) : error;
          } finally {
            discovery.stop();
          }
          if (!entries.length) return done('No cameras found', '', 'Check the account and its shared devices in Hik-Connect. Saved connections were not changed.');
          // Keep unrelated accounts and local connections. Do not retain obsolete
          // channels from the refreshed account and do not republish their IDs.
          baseline = this.profiles.filter((p) => !sameAccount(p.connection, profile.connection));
          if (baseline.some((existing) => entries.some((entry) => entry.id === existing.id))) throw new LinkError('account');
        } else {
          entries = [profile];
          const item = profile.channels[0];
          const prev = this.profiles.find((p) => p.id === profile.id);
          const reuse = !!prev && sameAccess(prev, profile);
          if (!reuse && this.children.size >= 64 && !this.children.has(profile.id)) throw new LinkError('busy');
          const updated = mergeProfiles(baseline, entries);
          const check = reuse
            ? this.bridge(profile)
            : start(profile.connection, () => {
                if (this.children.get(profile.id) === check) this.children.delete(profile.id);
              });
          try {
            await check.probe(item.channel, item.sub);
            if (this.stopped) throw new LinkError('stale');
            this.profiles = this.store.save(updated);
            if (!reuse) {
              this.stopDevice(profile.id);
              this.children.set(profile.id, check);
            } else if (prev?.channels.some((old) => old.channel === item.channel && old.sub !== item.sub)) {
              await this.dropChannel(profile, item);
            }
          } catch (error) {
            if (!reuse) check.stop();
            throw error;
          }
          this.verified.set(nativeId(profile, item), Date.now());
        }
        if (account) {
          if (this.stopped) throw new LinkError('stale');
          const previous = this.profiles;
          this.profiles = this.store.save(mergeProfiles(baseline, entries));
          for (const old of previous) {
            const current = this.profiles.find((p) => p.id === old.id);
            if (!current || !sameAccess(old, current)) this.stopDevice(old.id);
            else
              for (const item of old.channels) {
                if (!current.channels.some((ch) => ch.channel === item.channel && ch.sub === item.sub)) await this.dropChannel(old, item);
              }
          }
        }
        const published = await this.publish();
        const names = entries.flatMap((p) => p.channels.map((item) => item.name)).join('\n');
        return done(account ? 'Channels found' : 'Video received', names, published ? next : saved);
      });
    }

    private async manage(forget: boolean, values: Fields): Promise<FormSubmitResponse | void> {
      if (values.done !== undefined) return;
      const choices = this.choices();
      if (!choices.length) throw new LinkError('missing');
      if (values.selection === undefined) {
        return {
          schema: [
            {
              type: 'string',
              key: 'selection',
              title: 'Saved channel',
              defaultValue: '',
              placeholder: 'Saved channel',
              required: true,
              description: forget
                ? 'Disconnect this channel? This stops live view and new recordings. The last channel also removes the device credentials.'
                : 'Select a channel to test.',
              enum: choices.map((v) => v.id),
              enumLabels: Object.fromEntries(choices.map((v) => [v.id, label(v)])),
            },
          ],
        };
      }
      if (values.selection === '') throw new LinkError('input');
      return this.run(forget ? 'disconnect' : 'probe', async () => {
        const entry = this.choice(values.selection);
        if (!forget) {
          const codec = await this.check(entry);
          return done('Video received', label(entry) + ' · ' + codec, next);
        }
        const retained = this.profiles.map((p) => ({ ...p, channels: p.channels.filter((item) => item !== entry.item) })).filter((p) => p.channels.length);
        this.profiles = this.store.save(retained);
        await this.dropChannel(entry.device, entry.item);
        await this.publish();
        return done('Channel disconnected', entry.item.name);
      });
    }

    private async check({ device, item, id }: Choice): Promise<string> {
      const codec = await this.bridge(device).probe(item.channel, item.sub);
      if (this.choice(id).item !== item) throw new LinkError('stale');
      this.verified.set(id, Date.now());
      return codec;
    }

    async onDiscoverCameras(): Promise<DiscoveredCamera[]> {
      const added = new Set([...this.active.values()].map((d) => d.nativeId));
      return this.choices()
        .filter((c) => !added.has(c.id))
        .map(({ item, id }) => ({
          id: brand.toLowerCase() + ':' + id,
          name: item.name,
          manufacturer: brand,
          model: item.model,
        }));
    }

    async onGetCameraSettings(): Promise<[]> {
      return [];
    }

    async onAdoptCamera(found: DiscoveredCamera, _settings: Fields): Promise<CameraConfig> {
      const prefix = brand.toLowerCase() + ':';
      if (!found.id.startsWith(prefix)) throw new LinkError('stale');
      const entry = this.choice(found.id.slice(prefix.length));
      const { id, item } = entry;
      if ([...this.active.values()].some((d) => d.nativeId === id)) throw new LinkError('duplicate');
      if (this.writing || this.pending.has(id)) throw new LinkError('busy');
      this.pending.add(id);
      try {
        if (Date.now() - (this.verified.get(id) ?? 0) > 60000) await this.check(entry);
        return {
          name: item.name,
          nativeId: id,
          isCloud: false,
          info: { manufacturer: brand, model: item.model },
          // The plugin chooses the profile. Both are a camera's primary source
          // for VION, even if an operator chose the smaller remote stream.
          sources: [
            {
              name: 'Video',
              role: 'high-resolution',
              useForSnapshot: true,
              hotMode: false,
              preload: false,
              backchannelDisabled: true,
              handshakeTimeout: 45,
              timeout: 20,
            },
          ],
        };
      } catch (error) {
        throw asLinkError(error);
      } finally {
        this.pending.delete(id);
      }
    }

    async configureCameras(cameras: CameraDevice[]): Promise<void> {
      for (const camera of cameras) await this.onCameraAdded(camera);
    }

    async onCameraAdded(camera: CameraDevice): Promise<void> {
      if (this.stopped || !camera.nativeId || this.active.get(camera.id) === camera) return;
      this.active.set(camera.id, camera);
      try {
        await camera.implement(
          new CameraStream(async () => {
            if (this.active.get(camera.id) !== camera) throw new LinkError('stale');
            const { device, item } = this.choice(camera.nativeId);
            try {
              const url = await this.bridge(device).stream(item.channel, item.sub);
              if (this.active.get(camera.id) !== camera || this.choice(camera.nativeId).item !== item) throw new LinkError('stale');
              return url;
            } catch (error) {
              throw asLinkError(error);
            }
          }),
        );
        await camera.connect();
      } catch (error) {
        this.active.delete(camera.id);
        throw error;
      }
    }

    async onCameraReleased(cameraId: string): Promise<void> {
      const camera = this.active.get(cameraId);
      this.active.delete(cameraId);
      if (camera?.nativeId) {
        const id = camera.nativeId.split('-')[0];
        if (![...this.active.values()].some((d) => d.nativeId?.startsWith(id + '-'))) this.stopDevice(id);
        await this.publish();
      }
    }
  };
}

// One address can be registered on several servers of the vendor: those are different accounts. A connection
// saved before the country was asked for belongs to whoever signs in with its address.
function sameAccount(saved: Connection, login: Connection): boolean {
  return saved.mode === 'cloud' && saved.username === login.username && (!saved.country || saved.country === login.country);
}

function sameAccess(a: Profile, b: Profile): boolean {
  const x = a.connection;
  const y = b.connection;
  return x.username === y.username && x.password === y.password && x.port === y.port && x.country === y.country;
}
