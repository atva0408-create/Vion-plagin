import assert from 'node:assert/strict';
import test from 'node:test';
import { releaseOrder } from './publish-release.mjs';

const plugin = 'camera-ui-reolink';
const name = '@vionvision/' + plugin;
const version = '0.1.1';
const sub = name + '-linux-x64';
const artifact = (meta) => ({ meta: { name, version, ...meta } });
const main = artifact({ optionalDependencies: { [sub]: version } });
const platform = artifact({ name: sub });
const order = (files) => releaseOrder(files, plugin, version);

test('a single plugin and all declared platforms publish in dependency order', () => {
  assert.deepEqual(order([artifact()]), [artifact()]);
  assert.deepEqual(order([main, platform]), [platform, main]);
});

test('rejects duplicate, substituted, missing and additional packages before publishing', () => {
  for (const files of [[], [main], [artifact(), platform], [artifact(), artifact()], [artifact({ name: '@vionvision/server' })],
    [main, artifact({ name: sub, version: '0.1.0' })], [artifact({ optionalDependencies: { [sub]: '*' } }), platform]])
    assert.throws(() => order(files));
});

test('does not accept an archive changing registry, access or version', () => {
  for (const meta of [{ publishConfig: { registry: 'https://other.invalid' } }, { private: true }, { version: '1.0.0' }])
    assert.throws(() => order([artifact(meta)]));
  assert.throws(() => releaseOrder([artifact()], 'camera-ui-../other', version));
  assert.throws(() => releaseOrder([artifact()], plugin, '0.1.1-broken'));
});

test('supports explicit alpha and beta dist tags', () => {
  for (const suffix of ['-alpha.1', '-beta.2']) {
    const file = artifact({ version: version + suffix });
    assert.deepEqual(releaseOrder([file], plugin, version + suffix), [file]);
  }
});

test('the Hikvision rename permits only the agreed VION package', () => {
  const file = artifact({ name: '@vionvision/vion-hikvision' });
  assert.deepEqual(releaseOrder([file], 'vion-hikvision', version), [file]);
  assert.throws(() => releaseOrder([file], 'camera-ui-hikvision', version));
  assert.throws(() => releaseOrder([artifact({ name: '@vionvision/vion-other' })], 'vion-other', version));
});
