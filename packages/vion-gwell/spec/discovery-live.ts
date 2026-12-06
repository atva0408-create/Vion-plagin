// The live LAN discovery: does the panel answer the 25143 broadcast? Run: npx tsx spec/discovery-live.ts
import { LanDiscovery } from '../src/netconfig.js';

for (const broadcastIp of ['255.255.255.255', '192.168.10.255']) {
  const d = new LanDiscovery({ broadcastIp, timeoutMs: 3000 });
  const found = await d.discover();
  console.log(`${broadcastIp}: ${found.length ? found.map((f) => `${f.host}:${f.port} contact=${f.contactId}`).join(', ') : '(none)'}`);
}