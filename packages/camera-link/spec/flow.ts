import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { cameraPlugin } from '../plugin.js';
import { parseInput } from '../forms.js';

export async function flow(brand, base, events) {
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
  const make = cameraPlugin(brand, base, events, (conn, onClose) => {
    launched++;
    assert.equal(conn.password, password);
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
  });
  try {
    let plugin = new make({ log, warn: log }, api, {});
    const submit = (key, payload = {}) => plugin.storageSchema.find((s) => s.key === key).onClick(payload);
    const value = { name: 'Garage', username, password, deviceSerial, quality: 'main', channel: 1 };
    assert.deepEqual(await plugin.onDiscoverCameras(), []);
    assert.equal((await submit('cloud')).schema.find((s) => s.key === 'password').format, 'password');
    for (const address of ['127.0.0.1', '169.254.169.254', '1.1.1.1', '192.168.1.1/other', 'localhost', '10.0.0.1:1234']) {
      await assert.rejects(submit('lan', { ...value, address }), /Check the address/);
    }
    assert.throws(() => parseInput(brand, 'lan', { ...value, address: '10.0.0.1', channel: 1.9 }));
    assert.throws(() => parseInput(brand, 'lan', { ...value, address: '192.168.0.1', port: 0 }));
    assert.equal(launched, 0);
    if (brand === 'Dahua') await assert.rejects(submit('cloud', { ...value, deviceSerial: 'a/../BAD' }));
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
    if (brand === 'Hikvision') await assert.rejects(submit('cloud', { ...value, username: 'other' }), /another Hik-Connect/);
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
    assert.equal(await received.streamUrl('source'), 'rtsp://127.0.0.1:1234/1');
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
    console.log(brand, 'PASS: forms, denied input, discovery, channel binding, duplicate, release, private storage, restart, failure, revoke');
  } finally {
    api.emit(events.SHUTDOWN);
    rmSync(root, { recursive: true, force: true });
  }
}
