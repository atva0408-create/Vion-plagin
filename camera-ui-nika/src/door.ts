/**
 * NIKA at the door (DOOR.md): her model as a model of VION's assistant (`llm`), her voice for the phrases of other
 * plugins (`tts`), and the ring for the house (`door`). Requests go over the link of the NIKA that serves them.
 */
import { MAX_LINE, framedBytes, str } from './protocol.js';

import type { AssistantModelChunk, AssistantModelContext, AssistantModelRequest, AssistantModelSpec, AssistantModelToolCall } from '@camera.ui/sdk';
import type { NikaLink } from './link.js';
import type { Message } from './protocol.js';

/** The longest phrase asked of her voice, and the longest sound taken back (a phrase at a door is a few seconds). */
export const MAX_TTS_CHARS = 600;
export const MAX_TTS_SECONDS = 60;
export const TTS_RATES = [8000, 16000] as const;
const MODEL_PREFIX = 'nika-';

/** The model id of a NIKA: `nika-` and her id, as the host takes ids (letters, digits, `._:-`, at most 64). */
export function modelIdOf(nikaId: string): string {
  return (MODEL_PREFIX + nikaId.replace(/[^a-zA-Z0-9._:-]/g, '')).slice(0, 64);
}

/** Her model for each connected NIKA that serves `llm`. */
export function modelSpecs(links: Iterable<NikaLink>): AssistantModelSpec[] {
  const specs: AssistantModelSpec[] = [];
  for (const link of links) {
    const llm = link.hello?.llm;
    if (!link.serves('llm') || !llm) continue;
    specs.push({
      id: modelIdOf(link.nika.id),
      name: `${link.nika.label ?? link.nika.name} (${llm.name})`.slice(0, 80),
      contextTokens: llm.contextTokens,
      vision: llm.vision,
      toolCalling: llm.toolCalling,
      structuredOutput: llm.structuredOutput,
    });
  }
  return specs;
}

export function linkOfModel(links: Iterable<NikaLink>, modelId: string): NikaLink | undefined {
  for (const link of links) if (modelIdOf(link.nika.id) === modelId) return link;
  return undefined;
}

/**
 * What a request to her model is for (DOOR.md 3): NIKA applies her door rule («nothing more than needed») to the
 * agent's turns only, never to the owner's words. The host's request carries no mark of its own, so the requests of
 * VION's intercom are told by their system prompt; its spec/purpose.spec.ts pins these phrases to its real prompts.
 */
export type LlmPurpose = 'door' | 'owner' | 'summary' | 'describe' | 'chat';

export const PURPOSE_MARKS: readonly (readonly [LlmPurpose, string])[] = [
  ['door', 'the voice at the door of a private home'],
  ['owner', "Retell the owner's words to a visitor at the door"],
  ['summary', 'what happened at their door panel'],
  ['describe', 'who is at the door in this picture'],
];

export function purposeOf(request: Pick<AssistantModelRequest, 'system'>): LlmPurpose {
  const system = request.system.join('\n');
  return PURPOSE_MARKS.find(([, mark]) => system.includes(mark))?.[0] ?? 'chat';
}

function toolCallsOf(value: unknown): AssistantModelToolCall[] {
  if (!Array.isArray(value)) return [];
  const calls: AssistantModelToolCall[] = [];
  for (const item of value.slice(0, 32)) {
    if (!item || typeof item !== 'object') continue;
    const call = item as Record<string, unknown>;
    const name = str(call.name);
    if (!name) continue;
    const args = call.arguments && typeof call.arguments === 'object' && !Array.isArray(call.arguments) ? (call.arguments as Record<string, unknown>) : {};
    calls.push({ id: str(call.id) || `nika-${calls.length + 1}`, name, arguments: args });
  }
  return calls;
}

function refusalOf(answer: Message): string {
  const reason = str(answer.reason) || 'error';
  const message = str(answer.message);
  return message ? `${reason}: ${message.slice(0, 300)}` : reason;
}

/**
 * One answer of NIKA's model, in the chunks the host reads. The answer is taken whole from the `ack` (her
 * `llm_delta` parts are optional and the `ack` carries the full text), so a part lost on the way changes nothing.
 */
export async function *generate(link: NikaLink, request: AssistantModelRequest, ctx: AssistantModelContext): AsyncGenerator<AssistantModelChunk> {
  const message: Message = {
    t: 'llm',
    purpose: purposeOf(request),
    language: ctx.language,
    timeoutMs: ctx.timeoutMs,
    system: request.system,
    messages: request.messages,
    tools: link.hello?.llm?.toolCalling ? request.tools : [],
    ...(request.outputSchema ? { outputSchema: request.outputSchema } : {}),
    ...(request.maxOutputTokens ? { maxOutputTokens: request.maxOutputTokens } : {}),
  };
  // a request too long for one line would end the connection on her side: refused here, the host takes its own model
  if (framedBytes(message) > MAX_LINE) {
    yield { type: 'done', finish: 'error', message: `${link.nika.name}: the request is too long for the link (pictures?)` };
    return;
  }
  let answer: Message;
  try {
    answer = await link.requestInParts(message, () => undefined, ctx.timeoutMs);
  } catch (error) {
    yield { type: 'done', finish: 'error', message: (error as Error).message };
    return;
  }
  if (answer.ok !== true) {
    yield { type: 'done', finish: 'error', message: `${link.nika.name}: ${refusalOf(answer)}` };
    return;
  }
  const text = typeof answer.text === 'string' ? answer.text : '';
  if (text) yield { type: 'text', delta: text };
  const calls = toolCallsOf(answer.toolCalls);
  for (const call of calls) yield { type: 'tool_call', call };
  const usage = answer.usage && typeof answer.usage === 'object' ? (answer.usage as Record<string, unknown>) : undefined;
  const prompt = Number(usage?.promptTokens);
  const completion = Number(usage?.completionTokens);
  if (Number.isFinite(prompt) && Number.isFinite(completion)) yield { type: 'usage', promptTokens: Math.max(0, prompt), completionTokens: Math.max(0, completion) };
  yield { type: 'done', finish: calls.length ? 'tool_calls' : answer.finish === 'length' ? 'length' : 'stop' };
}

export interface SpeakRequest {
  text: string;
  language: string;
  /** 8000 for a door panel (its speaker is 8 kHz), 16000 otherwise */
  rate?: number;
  /** door: the agent's phrase (she checks it); owner: the owner's words said as typed (she leaves them); notice: in the house */
  purpose?: 'door' | 'owner' | 'notice';
}

export interface Speech {
  rate: number;
  /** PCM s16le mono at `rate` */
  samples: Int16Array;
}

/** A phrase in NIKA's voice: her `tts_audio` parts in order, checked against the count her `ack` gives. */
export async function synthesize(link: NikaLink, request: SpeakRequest, timeoutMs: number): Promise<Speech> {
  const text = request.text.trim();
  if (!text) throw new Error('nothing to say');
  if (text.length > MAX_TTS_CHARS) throw new Error(`a phrase of at most ${MAX_TTS_CHARS} characters`);
  const rate = TTS_RATES.includes(request.rate as (typeof TTS_RATES)[number]) ? request.rate! : 8000;
  const maxBytes = rate * 2 * MAX_TTS_SECONDS;
  const parts = new Map<number, Buffer>();
  let bytes = 0;
  let broken: string | undefined;
  const answer = await link.requestInParts(
    { t: 'tts', text, language: request.language, rate, purpose: request.purpose ?? 'door' },
    (part) => {
      const seq = Number(part.seq);
      const data = Buffer.from(str(part.data), 'base64');
      if (!Number.isInteger(seq) || seq < 0 || parts.has(seq)) broken ??= `a part numbered ${String(part.seq)} out of place`;
      else if ((bytes += data.length) > maxBytes) broken ??= `more than ${MAX_TTS_SECONDS} s of sound`;
      else parts.set(seq, data);
    },
    timeoutMs,
  );
  if (answer.ok !== true) throw new Error(`${link.nika.name}: ${refusalOf(answer)}`);
  if (broken) throw new Error(`${link.nika.name}: ${broken}`);
  const ordered: Buffer[] = [];
  for (let seq = 0; seq < parts.size; seq++) {
    const part = parts.get(seq);
    if (!part) throw new Error(`${link.nika.name}: the part ${seq} of the sound is missing`);
    ordered.push(part);
  }
  const all = Buffer.concat(ordered);
  if (all.length % 2) throw new Error(`${link.nika.name}: the sound is cut in the middle of a sample`);
  const samples = new Int16Array(all.length / 2);
  for (let i = 0; i < samples.length; i++) samples[i] = all.readInt16LE(i * 2);
  if (typeof answer.samples === 'number' && answer.samples !== samples.length) {
    throw new Error(`${link.nika.name}: ${samples.length} samples came of the ${answer.samples} she sent`);
  }
  if (!samples.length) throw new Error(`${link.nika.name}: no sound`);
  return { rate, samples };
}

/** The ring for the house (DOOR.md 5): what goes to NIKA, the snapshot kept within the line. */
export interface DoorEvent {
  /** `recorded` comes last: what the visit's file holds, or why there is none (DOOR.md 5a) */
  kind: 'ring' | 'answered' | 'ended' | 'summary' | 'recorded';
  visit: string;
  at?: string;
  panel?: { id: string; name: string };
  camera?: { id: string; name: string; streams: { main?: string; sub?: string } };
  snapshot?: { mimeType: string; data: Uint8Array };
  who?: string[];
  known?: boolean;
  mode?: string;
  /** whether VION rings the household for this visit (a mode or a rule may keep the ring from them) */
  rung?: boolean;
  by?: 'owner' | 'agent';
  outcome?: string;
  /** with `summary`: the owners' title and summary of the visit, and whether the visitor said anything */
  title?: string;
  summary?: string;
  spoke?: boolean;
  /** with `recorded`: what the visit's file holds; door_clip gives its address */
  recording?: { video: boolean; audio: boolean; seconds?: number; bytes?: number; error?: string };
}

const MAX_SNAPSHOT_BYTES = 150 * 1024;

/**
 * The `door` message for NIKA, and why its snapshot was left out, if it was: a snapshot over 150 KB, or a message that
 * would not fit one line with it. The ring goes either way: she can open the live video.
 */
export function doorMessage(event: DoorEvent): { message: Message; snapshotLeftOut?: string } {
  const { snapshot, ...rest } = event;
  const message: Message = { t: 'door', ...rest };
  if (!snapshot) return { message };
  const kb = Math.round(snapshot.data.length / 1024);
  if (snapshot.data.length > MAX_SNAPSHOT_BYTES) return { message, snapshotLeftOut: `the snapshot is ${kb} KB, over ${MAX_SNAPSHOT_BYTES / 1024} KB` };
  const withSnapshot: Message = { ...message, snapshot: { mimeType: snapshot.mimeType, data: Buffer.from(snapshot.data).toString('base64') } };
  if (framedBytes(withSnapshot) > MAX_LINE) return { message, snapshotLeftOut: `the ring with its snapshot (${kb} KB) does not fit a line of the link` };
  return { message: withSnapshot };
}
