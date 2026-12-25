import { API_EVENT, BasePlugin } from '@camera.ui/sdk';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { flow } from '../../packages/camera-link/spec/flow.js';
import { countries } from '../src/countries.js';

const codes = Object.keys(countries.enumLabels);
assert.equal(countries.server('RU'), 'apiirus.hik-connectru.com');
assert.equal(countries.server('US'), 'apiius.hik-connect.com');
assert.equal(countries.server('KZ'), 'apiisgp.hik-connect.com');
assert.equal(countries.server('BY'), 'apiieu.hik-connect.com');
// the password goes to these servers: nothing but the two domains of Hik-Connect
for (const code of codes) assert.match(countries.server(code), /^[a-z]+\.hik-connect(?:ru)?\.com$/);
assert.deepEqual(
  codes.filter((code) => countries.server(code).endsWith('.hik-connectru.com')),
  ['RU'],
);
for (const language of ['en', 'ru', 'de']) {
  const texts = JSON.parse(readFileSync(new URL('../i18n/' + language + '.json', import.meta.url), 'utf8'));
  const names = codes.map((code) => texts[countries.enumLabels[code]]);
  assert.equal(new Set(names.filter(Boolean)).size, codes.length, language + ': every country has a name of its own');
}

await flow('Hikvision', BasePlugin, API_EVENT, countries);
