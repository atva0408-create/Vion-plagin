// Unicast discovery to the panel: does it answer 25143 when addressed directly, behind the repeater?
//   npx tsx spec/discovery-unicast.ts [host]
import { createSocket } from 'node:dgram';

import { buildSearchRequest, parseSearchReply } from '../src/netconfig.js';

const host = process.argv[2] ?? '192.168.10.214';
const socket = createSocket('udp4');
await new Promise<void>((res) => socket.bind(0, () => res()));
const request = buildSearchRequest();
socket.send(request, 0, request.length, 25143, host);
const reply = await Promise.race([
  new Promise<Buffer | null>((res) => socket.once('message', (m) => res(m))),
  new Promise<null>((res) => setTimeout(() => res(null), 3000)),
]);
console.log(`unicast ${host}:25143 —`, reply ? JSON.stringify(parseSearchReply(Uint8Array.from(reply), host)) : '(silent)');
socket.close();