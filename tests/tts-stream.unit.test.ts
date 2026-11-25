import { describe, expect, it } from 'vitest';
import { Mp3FrameAccumulator, synthesizeStream, type VoiceConfig, type VoiceSocket } from '../src/tts/provider.js';

function makeMp3Frames(count: number): Buffer {
  const frame = Buffer.alloc(417);
  frame.set([255, 251, 144, 0]);
  return Buffer.concat(Array.from({ length: count }, () => frame));
}

function makeId3v2Header(payloadBytes = 10): Buffer {
  const header = Buffer.alloc(10 + payloadBytes);
  header.write('ID3', 0, 'ascii');
  header[3] = 3; // ID3v2.3
  header[6] = (payloadBytes >> 21) & 0x7f;
  header[7] = (payloadBytes >> 14) & 0x7f;
  header[8] = (payloadBytes >> 7) & 0x7f;
  header[9] = payloadBytes & 0x7f;
  return header;
}

const baseConfig: VoiceConfig = {
  provider: 'elevenlabs',
  connection_id: 'fictional',
  key_ref: 'elevenlabs:sk_fixture',
  base_url: 'https://api.elevenlabs.io/v1',
  voice_id: 'fictional-voice',
  model: 'eleven_multilingual_v2',
};

describe('Mp3FrameAccumulator & synthesizeStream progressive TTS', () => {
  it('emits frame-aligned chunks even when network chunks split mid-frame or include ID3v2/ID3v1', () => {
    const id3 = makeId3v2Header(12);
    const frames = makeMp3Frames(6);
    const id3v1 = Buffer.alloc(128);
    id3v1.write('TAG', 0, 'ascii');
    const full = Buffer.concat([id3, frames, id3v1]);

    const acc = new Mp3FrameAccumulator();
    const emitted: Buffer[] = [];
    // Feed in awkward byte slices (5 bytes, 199 bytes, etc.)
    let pos = 0;
    const steps = [5, 25, 199, 250, 300, 600, 9999];
    for (const step of steps) {
      if (pos >= full.length) break;
      const chunk = full.subarray(pos, Math.min(full.length, pos + step));
      pos += chunk.length;
      const out = acc.push(chunk);
      if (out) emitted.push(out);
    }

    expect(emitted.length).toBeGreaterThanOrEqual(2);
    const joined = Buffer.concat(emitted);
    // First emitted chunk starts with ID3 and ends at exact MPEG frame boundary
    expect(joined.subarray(0, 3).toString('ascii')).toBe('ID3');
    expect(joined.length).toBe(id3.length + frames.length);

    const done = acc.finish();
    expect(done.frames).toBe(6);
    expect(done.audio).toEqual(full);
    expect(done.durationMs).toBeGreaterThan(150);
  });

  it('delivers HTTP TTS first chunk before stream finishes and aborts cleanly without retry', async () => {
    const mp3 = makeMp3Frames(10);
    const emitted: Buffer[] = [];
    let releaseSecondHalf!: () => void;
    const secondHalfGate = new Promise<void>((resolve) => {
      releaseSecondHalf = resolve;
    });

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(mp3.subarray(0, 417 * 2));
        await secondHalfGate;
        controller.enqueue(mp3.subarray(417 * 2));
        controller.close();
      },
    });

    const synthesisPromise = synthesizeStream(
      baseConfig,
      '你好呀',
      'fake-key',
      {
        fetchImpl: async () => new Response(stream, { headers: { 'content-type': 'audio/mpeg' } }),
      },
      (chunk) => {
        emitted.push(chunk);
      },
    );

    // Wait for first chunk BEFORE releasing secondHalfGate!
    for (let i = 0; i < 40 && emitted.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(emitted.length).toBe(1);
    expect(emitted[0]!.length).toBe(417 * 2);

    releaseSecondHalf();
    const res = await synthesisPromise;
    expect(res.audio).toEqual(mp3);
    expect(emitted.length).toBe(2);
  });

  it('delivers eleven_v4_turbo WebSocket chunks progressively before is_final', async () => {
    const mp3 = makeMp3Frames(4);
    const emitted: Buffer[] = [];
    let socketMock!: {
      sent: string[];
      listeners: Map<string, Set<(e: Event) => void>>;
      closed: boolean;
    };

    const socketFactory = () => {
      const listeners = new Map<string, Set<(e: Event) => void>>();
      const sent: string[] = [];
      const mock = {
        readyState: 1,
        sent,
        listeners,
        closed: false,
        addEventListener(name: string, fn: (e: Event) => void) {
          let set = listeners.get(name);
          if (!set) {
            set = new Set();
            listeners.set(name, set);
          }
          set.add(fn);
        },
        removeEventListener(name: string, fn: (e: Event) => void) {
          listeners.get(name)?.delete(fn);
        },
        send(data: string) {
          sent.push(data);
        },
        close() {
          mock.closed = true;
        },
      };
      socketMock = mock;
      queueMicrotask(() => {
        for (const fn of listeners.get('open') ?? []) fn(new Event('open'));
        for (const fn of listeners.get('message') ?? []) {
          fn(new MessageEvent('message', { data: JSON.stringify({ audio: mp3.subarray(0, 417 * 2).toString('base64') }) }));
        }
      });
      return mock as unknown as VoiceSocket;
    };

    const p = synthesizeStream(
      { ...baseConfig, model: 'eleven_v4_turbo' },
      '轻轻说一声早安',
      'fake-key',
      { socketFactory },
      (chunk) => emitted.push(chunk),
    );

    for (let i = 0; i < 40 && emitted.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(emitted.length).toBe(1);
    expect(emitted[0]!.length).toBe(417 * 2);

    // Now send remaining audio + is_final
    for (const fn of socketMock.listeners.get('message') ?? []) {
      fn(new MessageEvent('message', { data: JSON.stringify({ audio: mp3.subarray(417 * 2).toString('base64') }) }));
      fn(new MessageEvent('message', { data: JSON.stringify({ is_final: true }) }));
    }

    const done = await p;
    expect(done.audio).toEqual(mp3);
    expect(emitted.length).toBe(2);
    expect(socketMock.closed).toBe(true);
  });
});
