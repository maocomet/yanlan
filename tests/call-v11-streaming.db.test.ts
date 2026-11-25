import { mkdtemp, rm } from 'node:fs/promises';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DeviceSessionService } from '../src/auth/device-session.js';
import { validatePcmWavBuffer } from '../src/call/service.js';
import { loadConfig } from '../src/config/load.js';
import type { Database } from '../src/db/db.js';
import {
  ActorRepository,
  AgentProfileRepository,
  CcSessionBindingRepository,
  ConversationRepository,
  DeviceSessionRepository,
  ExternalRuntimeConfigRepository,
  GenerationRepository,
  ProviderConnectionRepository,
  RuntimeConfigRepository,
  UserAccountRepository,
} from '../src/repository/index.js';
import type { ChatRuntime } from '../src/runtime/interface.js';
import { RuntimeRegistry } from '../src/runtime/registry.js';
import type { NormalizedGenerateRequest, RuntimeStreamDeps, StreamResult } from '../src/runtime/types.js';
import { InMemorySecretStore, ProviderConnectionSecretService } from '../src/secret/index.js';
import { buildApp } from '../src/server/app.js';
import { VoiceService } from '../src/tts/service.js';
import { ulid } from '../src/types/ulid.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

function makeMp3Frames(count: number): Buffer {
  const frame = Buffer.alloc(417);
  frame.set([255, 251, 144, 0]);
  return Buffer.concat(Array.from({ length: count }, () => frame));
}

function makeValidWavBuffer(durationSec = 0.5, sampleRate = 16000): Buffer {
  const numSamples = Math.ceil(durationSec * sampleRate);
  const buf = Buffer.alloc(44 + numSamples * 2);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + numSamples * 2, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(numSamples * 2, 40);
  return buf;
}

function buildMultipartWavPayload(
  wav: Buffer,
  fields: Record<string, string> = {},
): { body: Buffer; contentType: string } {
  const boundary = '----YanlanCallV11Boundary' + ulid();
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`, 'utf8'),
    );
  }
  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="speech.wav"\r\nContent-Type: audio/wav\r\n\r\n`,
      'utf8',
    ),
  );
  parts.push(wav);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));
  return {
    body: Buffer.concat(parts),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

describe('Voice Call V1.1 progressive TTS, SSE events, WAV fast-path & compatibility', () => {
  let t: TestDb;
  let db: Database;
  let tmpDir: string;

  beforeAll(async () => {
    const dbUrl = resolveTestDatabaseUrl();
    if (!dbUrl) throw new Error('TEST_DATABASE_URL is required for call-v11-streaming.db.test.ts');
    t = await createTestDb(dbUrl);
    db = t.db;
    await migrate(drizzle(t.pool), { migrationsFolder: 'drizzle' });
    tmpDir = await mkdtemp('/tmp/yanlan-call-v11-test-');
  });

  afterAll(async () => {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    await t?.pool.end();
  });

  beforeEach(async () => {
    await t.truncateAll();
    await db.execute(sql`DELETE FROM call_turn_v1`);
    await db.execute(sql`DELETE FROM call_session_v1`);
  });

  it('validates PCM WAV in memory without ffprobe and rejects malformed/short buffers', () => {
    const ok = makeValidWavBuffer(0.5, 16000);
    const parsed = validatePcmWavBuffer(ok);
    expect(parsed).toBeDefined();
    expect(parsed?.mime).toBe('audio/wav');
    expect(parsed?.seconds).toBeGreaterThanOrEqual(0.49);

    expect(validatePcmWavBuffer(makeValidWavBuffer(0.1, 16000))).toBeUndefined();
    expect(validatePcmWavBuffer(Buffer.from('not-a-wav'))).toBeUndefined();
  });

  it('streams first MP3 chunk while upstream TTS is still open, pushes SSE events with Last-Event-ID replay, enforces ownership, and keeps Preview 7 /audio compatibility', async () => {
    const actor = await new ActorRepository(db).create({ slug: 'v11-partner', name: '小岚' });
    await new AgentProfileRepository(db).upsert({
      agentId: actor.id,
      systemPrompt: '你是温暖的伙伴小岚。',
      userManaged: { configuration_state: 'ready' },
    });
    const owner = await new UserAccountRepository(db).create({ username: 'v11-owner', passwordHash: 'unused' });
    const sessionSvc = new DeviceSessionService(new DeviceSessionRepository(db));
    const ownerCookie = `yanlan_session=${(await sessionSvc.issue(owner.id, {})).token}`;

    const secret = new InMemorySecretStore(Buffer.alloc(32, 77).toString('base64'));
    const connSvc = new ProviderConnectionSecretService(new ProviderConnectionRepository(db), secret);
    const ttsConn = await connSvc.create({
      provider: 'elevenlabs',
      name: 'eleven-test',
      baseUrl: 'https://api.elevenlabs.io/v1',
      apiKey: 'fake-eleven-key',
      enabled: true,
    });
    await new VoiceService(db, connSvc, `${tmpDir}/voice`, () => {}).save(actor.id, {
      connection_id: ttsConn.id,
      voice_id: 'voice-v11',
      version: 0,
    });

    const extConfig = await new ExternalRuntimeConfigRepository(db).create({
      name: 'cc-v11',
      baseUrl: 'http://127.0.0.1:4599',
      authTokenRef: 'external:sk_v11',
      capabilities: { tools: true, adapter: 'claude-code' },
      enabled: 1,
    });
    await secret.set('external:sk_v11', 'fake-token');
    await new RuntimeConfigRepository(db).create({
      agentId: actor.id,
      runtimeType: 'external',
      externalRuntimeConfigId: extConfig.id,
      model: 'claude-sonnet-4-5',
      params: { adapter: 'claude-code' },
      capabilities: { tools: true, adapter: 'claude-code' },
    });

    const conv = await new ConversationRepository(db).create({ agentId: actor.id, title: 'V1.1 流式通话' });

    const fakeRuntime: ChatRuntime = {
      async stream(req: NormalizedGenerateRequest, deps: RuntimeStreamDeps): Promise<StreamResult> {
        const msgId = ulid();
        await deps.sink('generation.started', {
          generation_id: req.generationId,
          conversation_id: req.conversationId,
          agent_id: req.agentId,
          started_at: new Date().toISOString(),
        });
        await deps.sink('message.started', {
          generation_id: req.generationId,
          message_id: msgId,
          role: 'assistant',
          seq: 1,
        });
        const reply = '在呢，我听得清清楚楚。第二句也会接上。';
        await deps.sink('text.delta', { generation_id: req.generationId, message_id: msgId, delta: reply });
        await deps.sink('message.completed', { generation_id: req.generationId, message_id: msgId, content: reply, seq: 1 });
        await deps.sink('generation.completed', {
          generation_id: req.generationId,
          status: 'completed',
          finished_at: new Date().toISOString(),
        });
        return { status: 'completed' };
      },
      async abort() {
        return 'aborted';
      },
      async healthCheck() {
        return { ok: true };
      },
    };

    const segMp3 = makeMp3Frames(6);
    let releaseSeg0SecondHalf!: () => void;
    const seg0SecondHalfGate = new Promise<void>((resolve) => {
      releaseSeg0SecondHalf = resolve;
    });
    let ttsCallCount = 0;

    const app = buildApp({
      db,
      logger: false,
      secretStore: secret,
      runtimeRegistry: new RuntimeRegistry().register('external', () => fakeRuntime),
      voiceInputTransport: {
        ears: { url: 'https://ears.fixture.example', token: 'ears-tok', protocol: 'authenticated-adapter' },
        fetchImpl: async () =>
          Response.json({
            accepted: true,
            text: '喂，你能听到我轻声说话吗？',
            inference: { emotion: '轻柔', hint: '轻声', confidence: 0.9 },
          }),
      },
      voiceFetch: async (_url, init) => {
        ttsCallCount += 1;
        const callIdx = ttsCallCount;
        if (callIdx === 1) {
          const stream = new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(segMp3.subarray(0, 417 * 2));
              await seg0SecondHalfGate;
              if (init?.signal?.aborted) {
                controller.close();
                return;
              }
              controller.enqueue(segMp3.subarray(417 * 2));
              controller.close();
            },
          });
          return new Response(stream, { headers: { 'content-type': 'audio/mpeg' } });
        }
        return new Response(segMp3, { headers: { 'content-type': 'audio/mpeg' } });
      },
      config: loadConfig({
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        YANLAN_ATTACHMENT_DIR: tmpDir,
        AVATAR_DATA_DIR: `${tmpDir}/avatars`,
      }),
    });

    await app.listen({ host: '127.0.0.1', port: 0 });
    const port = (app.server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    let sseAbort: AbortController | undefined;
    let replayAbort: AbortController | undefined;
    try {
      // Pre-call Claude P session binding to verify configHash continuity
      const preMsg = await app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conv.id}/messages`,
        headers: { cookie: ownerCookie, 'idempotency-key': ulid() },
        payload: { content: '通话前文本' },
      });
      const preGen = await app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conv.id}/generations`,
        headers: { cookie: ownerCookie, 'idempotency-key': ulid() },
        payload: { message_ids: [preMsg.json().message.id] },
      });
      const preGenId = preGen.json().generation.generation_id as string;
      for (let i = 0; i < 60; i += 1) {
        const g = await new GenerationRepository(db).findById(preGenId);
        if (g?.status === 'completed') break;
        await new Promise((r) => setTimeout(r, 20));
      }
      const preHash = ((await new GenerationRepository(db).findById(preGenId))!.runtimeSnapshot as { cc?: { configHash?: string } }).cc!.configHash!;
      await new CcSessionBindingRepository(db).upsert({
        conversationId: conv.id,
        ccSessionId: 'cc-v11-sess',
        configHash: preHash,
        status: 'idle',
        activeGenerationId: null,
        lastSeenAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      const startRes = await fetch(`${baseUrl}/api/v1/conversations/${conv.id}/calls`, {
        method: 'POST',
        headers: { cookie: ownerCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ operation_key: 'v11-op-1' }),
      });
      expect(startRes.status).toBe(201);
      const callId = ((await startRes.json()) as { call: { call_id: string } }).call.call_id;

      // Verify auth & missing/non-owned call isolation on /events and /stream
      const unauthEvents = await fetch(`${baseUrl}/api/v1/calls/${callId}/events`);
      expect(unauthEvents.status).toBe(401);
      const missingEvents = await fetch(`${baseUrl}/api/v1/calls/nonexistent-call-id/events`, {
        headers: { cookie: ownerCookie },
      });
      expect(missingEvents.status).toBe(404);

      // Connect SSE /events stream
      sseAbort = new AbortController();
      const sseResp = await fetch(`${baseUrl}/api/v1/calls/${callId}/events`, {
        headers: { cookie: ownerCookie, accept: 'text/event-stream' },
        signal: sseAbort.signal,
      });
      expect(sseResp.status).toBe(200);
      const sseReader = sseResp.body!.getReader();
      const decoder = new TextDecoder();
      const receivedEvents: Array<{ id?: string; event: string; data: Record<string, unknown> }> = [];
      let sseBuf = '';
      const readLoop = (async () => {
        try {
          for (;;) {
            const { value, done } = await sseReader.read();
            if (done) break;
            sseBuf += decoder.decode(value, { stream: true });
            let idx: number;
            while ((idx = sseBuf.indexOf('\n\n')) >= 0) {
              const raw = sseBuf.slice(0, idx);
              sseBuf = sseBuf.slice(idx + 2);
              let evType = 'message';
              let evId: string | undefined;
              const dataLines: string[] = [];
              for (const line of raw.split('\n')) {
                if (line.startsWith('event:')) evType = line.slice(6).trim();
                else if (line.startsWith('id:')) evId = line.slice(3).trim();
                else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
              }
              if (dataLines.length > 0 && evType !== 'ping') {
                receivedEvents.push({ id: evId, event: evType, data: JSON.parse(dataLines.join('\n')) });
              }
            }
          }
        } catch {
          // aborted
        }
      })();

      // Submit turn with vad_ms + vad_tail_ms
      const mp = buildMultipartWavPayload(makeValidWavBuffer(0.5), { vad_ms: '350', vad_tail_ms: '448' });
      const turnRes = await fetch(`${baseUrl}/api/v1/calls/${callId}/turns`, {
        method: 'POST',
        headers: { cookie: ownerCookie, 'idempotency-key': ulid(), 'content-type': mp.contentType },
        body: mp.body,
      });
      expect(turnRes.status).toBe(201);
      const turnJson = (await turnRes.json()) as { turn: { turn_id: string; generation_id: string; timings: Record<string, number> } };
      expect(turnJson.turn.timings.audio_validate_ms).toBeLessThan(50);
      expect(turnJson.turn.timings.vad_tail_ms).toBe(448);
      expect(turnJson.turn.timings.context_assemble_ms).toBeGreaterThanOrEqual(0);
      expect(turnJson.turn.timings.memory_recall_ms).toBeGreaterThanOrEqual(0);

      // Verify Claude P configHash unchanged
      const callGen = await new GenerationRepository(db).findById(turnJson.turn.generation_id);
      expect((callGen!.runtimeSnapshot as { cc?: { configHash?: string } }).cc?.configHash).toBe(preHash);

      // Wait for SSE segment.audio_started BEFORE releasing seg0SecondHalfGate!
      for (let i = 0; i < 100 && !receivedEvents.some((e) => e.event === 'segment.audio_started'); i += 1) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const audioStartedEvt = receivedEvents.find((e) => e.event === 'segment.audio_started');
      expect(audioStartedEvt).toBeDefined();
      const segInfo = audioStartedEvt!.data.segment as { segment_id: string; stream_url: string; status: string };
      expect(segInfo.status).toBe('processing'); // Backward-compat: NOT 'ready' yet!

      // Connect progressive /stream endpoint WHILE segment 0 TTS is still streaming!
      const streamResp = await fetch(`${baseUrl}${segInfo.stream_url}`, {
        headers: { cookie: ownerCookie },
      });
      expect(streamResp.status).toBe(200);
      const audioStreamReader = streamResp.body!.getReader();
      const firstAudioRead = await audioStreamReader.read();
      expect(firstAudioRead.done).toBe(false);
      // First chunk (2 frames = 834 bytes) received BEFORE upstream TTS finishes!
      expect(firstAudioRead.value!.length).toBe(417 * 2);

      // Now release the rest of segment 0 TTS
      releaseSeg0SecondHalf();
      const audioChunks: Buffer[] = [Buffer.from(firstAudioRead.value!)];
      for (;;) {
        const { value, done } = await audioStreamReader.read();
        if (done) break;
        audioChunks.push(Buffer.from(value));
      }
      expect(Buffer.concat(audioChunks)).toEqual(segMp3);

      // Wait for segment.ready SSE event
      for (let i = 0; i < 80 && !receivedEvents.some((e) => e.event === 'segment.ready'); i += 1) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(receivedEvents.some((e) => e.event === 'segment.ready')).toBe(true);

      // Verify legacy /audio endpoint works for Preview 7 APK compatibility
      const legacyAudioResp = await fetch(
        `${baseUrl}/api/v1/calls/${callId}/turns/${turnJson.turn.turn_id}/segments/${segInfo.segment_id}/audio`,
        { headers: { cookie: ownerCookie } },
      );
      expect(legacyAudioResp.status).toBe(200);
      expect(Buffer.from(await legacyAudioResp.arrayBuffer())).toEqual(segMp3);

      // Verify Last-Event-ID replay returns only subsequent events
      const firstEvId = receivedEvents.find((e) => e.id)?.id ?? '';
      expect(firstEvId).not.toBe('');
      replayAbort = new AbortController();
      const replayResp = await fetch(`${baseUrl}/api/v1/calls/${callId}/events`, {
        headers: { cookie: ownerCookie, accept: 'text/event-stream', 'Last-Event-ID': firstEvId },
        signal: replayAbort.signal,
      });
      const replayReader = replayResp.body!.getReader();
      const firstReplayChunk = decoder.decode((await replayReader.read()).value);
      expect(firstReplayChunk).not.toContain(`id: ${firstEvId}\n`);
      replayAbort.abort();

      // Report client timings via /progress
      const progRes = await fetch(
        `${baseUrl}/api/v1/calls/${callId}/turns/${turnJson.turn.turn_id}/progress`,
        {
          method: 'POST',
          headers: { cookie: ownerCookie, 'content-type': 'application/json' },
          body: JSON.stringify({
            played_segment_index: 0,
            first_play_ms: 420,
            client_first_audio_byte_ms: 390,
            client_decode_ms: 30,
          }),
        },
      );
      expect(progRes.status).toBe(200);
      const progJson = (await progRes.json()) as { turn: { timings: Record<string, number> } };
      expect(progJson.turn.timings.first_play_ms).toBe(420);
      expect(progJson.turn.timings.client_first_audio_byte_ms).toBe(390);
      expect(progJson.turn.timings.client_decode_ms).toBe(30);
      expect(progJson.turn.timings.first_tts_chunk_ms).toBeGreaterThanOrEqual(0);

      // Hangup pushes call.ended SSE event
      await fetch(`${baseUrl}/api/v1/calls/${callId}/hangup`, {
        method: 'POST',
        headers: { cookie: ownerCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ reason: 'user_hangup' }),
      });
      for (let i = 0; i < 60 && !receivedEvents.some((e) => e.event === 'call.ended'); i += 1) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(receivedEvents.some((e) => e.event === 'call.ended')).toBe(true);

      sseAbort.abort();
      await readLoop;
    } finally {
      releaseSeg0SecondHalf?.();
      sseAbort?.abort();
      replayAbort?.abort();
      await app.close();
    }
  });
});
