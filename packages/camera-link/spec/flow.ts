import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { LinkError } from '../bridge.js';
import { cameraPlugin } from '../plugin.js';
import { parseInput } from '../forms.js';
import { Connections } from '../store.js';

export async function flow(brand, base, events, countries) {
  const root = mkdtempSync(join(tmpdir(), 'vion-link-'));
  const api = new EventEmitter();
  const logs = [];
  let pushed;
  let received;
  let launched = 0;
  let probes = 0;
  let closed = 0;
  let removed = 0;
  let fail = false;
  let refuse;
  let code;
  const servers = [];
  const log = (...args) => logs.push(args);
  Object.assign(api, {
    deviceManager: {
      pushDiscoveredCameras: async (items) => {
        pushed = items;
      },
    },
    storagePath: root,
  });
  const password = 'fake-password-/?=:@';
  const deviceSerial = 'FAKE123456';
  const username = 'sample-viewer';
  const open = (conn, onClose) => {
    launched++;
    assert.equal(conn.password, password);
    servers.push(conn.server);
    return {
      closed: false,
      async probe(channel, sub) {
        probes++;
        if (fail) throw new Error('device echoed ' + password);
        assert.equal(channel === 2, sub);
        return 'H264';
      },
      async discover() {
        assert.equal(conn.mode, 'discover');
        if (refuse) throw new LinkError(refuse, code);
        const found = { Serial: deviceSerial, DeviceName: 'Garage', DeviceType: 'test', Online: true };
        return [
          { ...found, Channel: 1, Subtype: 'sub' },
          { ...found, Channel: 1, Subtype: 'main' },
          { ...found, Channel: 2, Subtype: 'sub' },
        ];
      },
      async stream(channel, sub) {
        assert.equal(channel === 2, sub);
        return 'rtsp://127.0.0.1:1234/' + channel;
      },
      async revoke(channel) {
        removed = channel;
      },
      stop() {
        if (this.closed) return;
        this.closed = true;
        closed++;
        onClose();
      },
    };
  };
  const make = cameraPlugin(brand, base, events, open, countries);
  try {
    let plugin = new make({ log, warn: log }, api, {});
    const submit = (key, payload = {}) => plugin.storageSchema.find((s) => s.key === key).onClick(payload);
    const value = { name: 'Garage', username, password, deviceSerial, quality: 'main', channel: 1, ...(countries && { country: 'RU' }) };
    assert.deepEqual(await plugin.onDiscoverCameras(), []);
    assert.equal((await submit('cloud')).schema.find((s) => s.key === 'password').format, 'password');
    for (const address of ['127.0.0.1', '169.254.169.254', '1.1.1.1', '192.168.1.1/other', 'localhost', '10.0.0.1:1234']) {
      await assert.rejects(submit('lan', { ...value, address }), /Check the address/);
    }
    assert.throws(() => parseInput(brand, 'lan', { ...value, address: '10.0.0.1', channel: 1.9 }));
    assert.throws(() => parseInput(brand, 'lan', { ...value, address: '192.168.0.1', port: 0 }));
    assert.equal(launched, 0);
    if (brand === 'Dahua') await assert.rejects(submit('cloud', { ...value, deviceSerial: 'a/../BAD' }));
    if (countries) {
      const field = (await submit('cloud')).schema[0];
      assert.equal(field.key, 'country');
      assert.equal(field.required, true);
      assert.equal(field.defaultValue, '');
      assert(field.enum.length > 200 && field.enum.every((code) => /^[A-Z]{2}$/.test(code) && field.enumLabels[code]));
      // an account is looked for only where its country keeps it: no country, no attempt anywhere
      for (const country of [undefined, '', 'XX', 'constructor', 7]) await assert.rejects(submit('cloud', { ...value, country }), /Choose the country/);
      assert.equal(launched, 0);
      // a refused sign-in names the country too, and a check asked by the service is not called a wrong password
      refuse = 'auth';
      code = 1226;
      await assert.rejects(submit('cloud', value), /country, account and password/);
      // the number the service gave is in the log, so that a refusal can be looked into
      assert.deepEqual(logs.at(-1).slice(-2), ['country', 1226]);
      code = undefined;
      refuse = 'captcha';
      await assert.rejects(submit('cloud', value), /picture code/);
      refuse = 'terminal';
      await assert.rejects(submit('cloud', value), /new device/);
      refuse = undefined;
      launched = 0;
      servers.length = 0;
    }
    const first = submit('cloud', value);
    await assert.rejects(submit('cloud', value), /progress/);
    const done = await first;
    assert.equal(done.schema[0].key, 'done');
    assert.equal(await submit('cloud', { done: 'ok' }), undefined);
    if (brand === 'Dahua') {
      await submit('cloud', { ...value, name: 'Garden', channel: 2, quality: 'sub' });
      assert.equal(launched, 1);
    }
    assert.equal(pushed.length, 2);
    const [one, two] = pushed;
    assert.equal((await submit('forget')).schema[0].defaultValue, '');
    await assert.rejects(submit('forget', { selection: '' }), /Check the address/);
    if (brand === 'Hikvision') {
      await assert.rejects(submit('cloud', { ...value, username: 'other' }), /another Hik-Connect/);
      // the same address registered in another country is another account
      await assert.rejects(submit('cloud', { ...value, country: 'DE' }), /another Hik-Connect/);
      assert.deepEqual(servers, ['apiirus.hik-connectru.com', 'apiirus.hik-connectru.com', 'apiieu.hik-connect.com']);
      // written as a person or the assistant may write it
      for (const country of ['ru', ' Russia ', 'Россия', 'Russland']) await submit('cloud', { ...value, country });
      assert(servers.slice(3).every((server) => server === 'apiirus.hik-connectru.com'));
      // asked again, the form offers the country it already knows
      assert.equal((await submit('cloud')).schema[0].defaultValue, 'RU');
    }
    assert.notEqual(one.id, two.id);
    assert.deepEqual(await plugin.onGetCameraSettings(one), []);
    await assert.rejects(plugin.onAdoptCamera({ ...one, id: 'forged' }, {}));
    const camera = await plugin.onAdoptCamera(one, {});
    assert.equal(camera.sources.length, 1);
    assert.equal(camera.sources[0].urls, undefined);
    const device = {
      id: 'cam1',
      nativeId: camera.nativeId,
      implement: async (impl) => {
        received = impl;
      },
      connect: async () => {},
    };
    await plugin.onCameraAdded(device);
    servers.length = 0;
    assert.equal(await received.streamUrl('source'), 'rtsp://127.0.0.1:1234/1');
    // live video signs in on the same server as the search
    if (countries) assert(servers.every((server) => server === 'apiirus.hik-connectru.com'));
    assert.deepEqual(await plugin.onDiscoverCameras(), [two]);
    await assert.rejects(plugin.onAdoptCamera(one, {}), /already/);
    await plugin.onCameraReleased('cam1');
    await assert.rejects(received.streamUrl('source'), /no longer/);
    assert.equal(pushed.length, 2);
    api.emit(events.SHUTDOWN);
    const file = join(root, 'camera-access', 'profiles');
    const data = readFileSync(file);
    for (const text of [password, username, deviceSerial]) {
      assert(!data.includes(text));
      assert(!JSON.stringify({ logs, done, camera, pushed }).includes(text));
    }
    plugin = new make({ log, warn: log }, api, {});
    assert.deepEqual(await plugin.onDiscoverCameras(), [one, two]);
    await plugin.configureCameras([device]);
    const choices = (await submit('check')).schema[0].enum;
    assert.equal(choices.length, 2);
    fail = true;
    await assert.rejects(submit('check', { selection: choices[0] }), (error) => !error.message.includes(password));
    await assert.rejects(submit('lan', { ...value, address: '10.3.4.5' }));
    assert.deepEqual(readFileSync(file), data);
    fail = false;
    assert.match((await submit('check', { selection: choices[1] })).schema[0].defaultValue, /H264/);
    await submit('forget', { selection: choices[0] });
    assert.equal(removed, 1);
    await assert.rejects(received.streamUrl('source'));
    await submit('forget', { selection: choices[1] });
    assert.deepEqual(pushed, []);
    assert(probes >= 3 && closed >= 2);
    writeFileSync(file, data.subarray(0, data.length - 2));
    assert.throws(() => new make({ log, warn: log }, api, {}), /plugin storage/);
    if (countries) {
      // a connection of the version before countries: used as it was until its owner signs in again, then replaced
      rmSync(file);
      const old = parseInput(brand, 'cloud', value, countries).connection;
      delete old.country;
      const saved = {
        id: one.id.split(/[:-]/)[1],
        connection: { ...old, mode: 'cloud', target: deviceSerial },
        channels: [{ channel: 9, name: 'Old', model: 'test', sub: false }],
      };
      new Connections(root).save([saved]);
      plugin = new make({ log, warn: log }, api, {});
      assert.equal((await submit('cloud')).schema[0].defaultValue, '');
      servers.length = 0;
      assert.match((await submit('check', { selection: saved.id + '-9' })).schema[0].defaultValue, /H264/);
      assert.deepEqual(servers, [undefined]);
      await submit('cloud', value);
      assert.deepEqual(await plugin.onDiscoverCameras(), [one, two]);
    }
    console.log(brand, 'PASS: forms, denied input, discovery, channel binding, duplicate, release, private storage, restart, failure, revoke');
  } finally {
    api.emit(events.SHUTDOWN);
    rmSync(root, { recursive: true, force: true });
  }
}
