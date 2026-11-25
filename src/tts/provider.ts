import { Agent, WebSocket } from 'undici';
import { createPublicLookup, publicProviderFetch } from '../network/public-fetch.js';
import { normalizeProviderBaseUrl } from '../provider-endpoint-policy.js';

export interface VoiceConfig {
  provider: 'elevenlabs' | 'fish-audio';
  connection_id: string;
  key_ref: string;
  base_url: string;
  voice_id: string;
  model: string;
  synthesis_version?: 1;
  format?: 'mp3';
  sample_rate?: 44100;
  bitrate?: 128;
}

const MPEG_V1_BITRATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320] as const;
const MPEG_V2_BITRATES = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160] as const;
const MPEG_SAMPLE_RATES = [44100, 48000, 32000] as const;

function parseMpegFrameHeader(buf: Buffer, offset: number): { bytes: number; ms: number } {
  const a = buf[offset]!;
  const b = buf[offset + 1]!;
  const c = buf[offset + 2]!;
  if (a !== 255 || (b & 224) !== 224) throw Error('tts_invalid_audio');
  const ver = (b >> 3) & 3;
  const layer = (b >> 1) & 3;
  const rate = (c >> 2) & 3;
  const bit = c >> 4;
  if (ver === 1 || layer !== 1 || rate === 3 || bit === 0 || bit === 15) throw Error('tts_invalid_audio');
  const hz = MPEG_SAMPLE_RATES[rate]! / (ver === 3 ? 1 : ver === 2 ? 2 : 4);
  const kb = (ver === 3 ? MPEG_V1_BITRATES : MPEG_V2_BITRATES)[bit]!;
  const bytes = Math.floor(((ver === 3 ? 144 : 72) * kb * 1000) / hz) + ((c >> 1) & 1);
  const ms = ((ver === 3 ? 1152 : 576) * 1000) / hz;
  return { bytes, ms };
}

/**
 * Incrementally validates MP3 streams and emits only frame-aligned MPEG chunks
 * so downstream progressive decoders never receive partial frames or corrupt headers.
 */
export class Mp3FrameAccumulator {
  private readonly rawChunks: Buffer[] = [];
  private pending: Buffer = Buffer.alloc(0);
  private totalBytes = 0;
  private frames = 0;
  private durationMs = 0;
  private id3Checked = false;
  private id3SkipRemaining = 0;

  constructor(private readonly maxBytes: number = 8 * 1024 * 1024) {}

  push(chunk: Buffer): Buffer | undefined {
    if (chunk.length === 0) return undefined;
    this.totalBytes += chunk.length;
    if (this.totalBytes > this.maxBytes) throw Error('tts_audio_too_large');
    this.rawChunks.push(chunk);
    this.pending = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk]);

    let scanPos = 0;
    if (!this.id3Checked) {
      if (this.pending.length < 3) return undefined;
      if (this.pending.subarray(0, 3).toString('ascii') === 'ID3') {
        if (this.pending.length < 10) return undefined;
        const size =
          ((this.pending[6]! & 127) << 21) |
          ((this.pending[7]! & 127) << 14) |
          ((this.pending[8]! & 127) << 7) |
          (this.pending[9]! & 127);
        const totalId3 = 10 + size + (this.pending[5]! & 16 ? 10 : 0);
        if (this.pending.length < totalId3) return undefined;
        this.id3SkipRemaining = totalId3;
        scanPos = totalId3;
        this.id3Checked = true;
      } else {
        this.id3Checked = true;
      }
    } else if (this.id3SkipRemaining > 0) {
      scanPos = this.id3SkipRemaining;
    }

    let emitEnd = 0;
    while (scanPos + 4 <= this.pending.length) {
      if (this.pending.subarray(scanPos, scanPos + 3).toString('ascii') === 'TAG' && this.pending.length - scanPos <= 128) {
        break;
      }
      const { bytes, ms } = parseMpegFrameHeader(this.pending, scanPos);
      if (scanPos + bytes > this.pending.length) break;
      this.durationMs += ms;
      this.frames += 1;
      scanPos += bytes;
      emitEnd = scanPos;
    }

    if (emitEnd > 0 && this.frames > 0) {
      const aligned = Buffer.from(this.pending.subarray(0, emitEnd));
      this.pending = Buffer.from(this.pending.subarray(emitEnd));
      this.id3SkipRemaining = 0;
      return aligned;
    }
    return undefined;
  }

  finish(): { audio: Buffer; durationMs: number; frames: number } {
    if (!this.frames) throw Error('tts_invalid_audio');
    if (this.pending.length > 0) {
      const isTrailingTag = this.pending.length === 128 && this.pending.subarray(0, 3).toString('ascii') === 'TAG';
      if (!isTrailingTag) throw Error('tts_invalid_audio');
    }
    return {
      audio: Buffer.concat(this.rawChunks),
      durationMs: Math.round(this.durationMs),
      frames: this.frames,
    };
  }
}

/** Reject non-MP3/truncated data; sum actual MPEG frame durations, never invent text-based duration. */
export function mp3Duration(data: Buffer): number {
  const acc = new Mp3FrameAccumulator(Math.max(data.length, 8 * 1024 * 1024));
  acc.push(data);
  return acc.finish().durationMs;
}

export type VoiceSocket = Pick<WebSocket, 'addEventListener' | 'removeEventListener' | 'send' | 'close' | 'readyState'>;
export type VoiceSocketFactory = (url: string) => VoiceSocket;
const socketDispatcher = new Agent({ connect: { lookup: createPublicLookup() } });
const officialSocket: VoiceSocketFactory = (url) => new WebSocket(url, { dispatcher: socketDispatcher });
export const ELEVEN_MODELS = [
  'eleven_multilingual_v2',
  'eleven_flash_v2_5',
  'eleven_turbo_v2_5',
  'eleven_v3',
  'eleven_v4',
  'eleven_v4_turbo',
] as const;

export interface SynthesisOptions {
  fetchImpl?: typeof fetch;
  socketFactory?: VoiceSocketFactory;
  maxBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** One registered voice/one closed segment. No key in URL; never reconnect/reissue a paid request. */
async function dialogueSocket(
  config: VoiceConfig,
  text: string,
  key: string,
  signal: AbortSignal,
  options: SynthesisOptions,
  onChunk?: (chunk: Buffer) => void,
): Promise<{ audio: Buffer; durationMs: number }> {
  if (signal.aborted) throw Error('tts_cancelled');
  const maxBytes = options.maxBytes ?? 8 * 1024 * 1024;
  const socket = (options.socketFactory ?? officialSocket)(
    'wss://api.elevenlabs.io/v1/text-to-dialogue/stream-input?model_id=eleven_v4_turbo&output_format=mp3_44100_128',
  );
  return new Promise<{ audio: Buffer; durationMs: number }>((resolve, reject) => {
    const acc = new Mp3FrameAccumulator(maxBytes);
    let settled = false;
    const finish = (error?: Error, result?: { audio: Buffer; durationMs: number }) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      for (const [name, fn] of listeners) socket.removeEventListener(name, fn);
      socket.close();
      if (error) reject(error);
      else resolve(result!);
    };
    const abort = () => finish(Error('tts_cancelled'));
    const open = () => {
      try {
        socket.send(JSON.stringify({ voices: [config.voice_id], xi_api_key: key }));
        socket.send(JSON.stringify({ inputs: [{ text, voice_id: config.voice_id }] }));
        socket.send(JSON.stringify({ close_socket: true }));
      } catch {
        finish(Error('tts_socket_error'));
      }
    };
    const message = (event: Event) => {
      try {
        const raw = (event as MessageEvent).data as unknown;
        if (typeof raw !== 'string' || raw.length > Math.ceil(maxBytes * 4 / 3) + 4096) {
          throw Error('tts_invalid_socket_frame');
        }
        const frame = JSON.parse(raw) as { error?: unknown; audio?: unknown; is_final?: boolean };
        if (frame.error) throw Error('tts_socket_error');
        if (frame.audio !== undefined) {
          if (
            typeof frame.audio !== 'string' ||
            frame.audio.length % 4 !== 0 ||
            !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(frame.audio)
          ) {
            throw Error('tts_invalid_audio');
          }
          const chunk = Buffer.from(frame.audio, 'base64');
          const aligned = acc.push(chunk);
          if (aligned && onChunk) onChunk(aligned);
        }
        if (frame.is_final === true) {
          const done = acc.finish();
          finish(undefined, { audio: done.audio, durationMs: done.durationMs });
        }
      } catch (error) {
        finish(error instanceof Error ? error : Error('tts_invalid_socket_frame'));
      }
    };
    const error = () => finish(Error('tts_socket_error'));
    const close = () => finish(Error('tts_incomplete_audio'));
    const listeners: [string, (event: Event) => void][] = [
      ['open', open],
      ['message', message],
      ['error', error],
      ['close', close],
    ];
    for (const [name, fn] of listeners) socket.addEventListener(name, fn);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
}

export async function synthesizeStream(
  config: VoiceConfig,
  text: string,
  key: string,
  options: SynthesisOptions = {},
  onChunk?: (chunk: Buffer) => void,
): Promise<{ audio: Buffer; mime: 'audio/mpeg'; durationMs: number }> {
  if (
    !['elevenlabs', 'fish-audio'].includes(config.provider) ||
    (config.synthesis_version !== undefined && config.synthesis_version !== 1) ||
    (config.format !== undefined && config.format !== 'mp3') ||
    (config.sample_rate !== undefined && config.sample_rate !== 44100) ||
    (config.bitrate !== undefined && config.bitrate !== 128) ||
    !/^[A-Za-z0-9_-]{1,160}$/.test(config.voice_id)
  ) {
    throw Error('tts_invalid_configuration');
  }
  const base = normalizeProviderBaseUrl(config.provider, config.base_url);
  let url: string;
  let headers: Record<string, string>;
  let body: unknown;
  if (config.provider === 'elevenlabs' && !ELEVEN_MODELS.includes(config.model as (typeof ELEVEN_MODELS)[number])) {
    throw Error('tts_invalid_configuration');
  }
  if (config.provider === 'elevenlabs' && config.model === 'eleven_v4') {
    url = base + '/text-to-dialogue/stream';
    headers = { 'xi-api-key': key };
    body = { inputs: [{ text, voice_id: config.voice_id }], model_id: config.model };
  } else if (config.provider === 'elevenlabs') {
    url = base + '/text-to-speech/' + encodeURIComponent(config.voice_id) + '/stream?output_format=mp3_44100_128';
    headers = { 'xi-api-key': key };
    body = { text, model_id: config.model };
  } else {
    url = base + '/tts';
    headers = { Authorization: 'Bearer ' + key, model: config.model };
    body = {
      text,
      reference_id: config.voice_id,
      format: config.format ?? 'mp3',
      sample_rate: config.sample_rate ?? 44100,
      mp3_bitrate: config.bitrate ?? 128,
    };
  }
  // The URL/query are built by this adapter, never supplied by a model. Public lookup blocks DNS rebinding.
  const fetcher = options.fetchImpl ?? publicProviderFetch;
  // publicProviderFetch forbids queries; ElevenLabs' default output is already mp3_44100_128.
  if (!options.fetchImpl && config.provider === 'elevenlabs') url = url.split('?')[0]!;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  options.signal?.addEventListener('abort', cancel, { once: true });
  if (options.signal?.aborted) cancel();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 30000);
  const maxBytes = options.maxBytes ?? 8 * 1024 * 1024;
  try {
    if (controller.signal.aborted) throw Error('tts_cancelled');
    if (config.provider === 'elevenlabs' && config.model === 'eleven_v4_turbo') {
      const done = await dialogueSocket(config, text, key, controller.signal, options, onChunk);
      return { audio: done.audio, mime: 'audio/mpeg', durationMs: done.durationMs };
    }
    const r = await fetcher(url, {
      method: 'POST',
      redirect: 'error',
      signal: controller.signal,
      headers: { ...headers, 'content-type': 'application/json', accept: 'audio/mpeg' },
      body: JSON.stringify(body),
    });
    if (!r.ok) {
      await r.body?.cancel();
      throw Error('tts_http_' + r.status);
    }
    if (!/^audio\/(mpeg|mp3)(;|$)/i.test(r.headers.get('content-type') ?? '')) {
      await r.body?.cancel();
      throw Error('tts_invalid_audio');
    }
    const reader = r.body?.getReader();
    if (!reader) throw Error('tts_empty_audio');
    const acc = new Mp3FrameAccumulator(maxBytes);
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        const aligned = acc.push(Buffer.from(part.value));
        if (aligned && onChunk) onChunk(aligned);
      }
    } catch (err) {
      await reader.cancel().catch(() => undefined);
      throw err;
    }
    const done = acc.finish();
    return { audio: done.audio, mime: 'audio/mpeg', durationMs: done.durationMs };
  } catch (error) {
    if (controller.signal.aborted) throw Error(options.signal?.aborted ? 'tts_cancelled' : 'tts_timeout');
    throw error;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', cancel);
  }
}

export async function synthesize(
  config: VoiceConfig,
  text: string,
  key: string,
  options: SynthesisOptions = {},
) {
  return synthesizeStream(config, text, key, options);
}
