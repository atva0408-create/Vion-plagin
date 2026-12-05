// NIKA at the door (DOOR.md) against a NIKA on a real socket (spec/fake-nika.ts): her model only when her hello says she
// serves it; an answer of her model in the chunks of VION's assistant (text, tool calls, usage), her refusal, her
// silence, a request too long for the link; a phrase in her voice put together from parts in any order, a part lost,
// fewer samples than she counted, a sound cut inside a sample; the ring for the house with its snapshot kept in the line.
// Run: npx tsx spec/door.spec.ts
import assert from 'node:assert/strict';

import { doorMessage, generate, modelIdOf, modelSpecs, purposeOf, synthesize } from '../src/door.js';
import { FakeNika } from './fake-nika.js';
import { NikaLink } from '../src/link.js';
import { MAX_LINE, framedBytes, newToken } from '../src/protocol.js';

import type { AssistantModelChunk, AssistantModelRequest } from '@camera.ui/sdk';
import type { FakeNikaOptions } from './fake-nika.js';
import type { LinkHost, PairedNika } from '../src/link.js';
import type { Message } from '../src/protocol.js';

const VION = 'vion-test';
const LLM = { name: 'gpt-6-luna', vision: true, toolCalling: false, structuredOutput: true, contextTokens: 128000 };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const cases: [string, () => Promise<void> | void][] = [];
const test = (name: string, run: () => Promise<void> | void) => cases.push([name, run]);

async function connected(options: FakeNikaOptions): Promise<{ nika: FakeNika; link: NikaLink }> {
  const token = newToken();
  const nika = new FakeNika({ ...options, tokens: new Map([[VION, token]]) });
  await nika.listen();
  const paired: PairedNika = { id: nika.id, name: 'Ника', room: 'Детская', token, speaks: true, pairedAt: 0 };
  const host: LinkHost = {
    vionId: VION,
    log: () => undefined,
    address: async () => ({ host: '127.0.0.1', port: nika.port }),
    offer: (): Message => ({ t: 'offer', commands: [] }),
    onCall: async () => ({ ok: true }),
    onChange: () => undefined,
    onForgotten: () => undefined,
  };
  const link = new NikaLink(paired, host);
  link.start();
  for (const end = Date.now() + 5000; !link.online && Date.now() < end;) await sleep(10);
  assert.ok(link.online, 'the link did not come up');
  return { nika, link };
}

async function done(nika: FakeNika, link: NikaLink): Promise<void> {
  link.stop();
  await nika.close();
}

const request = (extra: Partial<AssistantModelRequest> = {}): AssistantModelRequest => ({
  modelId: 'nika-nika-test-1',
  system: ['Ты отвечаешь посетителю у двери. Ответ JSON {"say": "..."}.'],
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Здравствуйте, я курьер.' }] }],
  tools: [{ name: 'open_door', description: 'open', inputSchema: { type: 'object' } }],
  outputSchema: { type: 'object', properties: { say: { type: 'string' } }, required: ['say'] },
  ...extra,
});

async function chunksOf(gen: AsyncGenerator<AssistantModelChunk>): Promise<AssistantModelChunk[]> {
  const out: AssistantModelChunk[] = [];
  for await (const chunk of gen) out.push(chunk);
  return out;
}

const pcm = (values: number[]) => {
  const b = Buffer.alloc(values.length * 2);
  values.forEach((v, i) => b.writeInt16LE(v, i * 2));
  return b.toString('base64');
};

test('a NIKA whose hello says nothing of the door is no model; one that serves llm is, with what her model can', async () => {
  const old = await connected({});
  assert.equal(old.link.serves('llm'), false);
  assert.deepEqual(modelSpecs([old.link]), []);
  await done(old.nika, old.link);

  const nika = await connected({ serves: ['llm', 'tts'], llm: LLM });
  const [spec] = modelSpecs([nika.link]);
  assert.equal(spec?.id, modelIdOf(nika.nika.id));
  assert.match(spec!.name, /Ника \(gpt-6-luna\)/);
  assert.deepEqual([spec!.vision, spec!.toolCalling, spec!.structuredOutput, spec!.contextTokens], [true, false, true, 128000]);
  assert.equal(nika.link.serves('tts'), true);
  await done(nika.nika, nika.link);
});

test('her answer comes as the chunks of the assistant: the whole text of the ack, tool calls, usage, then done', async () => {
  let asked: Message | undefined;
  const { nika, link } = await connected({
    serves: ['llm'],
    llm: { ...LLM, toolCalling: true },
    door: {
      llm: (message) => {
        asked = message;
        return [
          { t: 'llm_delta', seq: 0, text: '{"say": "Здра' },
          { t: 'ack', ok: true, text: '{"say": "Здравствуйте!"}', toolCalls: [{ id: 'c1', name: 'open_door', arguments: { door: 'main' } }], finish: 'tool_calls', usage: { promptTokens: 120, completionTokens: 9 } },
        ];
      },
    },
  });
  const chunks = await chunksOf(generate(link, request(), { language: 'ru', timeoutMs: 3000 }));
  assert.deepEqual(chunks, [
    { type: 'text', delta: '{"say": "Здравствуйте!"}' },
    { type: 'tool_call', call: { id: 'c1', name: 'open_door', arguments: { door: 'main' } } },
    { type: 'usage', promptTokens: 120, completionTokens: 9 },
    { type: 'done', finish: 'tool_calls' },
  ]);
  // the request went as the host made it: system, messages, schema, tools (her model calls tools), the deadline
  assert.equal(asked?.t, 'llm');
  assert.deepEqual(asked?.system, request().system);
  assert.deepEqual(asked?.outputSchema, request().outputSchema);
  assert.equal((asked?.tools as unknown[]).length, 1);
  assert.equal(asked?.timeoutMs, 3000);
  await done(nika, link);
});

test("a request says what it is for, so her door rule touches the agent's turns only", async () => {
  const of = (system: string) => purposeOf({ system: ['VION assistant.', system] });
  assert.equal(of('You are the voice at the door of a private home, speaking to a visitor.'), 'door');
  assert.equal(of("Retell the owner's words to a visitor at the door as one short polite phrase in Russian"), 'owner');
  assert.equal(of('You write for the owners of a home what happened at their door panel "Калитка".'), 'summary');
  assert.equal(of('Describe in Russian who is at the door in this picture, in one short phrase'), 'describe');
  assert.equal(of('Ты помощник дома.'), 'chat');
  let asked: Message | undefined;
  const { nika, link } = await connected({ serves: ['llm'], llm: LLM, door: { llm: (m) => ((asked = m), [{ t: 'ack', ok: true, text: '{"say": "Да"}' }]) } });
  await chunksOf(generate(link, request({ system: ["Retell the owner's words to a visitor at the door as one phrase."] }), { language: 'ru', timeoutMs: 3000 }));
  assert.equal(asked?.purpose, 'owner');
  await done(nika, link);
});

test('a model that calls no tools gets none; her refusal and her silence end the answer with an error the host acts on', async () => {
  let tools: unknown;
  const busy = await connected({ serves: ['llm'], llm: LLM, door: { llm: (m) => ((tools = m.tools), [{ t: 'ack', ok: false, reason: 'busy', message: 'говорю' }]) } });
  const refused = await chunksOf(generate(busy.link, request(), { language: 'ru', timeoutMs: 3000 }));
  assert.deepEqual(tools, []);
  assert.equal(refused.length, 1);
  assert.equal(refused[0]!.type, 'done');
  assert.match((refused[0] as { message: string }).message, /busy: говорю/);
  await done(busy.nika, busy.link);

  const silent = await connected({ serves: ['llm'], llm: LLM });
  const started = Date.now();
  const quiet = await chunksOf(generate(silent.link, request(), { language: 'ru', timeoutMs: 300 }));
  assert.ok(Date.now() - started < 2000, 'the silence is not waited out longer than asked');
  assert.deepEqual(quiet.map((c) => c.type), ['done']);
  assert.equal((quiet[0] as { finish: string }).finish, 'error');
  await done(silent.nika, silent.link);
});

test('a request too long for one line is not sent: it would end the connection on her side', async () => {
  const { nika, link } = await connected({ serves: ['llm'], llm: LLM, door: { llm: () => [{ t: 'ack', ok: true, text: 'x' }] } });
  const ask = (text: string) => chunksOf(generate(link, request({ messages: [{ role: 'user', content: [{ type: 'text', text }] }] }), { language: 'ru', timeoutMs: 1000 }));
  // 65 500 quotes: 131 KB of JSON, but every quote takes 4 bytes in the frame — 262 KB, over the line
  const chunks = await ask('"'.repeat(65_500));
  assert.equal((chunks[0] as { finish: string }).finish, 'error');
  assert.match((chunks[0] as { message: string }).message, /too long/);
  await sleep(100);
  assert.equal(nika.got.filter((m) => m.t === 'llm').length, 0);
  assert.equal(link.online, true, 'the connection stays');
  // the most that fits goes, and she answers it
  const fits = await ask('"'.repeat(65_000));
  assert.deepEqual(fits.map((c) => c.type), ['text', 'done']);
  assert.equal(nika.got.filter((m) => m.t === 'llm').length, 1);
  await done(nika, link);
});

test('her voice: parts in any order are put in order, at the rate asked', async () => {
  let asked: Message | undefined;
  const { nika, link } = await connected({
    serves: ['tts'],
    door: {
      tts: (m) => {
        asked = m;
        return [
          { t: 'tts_audio', seq: 1, data: pcm([3, 4]) },
          { t: 'tts_audio', seq: 0, data: pcm([1, 2]) },
          { t: 'ack', ok: true, samples: 4 },
        ];
      },
    },
  });
  const speech = await synthesize(link, { text: 'Здравствуйте!', language: 'ru', rate: 8000, purpose: 'door' }, 3000);
  assert.deepEqual([...speech.samples], [1, 2, 3, 4]);
  assert.equal(speech.rate, 8000);
  assert.deepEqual([asked?.text, asked?.rate, asked?.purpose, asked?.language], ['Здравствуйте!', 8000, 'door', 'ru']);
  await done(nika, link);
});

test('her voice: a part lost, fewer samples than she counted, a sound cut inside a sample, a refusal — each is an error', async () => {
  const cases: [Message[], RegExp][] = [
    [[{ t: 'tts_audio', seq: 0, data: pcm([1]) }, { t: 'tts_audio', seq: 2, data: pcm([3]) }, { t: 'ack', ok: true, samples: 2 }], /part 1 of the sound is missing/],
    [[{ t: 'tts_audio', seq: 0, data: pcm([1, 2]) }, { t: 'ack', ok: true, samples: 3 }], /2 samples came of the 3/],
    [[{ t: 'tts_audio', seq: 0, data: Buffer.from([1, 2, 3]).toString('base64') }, { t: 'ack', ok: true }], /cut in the middle of a sample/],
    [[{ t: 'tts_audio', seq: 0, data: pcm([1]) }, { t: 'tts_audio', seq: 0, data: pcm([2]) }, { t: 'ack', ok: true }], /out of place/],
    [[{ t: 'ack', ok: false, reason: 'error', message: 'Zonos упал' }], /error: Zonos упал/],
    [[{ t: 'ack', ok: true, samples: 0 }], /no sound/],
  ];
  for (const [replies, expected] of cases) {
    const { nika, link } = await connected({ serves: ['tts'], door: { tts: () => replies } });
    await assert.rejects(synthesize(link, { text: 'Минуту', language: 'ru' }, 3000), expected);
    await done(nika, link);
  }
});

test('her voice is not asked for nothing nor for a speech; the rate is one she knows', async () => {
  const { nika, link } = await connected({ serves: ['tts'], door: { tts: (m) => [{ t: 'tts_audio', seq: 0, data: pcm([0]) }, { t: 'ack', ok: true, samples: 1, rate: m.rate }] } });
  await assert.rejects(synthesize(link, { text: '   ', language: 'ru' }, 1000), /nothing to say/);
  await assert.rejects(synthesize(link, { text: 'а'.repeat(601), language: 'ru' }, 1000), /at most 600/);
  const speech = await synthesize(link, { text: 'Да', language: 'ru', rate: 44100 }, 3000);
  assert.equal(speech.rate, 8000);
  await done(nika, link);
});

test('the ring for the house carries its snapshot in the line; a snapshot too big for it is left out, and said why', () => {
  const small = doorMessage({ kind: 'ring', visit: 'v1', snapshot: { mimeType: 'image/jpeg', data: new Uint8Array([255, 216, 255]) }, who: ['Виолетта'], known: true });
  assert.equal(small.message.t, 'door');
  assert.deepEqual(small.message.snapshot, { mimeType: 'image/jpeg', data: Buffer.from([255, 216, 255]).toString('base64') });
  assert.deepEqual(small.message.who, ['Виолетта']);
  assert.equal(small.snapshotLeftOut, undefined);
  const big = doorMessage({ kind: 'ring', visit: 'v2', snapshot: { mimeType: 'image/jpeg', data: new Uint8Array(200 * 1024) } });
  assert.equal(big.message.snapshot, undefined);
  assert.equal(big.message.visit, 'v2');
  assert.match(big.snapshotLeftOut ?? '', /200 KB, over 150 KB/);
  // the largest snapshot taken, 150 KB, fits a line with the ring: base64 has nothing to escape
  const largest = doorMessage({ kind: 'ring', visit: 'v3', snapshot: { mimeType: 'image/jpeg', data: new Uint8Array(150 * 1024).fill(0xff) } });
  assert.ok(largest.message.snapshot);
  assert.ok(framedBytes(largest.message) <= MAX_LINE);
  // a ring whose other fields fill the line: the snapshot is left out, the ring still goes
  const crowded = doorMessage({ kind: 'ring', visit: '"'.repeat(20_000), snapshot: { mimeType: 'image/jpeg', data: new Uint8Array(150 * 1024) } });
  assert.equal(crowded.message.snapshot, undefined);
  assert.match(crowded.snapshotLeftOut ?? '', /does not fit a line/);
});

let failed = 0;
for (const [name, run] of cases) {
  try {
    await run();
    console.log(`ok - ${name}`);
  } catch (error) {
    failed++;
    console.log(`not ok - ${name}\n${(error as Error).stack ?? String(error)}`);
  }
}
console.log(`door: ${cases.length - failed}/${cases.length}${failed ? '' : ' — ok'}`);
process.exit(failed ? 1 : 0);
