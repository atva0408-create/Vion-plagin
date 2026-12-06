// The live probe against the real clouds: the houses, the device lists and the relays — nothing secret printed.
//   npx tsx spec/live.ts [houseId]
import { readFile } from 'node:fs/promises';

import { FileStore, RubetekHomeClient, type RubetekTokens } from '../src/index.js';

const TOKENS_PATH = 'D:/xvc/nvr/rubetek/secret/tokens.json';

const tokens = JSON.parse(await readFile(TOKENS_PATH, 'utf8')) as RubetekTokens;
const store = new FileStore(TOKENS_PATH);
const client = await RubetekHomeClient.open({ tokens, store });
await client.auth.refresh();

const houses = await client.getHouses();
const wanted = process.argv[2];
for (const house of houses) {
  if (wanted && house.id !== wanted) continue;
  console.log(`house ${house.id} — ${house.name}${house.address ? ` (${house.address})` : ''}`);
  const devices = await client.getHouseDevices(house.id);
  for (const d of devices) {
    console.log(`  [${d.deviceClass}/${d.type}] ${d.name ?? d.id} — online: ${d.online ?? '?'}, room: ${d.room ?? '-'}`);
  }
  const relays = await client.getRelays(house.id).catch(() => []);
  console.log(`  relays: ${relays.length}${relays.length ? ` — ${relays.map((r) => r.name).join(', ')}` : ''}`);
}