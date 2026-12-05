/**
 * The agent's sound at a panel, from the speech package: phrases synthesized on this server and sent into the panel's
 * talk channel, the panel's microphone opened for the whole conversation, utterances recognized here. The voice message
 * is kept as an Opus file of the visit; the whole visit is kept as one file by recording.ts (the owner's decision of
 * 2026-12-05: «в NVR должен сохраниться разговор»), and the house (NIKA) may fetch it (DOOR.md 5a of the NIKA plugin).
 *
 * Phrases the agent says often (the greeting, "one moment", "please repeat") are kept synthesized, so the first phrase
 * after "the agent answers" does not wait for the synthesis (ТЗ 6.10).
 */
import { spawn } from 'node:child_process';

import { EnergyVoiceActivity, Hearing, LISTEN_RATE, listenToCamera, louder } from '@vionvision/speech';

import type { Audio, CameraSpeaker, Clock, Language, ListenCamera, SpeechEngine, VoiceActivity } from '@vionvision/speech';
import type { ConversationIO, PhrasePurpose } from './agent/conversation.js';
import type { AgentVoice } from './settings.js';
import type { SipCall } from './sip/server.js';

const CACHED_PHRASES = 24;
/**
 * How long a phrase in NIKA's voice is waited for: her plugin gives up after 6 s, this is for a plugin that hangs (the
 * RPC between plugins waits 30 s by itself).
 */
const NIKA_TIMEOUT_MS = 7_000;
/**
 * After a phrase she could not say, she is not asked for this long: a NIKA still counted as connected but silent (her
 * link is seen dead only after 75–105 s) would make every phrase of the agent wait for her.
 */
const NIKA_PAUSE_MS = 60_000;
/**
 * A NIKA busy saying something of her own (`busy`, DOOR.md 4) is asked again this often, for this long, before the phrase
 * goes in the server's voice; busy is no failure, so she is not paused for it. In the home mode the agent answers 8 s
 * after the ring while she still announces it at home: the whole visit of 2026-12-05 19:13 went in the server's voice.
 */
const NIKA_BUSY_WAIT_MS = 4_000;
const NIKA_BUSY_RETRY_MS = 500;

/** Her plugin's refusal while she speaks: «<her name>: busy: <why>». */
function isBusy(error: unknown): boolean {
  return /(^|[\s:])busy(:|$)/.test(error instanceof Error ? error.message : String(error));
}

/** A phrase in NIKA's voice (her plugin, DOOR.md 4); fails when she cannot say it now. */
export type NikaVoice = (text: string, language: Language, purpose: PhrasePurpose) => Promise<Audio>;

/** Her sound as her plugin gives it, PCM s16le mono, as samples. Read byte by byte: the RPC may hand a view at an odd offset. */
export function pcmAudio(pcm: Uint8Array, sampleRate: number): Audio {
  const bytes = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const samples = new Float32Array(bytes.length >> 1);
  for (let i = 0; i < samples.length; i++) samples[i] = bytes.readInt16LE(i * 2) / 32768;
  return { samples, sampleRate };
}

/**
 * Synthesized phrases by voice, language, speed and text; the oldest goes first. A phrase NIKA cannot say (she is off,
 * still busy after NIKA_BUSY_WAIT_MS, her plugin is not there) is said in the server's own voice: the visitor hears an
 * answer either way. Her failure
 * is not kept, so the next phrase asks her again. Every phrase is kept made loud for a panel's small speaker (louder of
 * the speech package): the agent was heard "very quietly" at an RV-3430 (2026-12-04, 12-05).
 */
export class PhraseCache {
  private entries = new Map<string, Promise<Audio>>();
  private nikaPausedUntil = 0;

  constructor(
    private readonly engine: SpeechEngine,
    private readonly nika?: NikaVoice,
    private readonly warn: (message: string) => void = () => undefined,
    private readonly timing: { nikaTimeoutMs: number; nikaPauseMs: number; now: () => number; busyWaitMs?: number; busyRetryMs?: number } = {
      nikaTimeoutMs: NIKA_TIMEOUT_MS,
      nikaPauseMs: NIKA_PAUSE_MS,
      now: () => Date.now(),
    },
  ) {}

  get(text: string, language: Language, speed: number, voice: AgentVoice = 'vion', purpose: PhrasePurpose = 'door'): Promise<Audio> {
    const nika = this.nika;
    // her voice has no speed of its own: the key leaves it out; her check of the agent's words may change a phrase the
    // owner's words leave as they are, so the two are kept apart
    const herKey = `nika\u0000${purpose}\u0000${language}\u0000${text}`;
    // a phrase of hers already made is said in her voice even while she is not asked
    if (voice === 'nika' && nika && (this.entries.has(herKey) || this.timing.now() >= this.nikaPausedUntil)) {
      return this.kept(herKey, () => this.whenFree(() => this.inTime(nika(text, language, purpose)))).catch((error: unknown) => {
        const why = error instanceof Error ? error.message : String(error);
        if (isBusy(error)) {
          const waited = this.timing.busyWaitMs ?? NIKA_BUSY_WAIT_MS;
          this.warn(`NIKA's voice: ${why} for ${(waited / 1000).toFixed(1)} s; this phrase in the server's voice`);
        } else {
          this.nikaPausedUntil = this.timing.now() + this.timing.nikaPauseMs;
          this.warn(`NIKA's voice: ${why}; the agent speaks in the server's voice for ${Math.round(this.timing.nikaPauseMs / 1000)} s`);
        }
        return this.get(text, language, speed, 'vion');
      });
    }
    return this.kept(`${language}\u0000${speed}\u0000${text}`, () => this.engine.synthesize(text, language, speed));
  }

  /** Her phrase, asked again while she is busy, up to the busy wait; any other failure at once. */
  private async whenFree(ask: () => Promise<Audio>): Promise<Audio> {
    const retry = this.timing.busyRetryMs ?? NIKA_BUSY_RETRY_MS;
    // counted in tries, not by the clock: the specs' clock stands still
    for (let tries = Math.ceil((this.timing.busyWaitMs ?? NIKA_BUSY_WAIT_MS) / retry); ; tries--) {
      try {
        return await ask();
      } catch (error) {
        if (!isBusy(error) || tries <= 0) throw error;
        await new Promise((resolve) => setTimeout(resolve, retry));
      }
    }
  }

  private inTime(phrase: Promise<Audio>): Promise<Audio> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no phrase in ${Math.round(this.timing.nikaTimeoutMs / 1000)} s`)), this.timing.nikaTimeoutMs);
    });
    return Promise.race([phrase, late]).finally(() => clearTimeout(timer));
  }

  private kept(key: string, make: () => Promise<Audio>): Promise<Audio> {
    const found = this.entries.get(key);
    if (found) {
      this.entries.delete(key);
      this.entries.set(key, found);
      return found;
    }
    const made = make().then((audio) => ({ samples: louder(audio.samples, audio.sampleRate), sampleRate: audio.sampleRate }));
    this.entries.set(key, made);
    // a failed synthesis is not kept: the next phrase tries again
    made.catch(() => this.entries.delete(key));
    while (this.entries.size > CACHED_PHRASES) this.entries.delete(this.entries.keys().next().value!);
    return made;
  }
}

export interface PanelSound {
  camera: ListenCamera;
  speaker: CameraSpeaker;
  engine: SpeechEngine;
  cache: PhraseCache;
  clock: Clock;
  ffmpegPath: () => Promise<string>;
  language: () => Language;
  speed: () => number;
  /** whose voice: the server's when not given */
  voice?: () => AgentVoice;
}

export function panelSound(s: PanelSound): ConversationIO {
  return {
    prepare: async (text, purpose) => {
      const audio = await s.cache.get(text, s.language(), s.speed(), s.voice?.(), purpose);
      return {
        durationMs: Math.round((audio.samples.length / audio.sampleRate) * 1000),
        play: () => s.speaker.speak(audio.samples, audio.sampleRate),
      };
    },
    // the panel's sound is narrow band (8 kHz): silero missed whole sentences in it, loudness over the floor did not
    listen: () => listenToCamera(s.ffmpegPath, s.engine, s.camera, s.clock, undefined, new EnergyVoiceActivity()),
    transcribe: (samples) => s.engine.transcribe(samples, s.language()),
    begin: () => s.speaker.hold(),
    end: () => s.speaker.release(),
  };
}

export interface SipSound {
  /** the panel's call in progress */
  call: () => SipCall | undefined;
  engine: SpeechEngine;
  cache: PhraseCache;
  clock: Clock;
  language: () => Language;
  speed: () => number;
  /** whose voice: the server's when not given */
  voice?: () => AgentVoice;
  /** what cuts the call's sound into utterances: loudness over the floor unless given (the specs give their own) */
  voiceActivity?: () => VoiceActivity;
}

/**
 * The agent's sound in a panel's SIP call: its phrases as RTP into the call, the visitor heard from the call's RTP.
 * The call is answered when the agent first speaks or listens; the sound ends with the call.
 */
export function sipSound(s: SipSound): ConversationIO {
  const upCall = async (): Promise<SipCall> => {
    const call = s.call();
    if (!call) throw new Error('the panel is not calling');
    await call.accept();
    if (!call.rtp) throw new Error('the call has no sound');
    return call;
  };
  return {
    prepare: async (text, purpose) => {
      const audio = await s.cache.get(text, s.language(), s.speed(), s.voice?.(), purpose);
      return {
        durationMs: Math.round((audio.samples.length / audio.sampleRate) * 1000),
        play: async () => {
          try {
            return await (await upCall()).rtp!.speak(audio.samples, audio.sampleRate);
          } catch (error) {
            return { status: 'failed', reason: (error as Error).message };
          }
        },
      };
    },
    listen: async () => {
      const call = await upCall();
      // a SIP call's sound is narrow band (G.711) as a panel's RTSP sound is: loudness over the floor, not silero
      const hearing = new Hearing(s.voiceActivity?.() ?? new EnergyVoiceActivity(), s.clock);
      const off = call.rtp!.onAudio((samples) => hearing.feed(samples));
      let stopped: (why: undefined) => void = () => undefined;
      const stop = new Promise<undefined>((resolve) => (stopped = resolve));
      const ended = Promise.race([
        stop,
        call.over.then((why) => {
          off();
          hearing.end();
          return why === 'local' ? undefined : `the panel ended the call (${why})`;
        }),
      ]);
      return {
        hearing,
        ended,
        stop: () => {
          off();
          stopped(undefined);
        },
      };
    },
    transcribe: (samples) => s.engine.transcribe(samples, s.language()),
  };
}

/** The voice message as Opus in Ogg, by the server's ffmpeg. */
export function saveOpus(ffmpeg: string, samples: Float32Array, file: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const args = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'f32le',
      '-ar',
      String(LISTEN_RATE),
      '-ac',
      '1',
      '-i',
      'pipe:0',
      '-c:a',
      'libopus',
      '-b:a',
      '24k',
      '-y',
      file,
    ];
    const child = spawn(ffmpeg, args, { stdio: ['pipe', 'ignore', 'pipe'] });
    let errors = '';
    child.stderr.on('data', (chunk: Buffer) => {
      errors = (errors + chunk.toString()).slice(-500);
    });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(errors.trim() || `ffmpeg exit ${code}`))));
    child.stdin.on('error', () => undefined);
    child.stdin.end(Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength));
  });
}
