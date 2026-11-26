import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DeviceSessionService } from '../src/auth/device-session.js';
import { CALL_ENDED_INSTRUCTION, CALL_STARTED_INSTRUCTION } from '../src/call/service.js';
import { loadConfig } from '../src/config/load.js';
import type { Database } from '../src/db/db.js';
import { ManagedMemoryService } from '../src/managed-memory/service.js';
import {
  ActorRepository,
  AgentProfileRepository,
  CcSessionBindingRepository,
  ConversationRepository,
  DeviceSessionRepository,
  ExternalRuntimeConfigRepository,
  GenerationRepository,
  MessageRepository,
  ProviderConnectionRepository,
  ProviderModelRepository,
  RuntimeConfigRepository,
  UserAccountRepository,
} from '../src/repository/index.js';
import { observeCompleted } from '../src/rotation/auto-trigger.js';
import { currentEpoch } from '../src/rotation/epoch.js';
import { RotationService, type RotationTask } from '../src/rotation/service.js';
import type { ChatRuntime } from '../src/runtime/interface.js';
import { OpenRouterRuntime } from '../src/runtime/openrouter/runtime.js';
import { RuntimeRegistry } from '../src/runtime/registry.js';
import type { NormalizedGenerateRequest, RuntimeStreamDeps, StreamResult } from '../src/runtime/types.js';
import { InMemorySecretStore } from '../src/secret/SecretStore.js';
import { buildApp, getCallService } from '../src/server/app.js';
import { SkillService } from '../src/skills/service.js';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { ulid } from '../src/types/ulid.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

function makeValidWavBuffer(durationSec = 0.6, sampleRate = 16000): Buffer {
  const numSamples = Math.ceil(durationSec * sampleRate);
  const buf = Buffer.alloc(44 + numSamples * 2);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + numSamples * 2, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // Mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(numSamples * 2, 40);
  for (let i = 0; i < numSamples; i += 1) {
    const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 12000);
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  return buf;
}

function buildMultipartWavPayload(
  wav: Buffer,
  fields: Record<string, string> = {},
): { body: Buffer; contentType: string } {
  const boundary = '----YanlanCallTestBoundary' + ulid();
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`,
        'utf8',
      ),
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

describe('Voice Call V1 (P1-P3) isolated DB integration', () => {
  let t: TestDb;
  let db: Database;
  let tmpDir: string;

  beforeAll(async () => {
    const dbUrl = resolveTestDatabaseUrl();
    if (!dbUrl) throw new Error('TEST_DATABASE_URL is required for call-v1.db.test.ts');
    t = await createTestDb(dbUrl);
    db = t.db;
    await migrate(drizzle(t.pool), { migrationsFolder: 'drizzle' });
    tmpDir = await mkdtemp('/tmp/yanlan-call-v1-test-');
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

  it('supports reversible rollback and idempotent reapply of 0046_voice_call_v1.sql', async () => {
    const sql0046 = await readFile('drizzle/0046_voice_call_v1.sql', 'utf8');
    await db.execute(sql`DROP TABLE IF EXISTS call_turn_v1, call_session_v1 CASCADE`);
    await db.execute(sql.raw(sql0046));
    await db.execute(sql.raw(sql0046));

    const tables = await db.execute<{ tablename: string }>(
      sql`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename IN ('call_session_v1', 'call_turn_v1') ORDER BY tablename`,
    );
    expect(tables.rows.map((r) => r.tablename)).toEqual(['call_session_v1', 'call_turn_v1']);
  });

  it('transcribes ephemerally (zero raw audio saved), injects call_started/call_ended once, preserves Claude P configHash & resume, handles barge-in & AI active hangup, and enforces 10-min idle timeout', async () => {
    const actor = await new ActorRepository(db).create({ slug: 'call-partner', name: '小岚' });
    await new AgentProfileRepository(db).upsert({
      agentId: actor.id,
      systemPrompt: '你是温暖的伙伴小岚。',
      userManaged: { configuration_state: 'ready' },
    });
    const user = await new UserAccountRepository(db).create({
      username: 'call-owner',
      passwordHash: 'unused',
    });
    const sessionToken = (await new DeviceSessionService(new DeviceSessionRepository(db)).issue(user.id, {})).token;
    const cookie = `yanlan_session=${sessionToken}`;

    const secret = new InMemorySecretStore(Buffer.alloc(32, 42).toString('base64'));
    const extConfig = await new ExternalRuntimeConfigRepository(db).create({
      name: 'cc-test',
      baseUrl: 'http://127.0.0.1:4599',
      authTokenRef: 'external:sk_test',
      capabilities: { tools: true, adapter: 'claude-code' },
      enabled: 1,
    });
    await secret.set('external:sk_test', 'fake-token');

    await new RuntimeConfigRepository(db).create({
      agentId: actor.id,
      runtimeType: 'external',
      externalRuntimeConfigId: extConfig.id,
      model: 'claude-sonnet-4-5',
      params: { adapter: 'claude-code' },
      capabilities: { tools: true, adapter: 'claude-code' },
    });

    const conv = await new ConversationRepository(db).create({ agentId: actor.id, title: '语音通话测试' });

    const capturedRequests: NormalizedGenerateRequest[] = [];
    let nextAssistantReply = '（耳朵竖起来）我在听呢！<表情：开心>今天过得怎么样？咱们算个题 (1 + 2) * 3 = 9。';

    const fakeExternalRuntime: ChatRuntime = {
      async stream(req: NormalizedGenerateRequest, deps: RuntimeStreamDeps): Promise<StreamResult> {
        capturedRequests.push(structuredClone(req));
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
        await deps.sink('text.delta', {
          generation_id: req.generationId,
          message_id: msgId,
          delta: nextAssistantReply,
        });
        await deps.sink('message.completed', {
          generation_id: req.generationId,
          message_id: msgId,
          content: nextAssistantReply,
          seq: 1,
        });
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

    const registry = new RuntimeRegistry().register('external', () => fakeExternalRuntime);

    let nextTranscriptText = '喂，小岚你能听到吗？';
    let transcribeCalls = 0;

    const app = buildApp({
      db,
      logger: false,
      secretStore: secret,
      runtimeRegistry: registry,
      voiceInputTransport: {
        ears: {
          url: 'https://ears.fixture.example',
          token: 'fake-ears-token',
          protocol: 'authenticated-adapter',
        },
        fetchImpl: async () => {
          transcribeCalls += 1;
          return Response.json({
            accepted: true,
            text: nextTranscriptText,
            inference: { emotion: '轻松', hint: '语调自然温和', confidence: 0.91 },
          });
        },
      },
      config: loadConfig({
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        YANLAN_ATTACHMENT_DIR: tmpDir,
        AVATAR_DATA_DIR: `${tmpDir}/avatars`,
      }),
    });

    const waitForGen = async (genId: string) => {
      for (let i = 0; i < 100; i += 1) {
        const g = await new GenerationRepository(db).findById(genId);
        if (g && ['completed', 'failed', 'aborted'].includes(g.status)) return g;
        await new Promise((r) => setTimeout(r, 30));
      }
      throw new Error(`generation ${genId} did not finish`);
    };

    try {
      // 1. Pre-call normal text message to establish Claude P session & configHash
      const preMsg = await app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conv.id}/messages`,
        headers: { cookie, 'idempotency-key': ulid() },
        payload: { content: '通话前先打个招呼' },
      });
      expect(preMsg.statusCode).toBe(201);

      const preGenRes = await app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conv.id}/generations`,
        headers: { cookie, 'idempotency-key': ulid() },
        payload: { message_ids: [preMsg.json().message.id] },
      });
      expect(preGenRes.statusCode).toBe(202);
      const preGenId = preGenRes.json().generation.generation_id;
      const preGenRow = await waitForGen(preGenId);
      const preConfigHash = (preGenRow.runtimeSnapshot as { cc?: { configHash?: string } }).cc?.configHash;
      expect(preConfigHash).toBeTruthy();

      // Simulate captured Claude P session ID as cc-worker does in production
      await new CcSessionBindingRepository(db).upsert({
        conversationId: conv.id,
        ccSessionId: 'cc-native-session-001',
        configHash: preConfigHash!,
        status: 'idle',
        activeGenerationId: null,
        lastSeenAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      // 2. Start CallSession (must NOT call LLM)
      const genCountBeforeDial = capturedRequests.length;
      const startRes = await app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conv.id}/calls`,
        headers: { cookie },
        payload: { operation_key: 'op-dial-1' },
      });
      expect(startRes.statusCode).toBe(201);
      const callId = startRes.json().call.call_id as string;
      expect(callId).toBeTruthy();
      expect(capturedRequests.length).toBe(genCountBeforeDial);

      // 3. Submit Call Turn 1 (Ephemeral WAV audio)
      const wav1 = makeValidWavBuffer(0.6);
      const beforeCandidate = await db.execute(sql`SELECT last_user_speech_at FROM call_session_v1 WHERE id=${callId}`);
      const quietKey = ulid();
      const quiet = buildMultipartWavPayload(Buffer.from(wav1).fill(0,44), {candidate_id:quietKey, vad_ms:'1000', interrupt:JSON.stringify({turn_id:''})});
      const quietResult = await app.inject({method:'POST',url:`/api/v1/calls/${callId}/turns`,
        headers:{cookie,'idempotency-key':quietKey,'content-type':quiet.contentType},payload:quiet.body});
      expect(quietResult.json()).toMatchObject({ignored:true,reason:'no_speech',turn:null});
      expect((await db.execute(sql`SELECT last_user_speech_at FROM call_session_v1 WHERE id=${callId}`)).rows).toEqual(beforeCandidate.rows);
      expect(capturedRequests.length).toBe(genCountBeforeDial);
      const quietReplay=await app.inject({method:'POST',url:`/api/v1/calls/${callId}/turns`,headers:{cookie,'idempotency-key':quietKey,'content-type':quiet.contentType},payload:quiet.body});
      expect(quietReplay.json()).toMatchObject({outcome:'ignored',reason:'no_speech',candidate_id:quietKey});
      expect(transcribeCalls).toBe(0);
      const mp1 = buildMultipartWavPayload(wav1, { vad_ms: '420' });
      const turn1Key = ulid();
      const turn1Res = await app.inject({
        method: 'POST',
        url: `/api/v1/calls/${callId}/turns`,
        headers: {
          cookie,
          'idempotency-key': turn1Key,
          'content-type': mp1.contentType,
        },
        payload: mp1.body,
      });
      expect(turn1Res.statusCode).toBe(201);
      const turn1 = turn1Res.json().turn;
      expect(turn1.transcript_text).toBe('喂，小岚你能听到吗？');
      expect(turn1.generation_id).toBeTruthy();
      const staleKey=ulid();
      const late=buildMultipartWavPayload(wav1,{candidate_id:staleKey,interrupt:JSON.stringify({turn_id:''})});
      const stale=await app.inject({method:'POST',url:`/api/v1/calls/${callId}/turns`,headers:{cookie,'idempotency-key':staleKey,'content-type':late.contentType},payload:late.body});
      expect(stale.json()).toMatchObject({outcome:'ignored',reason:'stale_candidate',turn:null});
      expect(transcribeCalls).toBe(1);

      // Verify idempotency: repeating same key does not re-transcribe
      const callsBeforeReplay = transcribeCalls;
      const turn1Replay = await app.inject({
        method: 'POST',
        url: `/api/v1/calls/${callId}/turns`,
        headers: {
          cookie,
          'idempotency-key': turn1Key,
          'content-type': mp1.contentType,
        },
        payload: mp1.body,
      });
      expect(turn1Replay.statusCode).toBe(201);
      expect(turn1Replay.json().turn.turn_id).toBe(turn1.turn_id);
      expect(transcribeCalls).toBe(callsBeforeReplay);

      // Verify HARD PRIVACY RULE: 0 attachment_asset rows and 0 residual temp files!
      const assetCount = (await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM attachment_asset`)).rows[0]!.n;
      expect(assetCount).toBe(0);
      const tempFiles = await readdir(`${tmpDir}/call/tmp`).catch(() => []);
      expect(tempFiles).toEqual([]);

      // Wait for Turn 1 generation to complete
      const turn1Gen = await waitForGen(turn1.generation_id);
      const turn1Snap = turn1Gen.runtimeSnapshot as {
        cc?: { mode?: string; configHash?: string };
        call_events?: Array<{ kind: string }>;
      };
      // Claude P configHash MUST be identical and mode MUST be 'resume'!
      expect(turn1Snap.cc?.configHash).toBe(preConfigHash);
      expect(turn1Snap.cc?.mode).toBe('resume');
      expect(turn1Snap.call_events?.map((e) => e.kind)).toEqual(['call_started']);

      const req1Trigger = capturedRequests.at(-1)!.messages.find((m) => m.isTrigger);
      expect(req1Trigger?.content).toContain(CALL_STARTED_INSTRUCTION);
      expect(req1Trigger?.content).toContain('喂，小岚你能听到吗？');
      expect(req1Trigger?.content).toContain('[可选语气推断，不代表事实或诊断] 轻松 · 语调自然温和');

      // Check speakable_text & sentence segmentation on Turn 1
      const callState1 = await app.inject({
        method: 'GET',
        url: `/api/v1/calls/${callId}`,
        headers: { cookie },
      });
      const latestTurn1 = callState1.json().active_turn;
      expect(latestTurn1.speakable_text).not.toContain('耳朵竖起来');
      expect(latestTurn1.speakable_text).not.toContain('<表情：开心>');
      expect(latestTurn1.speakable_text).toContain('(1 + 2) * 3 = 9');
      expect(latestTurn1.tts_segments.length).toBeGreaterThanOrEqual(3);

      // 4. Simulate Barge-In on Turn 1 after only segment 0 was played!
      const intRes = await app.inject({
        method: 'POST',
        url: `/api/v1/calls/${callId}/interrupt`,
        headers: { cookie },
        payload: {
          turn_id: turn1.turn_id,
          played_segment_index: 0,
        },
      });
      expect(intRes.statusCode).toBe(200);
      expect(intRes.json().turn.interrupted).toBe(true);
      expect(intRes.json().turn.heard_text).toBe('我在听呢！');
      expect(intRes.json().turn.unheard_text).toContain('今天过得怎么样？');

      // 5. Submit Call Turn 2 (Barge-in follow-up speech)
      // Verify: call_started is NOT repeated, call_interrupted reminder IS injected once,
      // and assistant emits <通话：挂断> which we then cancel by interrupting!
      nextTranscriptText = '等一下，我突然想问你今晚吃什么？';
      nextAssistantReply = '今晚吃热汤面吧，那先这样，晚安啦。<通话：挂断>';
      const mp2 = buildMultipartWavPayload(wav1);
      const turn2Res = await app.inject({
        method: 'POST',
        url: `/api/v1/calls/${callId}/turns`,
        headers: {
          cookie,
          'idempotency-key': ulid(),
          'content-type': mp2.contentType,
        },
        payload: mp2.body,
      });
      expect(turn2Res.statusCode).toBe(201);
      const turn2 = turn2Res.json().turn;
      const turn2Gen = await waitForGen(turn2.generation_id);
      const turn2Snap = turn2Gen.runtimeSnapshot as {
        cc?: { mode?: string; configHash?: string };
        call_events?: Array<{ kind: string }>;
      };
      expect(turn2Snap.cc?.configHash).toBe(preConfigHash);
      expect(turn2Snap.cc?.mode).toBe('resume');
      expect(turn2Snap.call_events?.map((e) => e.kind)).toEqual(['call_interrupted']);

      const req2Trigger = capturedRequests.at(-1)!.messages.find((m) => m.isTrigger);
      expect(req2Trigger?.content).not.toContain(CALL_STARTED_INSTRUCTION);
      expect(req2Trigger?.content).toContain('上一轮语音回复在说到“我在听呢！”之后被猫猫插话打断');

      // Verify <通话：挂断> was stripped from visible assistant message content
      const turn2State = (await app.inject({ method: 'GET', url: `/api/v1/calls/${callId}`, headers: { cookie } })).json().active_turn;
      expect(turn2State.assistant_hangup_requested).toBe(true);
      const assistantMsg2 = await new MessageRepository(db).findById(turn2State.assistant_message_id);
      expect(assistantMsg2?.content).toBe('今晚吃热汤面吧，那先这样，晚安啦。');
      expect(assistantMsg2?.content).not.toContain('<通话：挂断>');

      // User interrupts Turn 2 before farewell finishes playing -> cancels AI active hangup!
      const cancelHangupInt = await app.inject({
        method: 'POST',
        url: `/api/v1/calls/${callId}/interrupt`,
        headers: { cookie },
        payload: { turn_id: turn2.turn_id, played_segment_index: 0 },
      });
      expect(cancelHangupInt.statusCode).toBe(200);
      expect(cancelHangupInt.json().turn.assistant_hangup_cancelled).toBe(true);
      expect(cancelHangupInt.json().call.status).toBe('active');

      // 6. Submit Call Turn 3 where AI says goodbye with <通话：挂断> and playback completes -> auto hangup!
      nextTranscriptText = '好呀，那你也早点睡，晚安！';
      nextAssistantReply = '嗯，晚安，做个好梦。<通话：挂断>';
      const mp3 = buildMultipartWavPayload(wav1);
      const turn3Res = await app.inject({
        method: 'POST',
        url: `/api/v1/calls/${callId}/turns`,
        headers: {
          cookie,
          'idempotency-key': ulid(),
          'content-type': mp3.contentType,
        },
        payload: mp3.body,
      });
      expect(turn3Res.statusCode).toBe(201);
      const turn3 = turn3Res.json().turn;
      await waitForGen(turn3.generation_id);

      const progRes = await app.inject({
        method: 'POST',
        url: `/api/v1/calls/${callId}/turns/${turn3.turn_id}/progress`,
        headers: { cookie },
        payload: { completed: true },
      });
      expect(progRes.statusCode).toBe(200);
      expect(progRes.json().call.status).toBe('ended');
      expect(progRes.json().call.end_reason).toBe('assistant_hangup');
      expect(progRes.json().call.ended_event_pending).toBe(true);

      // 7. Post-Call Normal Text Message 1 -> injects CALL_ENDED_INSTRUCTION once, preserves Claude P configHash!
      nextAssistantReply = '回到文字聊天啦，晚安猫猫！';
      const postMsg1 = await app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conv.id}/messages`,
        headers: { cookie, 'idempotency-key': ulid() },
        payload: { content: '挂断电话后再发一条文字' },
      });
      expect(postMsg1.statusCode).toBe(201);
      const postGen1Res = await app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conv.id}/generations`,
        headers: { cookie, 'idempotency-key': ulid() },
        payload: { message_ids: [postMsg1.json().message.id] },
      });
      expect(postGen1Res.statusCode).toBe(202);
      const postGen1 = await waitForGen(postGen1Res.json().generation.generation_id);
      const postSnap1 = postGen1.runtimeSnapshot as {
        cc?: { mode?: string; configHash?: string };
        call_events?: Array<{ kind: string }>;
      };
      expect(postSnap1.cc?.configHash).toBe(preConfigHash);
      expect(postSnap1.cc?.mode).toBe('resume');
      expect(postSnap1.call_events?.map((e) => e.kind)).toEqual(['call_ended']);
      const postReq1Trigger = capturedRequests.at(-1)!.messages.find((m) => m.isTrigger);
      expect(postReq1Trigger?.content).toContain(CALL_ENDED_INSTRUCTION);

      // 8. Post-Call Normal Text Message 2 -> CALL_ENDED_INSTRUCTION is NOT repeated!
      const postMsg2 = await app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conv.id}/messages`,
        headers: { cookie, 'idempotency-key': ulid() },
        payload: { content: '第二条普通文字消息' },
      });
      const postGen2Res = await app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conv.id}/generations`,
        headers: { cookie, 'idempotency-key': ulid() },
        payload: { message_ids: [postMsg2.json().message.id] },
      });
      const postGen2 = await waitForGen(postGen2Res.json().generation.generation_id);
      const postSnap2 = postGen2.runtimeSnapshot as { call_events?: unknown[] };
      expect(postSnap2.call_events).toBeUndefined();
      const postReq2Trigger = capturedRequests.at(-1)!.messages.find((m) => m.isTrigger);
      expect(postReq2Trigger?.content).not.toContain(CALL_ENDED_INSTRUCTION);

      // 9. Test 10-Minute No-User-Speech Auto-Hangup (idle_timeout) + Concurrent Hangup Idempotency
      const idleStart = await app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conv.id}/calls`,
        headers: { cookie },
        payload: { operation_key: 'op-idle-call' },
      });
      expect(idleStart.statusCode).toBe(201);
      const idleCallId = idleStart.json().call.call_id as string;

      // Backdate last_user_speech_at by 10 minutes + 5 seconds
      await db.execute(
        sql`UPDATE call_session_v1 SET last_user_speech_at = now() - interval '605 seconds' WHERE id = ${idleCallId}`,
      );
      const callSvc = getCallService(app)!;
      const swept = await callSvc.sweepIdleCalls();
      expect(swept).toBe(1);

      const afterIdle = await app.inject({
        method: 'GET',
        url: `/api/v1/calls/${idleCallId}`,
        headers: { cookie },
      });
      expect(afterIdle.json().call.status).toBe('ended');
      expect(afterIdle.json().call.end_reason).toBe('idle_timeout');

      // Concurrent/subsequent manual hangup is idempotent and preserves 'idle_timeout'
      const dupHangup = await app.inject({
        method: 'POST',
        url: `/api/v1/calls/${idleCallId}/hangup`,
        headers: { cookie },
        payload: { reason: 'user_hangup' },
      });
      expect(dupHangup.statusCode).toBe(200);
      expect(dupHangup.json().call.end_reason).toBe('idle_timeout');
      expect(dupHangup.json().call.duration_seconds).toBeGreaterThanOrEqual(1);

      // Verify 0-turn call created a call_summary message for the Call Bubble in chat,
      // and assistant-initiated call creates an assistant-side call_summary message
      const asstCallStart = await app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conv.id}/calls`,
        headers: { cookie },
        payload: { operation_key: 'op-assistant-call', initiated_by: 'assistant' },
      });
      expect(asstCallStart.statusCode).toBe(201);
      expect(asstCallStart.json().call.initiated_by).toBe('assistant');
      const asstCallId = asstCallStart.json().call.call_id as string;
      const asstHangup = await app.inject({
        method: 'POST',
        url: `/api/v1/calls/${asstCallId}/hangup`,
        headers: { cookie },
        payload: { reason: 'assistant_hangup' },
      });
      expect(asstHangup.statusCode).toBe(200);

      const allMsgsRes = await app.inject({
        method: 'GET',
        url: `/api/v1/conversations/${conv.id}/messages?limit=50`,
        headers: { cookie },
      });
      const allMsgs = allMsgsRes.json().messages as Array<{
        id: string;
        role: string;
        source_event?: Record<string, unknown>;
      }>;
      const call1Msgs = allMsgs.filter((m) => m.source_event?.call_id === callId);
      expect(call1Msgs.length).toBeGreaterThanOrEqual(6);
      expect(call1Msgs.every((m) => m.source_event?.call_status === 'ended')).toBe(true);
      expect(call1Msgs.every((m) => m.source_event?.initiated_by === 'user')).toBe(true);
      expect(Number(call1Msgs[0]?.source_event?.duration_seconds)).toBeGreaterThanOrEqual(1);

      const idleSummaryMsg = allMsgs.find((m) => m.source_event?.call_id === idleCallId);
      expect(idleSummaryMsg?.role).toBe('user');
      expect(idleSummaryMsg?.source_event?.kind).toBe('call_summary');

      const asstSummaryMsg = allMsgs.find((m) => m.source_event?.call_id === asstCallId);
      expect(asstSummaryMsg?.role).toBe('assistant');
      expect(asstSummaryMsg?.source_event?.kind).toBe('call_summary');
      expect(asstSummaryMsg?.source_event?.initiated_by).toBe('assistant');
    } finally {
      await app.close();
    }
  });

  it('defers auto-rotation during an active call, waits for 2 completed post-call text rounds, and retains exact last 30 valid messages while freezing full call history', async () => {
    const actor = await new ActorRepository(db).create({ slug: 'rotation-call-agent', name: '轮换伙伴' });
    await new AgentProfileRepository(db).upsert({
      agentId: actor.id,
      systemPrompt: '测试轮换系统提示词',
      userManaged: { configuration_state: 'ready' },
    });
    const user = await new UserAccountRepository(db).create({
      username: 'rotation-call-owner',
      passwordHash: 'unused',
    });
    const sessionToken = (await new DeviceSessionService(new DeviceSessionRepository(db)).issue(user.id, {})).token;
    const cookie = `yanlan_session=${sessionToken}`;

    const secret = new InMemorySecretStore(Buffer.alloc(32, 19).toString('base64'));
    const connection = await new ProviderConnectionRepository(db).create({
      provider: 'openai-compatible',
      name: 'rot-conn',
      baseUrl: 'https://fixture.example/v1',
      keyRef: 'openai-compatible:sk_rot',
      apiKeyCiphertext: Buffer.from(await secret.encrypt('rot-secret')),
      enabled: 1,
    });
    await new ProviderModelRepository(db).upsertMany(
      connection.id,
      [{ modelId: 'rot-model', contextLength: 32768 }],
      new Date(),
    );
    await new RuntimeConfigRepository(db).create({
      agentId: actor.id,
      runtimeType: 'openai-compatible',
      providerConnectionId: connection.id,
      model: 'rot-model',
      params: {},
      capabilities: { tools: true },
    });

    const conv = await new ConversationRepository(db).create({ agentId: actor.id, title: '轮换与通话协同会话' });

    const skillsSvc = new SkillService(db);
    const memorySvc = new ManagedMemoryService(db);
    const rotationSvc = new RotationService(db, skillsSvc, memorySvc);

    await db.execute(
      sql`INSERT INTO agent_settings_v03 (agent_id, config)
          VALUES (${actor.id}, '{"memory":"managed","tools":{}}'::jsonb)
          ON CONFLICT (agent_id) DO UPDATE SET config = excluded.config, updated_at = now()`,
    );
    await db.execute(
      sql`INSERT INTO skill_package_v1 (id, owner_user_id, name, description, version, source, manifest, size_bytes)
          VALUES ('skill-rot-call', ${user.id}, '日常整理', '测试整理技能', ${'a'.repeat(64)}, '{}'::jsonb, '[]'::jsonb, 10)
          ON CONFLICT (id) DO NOTHING`,
    );
    await db.execute(
      sql`INSERT INTO agent_skill_v1 (agent_id, skill_id, enabled)
          VALUES (${actor.id}, 'skill-rot-call', true)
          ON CONFLICT (agent_id, skill_id) DO UPDATE SET enabled = true`,
    );
    await rotationSvc.save(actor.id, {
      conversation_id: conv.id,
      skill_id: 'skill-rot-call',
      enabled: false,
      auto_enabled: true,
      message_interval: 62,
    });

    let replyCounter = 0;
    const registry = new RuntimeRegistry().register('openai-compatible', () =>
      new OpenRouterRuntime({
        apiKey: 'fictional',
        runtimeIdentity: 'openai-compatible',
        fetchImpl: async () => {
          replyCounter += 1;
          return new Response(
            `data: ${JSON.stringify({ choices: [{ delta: { content: `助手第${replyCounter}条回复。` }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
            { headers: { 'content-type': 'text/event-stream' } },
          );
        },
      }),
    );

    let turnSpeechCounter = 0;
    const app = buildApp({
      db,
      logger: false,
      secretStore: secret,
      runtimeRegistry: registry,
      voiceInputTransport: {
        stt: {
          baseUrl: 'https://stt.fixture.example/v1',
          key: 'fake-stt-key',
          model: 'whisper-1',
        },
        fetchImpl: async () => {
          turnSpeechCounter += 1;
          return Response.json({ text: `通话中第${turnSpeechCounter}句用户发言` });
        },
      },
      config: loadConfig({
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        YANLAN_ATTACHMENT_DIR: tmpDir,
        AVATAR_DATA_DIR: `${tmpDir}/avatars`,
      }),
    });

    const waitForGen = async (genId: string) => {
      for (let i = 0; i < 100; i += 1) {
        const g = await new GenerationRepository(db).findById(genId);
        if (g && ['completed', 'failed', 'aborted'].includes(g.status)) return g;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`generation ${genId} timed out`);
    };

    const sendNormalTextRound = async (text: string) => {
      const mRes = await app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conv.id}/messages`,
        headers: { cookie, 'idempotency-key': ulid() },
        payload: { content: text },
      });
      expect(mRes.statusCode).toBe(201);
      const gRes = await app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conv.id}/generations`,
        headers: { cookie, 'idempotency-key': ulid() },
        payload: { message_ids: [mRes.json().message.id] },
      });
      expect(gRes.statusCode).toBe(202);
      const genId = gRes.json().generation.generation_id as string;
      await waitForGen(genId);
      await observeCompleted(rotationSvc, genId);
      return genId;
    };

    try {
      // 1. Send 14 normal text rounds before call (28 messages)
      for (let i = 1; i <= 14; i += 1) {
        await sendNormalTextRound(`通话前文字消息 #${i}`);
      }

      // 2. Start voice call and complete 4 call turns (8 messages, total 36 messages >= 32 newMessageInterval!)
      const startRes = await app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conv.id}/calls`,
        headers: { cookie },
        payload: { operation_key: 'op-rot-call' },
      });
      const callId = startRes.json().call.call_id as string;
      const wav = makeValidWavBuffer(0.5);

      let lastCallGenId = '';
      for (let t = 1; t <= 4; t += 1) {
        const mp = buildMultipartWavPayload(wav);
        const tRes = await app.inject({
          method: 'POST',
          url: `/api/v1/calls/${callId}/turns`,
          headers: { cookie, 'idempotency-key': ulid(), 'content-type': mp.contentType },
          payload: mp.body,
        });
        expect(tRes.statusCode).toBe(201);
        lastCallGenId = tRes.json().turn.generation_id;
        await waitForGen(lastCallGenId);
        // Interrupt turn 2 to verify an interrupted assistant turn counts as 1 message
        if (t === 2) {
          await app.inject({
            method: 'POST',
            url: `/api/v1/calls/${callId}/interrupt`,
            headers: { cookie },
            payload: { turn_id: tRes.json().turn.turn_id, played_segment_index: 0 },
          });
        }
      }

      // Verify auto-rotation was deferred during the active call (0 tasks in rotation_task_v1)
      await observeCompleted(rotationSvc, lastCallGenId);
      const tasksDuringCall = (
        await db.execute<{ n: number }>(
          sql`SELECT count(*)::int AS n FROM rotation_task_v1 WHERE conversation_id = ${conv.id}`,
        )
      ).rows[0]!.n;
      expect(tasksDuringCall).toBe(0);

      const callDuring = (await app.inject({ method: 'GET', url: `/api/v1/calls/${callId}`, headers: { cookie } })).json().call;
      expect(callDuring.rotation_deferred).toBe(true);

      // 3. Hang up the call
      const hangupRes = await app.inject({
        method: 'POST',
        url: `/api/v1/calls/${callId}/hangup`,
        headers: { cookie },
        payload: { reason: 'user_hangup' },
      });
      expect(hangupRes.statusCode).toBe(200);
      expect(hangupRes.json().call.rotation_deferred).toBe(true);
      expect(hangupRes.json().call.post_call_text_rounds_required).toBe(2);
      expect(hangupRes.json().call.post_call_text_rounds_completed).toBe(0);

      // 4. Send Post-Call Normal Text Round 1 -> must STILL defer (1 < 2)!
      await sendNormalTextRound('通话结束后第 1 轮普通文字消息');
      const tasksAfterRound1 = (
        await db.execute<{ n: number }>(
          sql`SELECT count(*)::int AS n FROM rotation_task_v1 WHERE conversation_id = ${conv.id}`,
        )
      ).rows[0]!.n;
      expect(tasksAfterRound1).toBe(0);

      const callAfterR1 = (await app.inject({ method: 'GET', url: `/api/v1/calls/${callId}`, headers: { cookie } })).json().call;
      expect(callAfterR1.rotation_deferred).toBe(true);
      expect(callAfterR1.post_call_text_rounds_completed).toBe(1);

      // 5. Send Post-Call Normal Text Round 2 -> reaches 2 completed post-call text rounds -> enqueues rotation_task_v1!
      await sendNormalTextRound('通话结束后第 2 轮普通文字消息');
      const taskRow = (
        await db.execute<RotationTask>(
          sql`SELECT * FROM rotation_task_v1 WHERE conversation_id = ${conv.id} AND mode = 'auto' LIMIT 1`,
        )
      ).rows[0];
      expect(taskRow).toBeTruthy();

      // 6. Freeze and complete the rotation task and verify:
      // - Full call history + pre-call history + post-call rounds are included in range_snapshot.source_ids (40 messages)!
      // - New context_epoch_v1 retains exact last 30 valid messages (NOT 30 rounds!)
      const token = ulid();
      await db.execute(
        sql`UPDATE rotation_task_v1 SET status = 'running', lease_token = ${token}, lease_until = now() + interval '90 seconds' WHERE id = ${taskRow!.id}`,
      );
      const claimedTask = await rotationSvc.task(taskRow!.id);
      const range = await rotationSvc.freeze(claimedTask);
      expect(range).toBeTruthy();
      // Total messages = 14*2 (pre-call) + 4*2 (call) + 2*2 (post-call) = 40 messages
      expect(range!.source_ids.length).toBe(40);

      const frozenTask = await rotationSvc.task(taskRow!.id);
      await rotationSvc.complete({ ...frozenTask, lease_token: token });
      const epoch = await currentEpoch(db, conv.id);
      expect(epoch).toBeTruthy();
      expect(epoch!.basis_message_ids.length).toBe(30);
    } finally {
      await app.close();
    }
  });
});
