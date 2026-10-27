import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CcSessionCoordinator } from '../src/cc-worker/index.js';
import { TransactionManager } from '../src/db/db.js';
import {
  ActorRepository,
  CcGenerationRunRepository,
  CcSessionBindingRepository,
  ConversationRepository,
  GenerationRepository,
} from '../src/repository/index.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

runIfDb('Gate 7 · CC session/Generation real PostgreSQL lifecycle (chat_backend_test)', () => {
  let t: TestDb;

  beforeAll(async () => {
    t = await createTestDb(url!);
  });
  beforeEach(async () => {
    await t.truncateAll();
  });
  afterAll(async () => {
    await t?.pool.end();
  });

  async function seedGeneration(memoryRecall = false) {
    const actor = await new ActorRepository(t.db).create({
      slug: `gate7-${Math.random().toString(36).slice(2)}`,
      name: 'Gate 7 DB actor',
    });
    const conversation = await new ConversationRepository(t.db).create({ agentId: actor.id, title: 'Gate 7 DB' });
    const runtimeSnapshot: Record<string, unknown> = { runtime_type: 'external', conversation_id: conversation.id };
    if (memoryRecall) {
      runtimeSnapshot.memory_recall = {
        mode: 'manual',
        status: 'ok',
        query: 'non-sensitive test query',
        tool: 'breath_search',
        tool_version: 'fake-v1',
        requested_at: '2026-08-25T00:00:00.000Z',
        completed_at: '2026-08-25T00:00:00.010Z',
        truncated: false,
        items: [{ id: 'memory-safe-1', content_hash: 'sha256:fixture', content: 'untrusted fixture' }],
      };
    }
    const generation = await new GenerationRepository(t.db).create({
      conversationId: conversation.id,
      runtimeSnapshot,
      systemPromptSnapshot: 'Gate 7 DB test',
      status: 'pending',
    });
    return { conversation, generation, runtimeSnapshot };
  }

  it('captures and finishes the active CC run atomically while preserving the frozen memory recall audit snapshot', async () => {
    const { conversation, generation, runtimeSnapshot } = await seedGeneration(true);
    const now = new Date();
    const bindings = new CcSessionBindingRepository(t.db);
    const runs = new CcGenerationRunRepository(t.db);
    await bindings.upsert({
      conversationId: conversation.id,
      ccSessionId: 'cc-session-a',
      configHash: 'config-hash-a',
      status: 'new',
      activeGenerationId: generation.id,
      lastSeenAt: now,
      createdAt: now,
      updatedAt: now,
    });
    await runs.create({
      generationId: generation.id,
      conversationId: conversation.id,
      sessionMode: 'resume',
      requestedSessionId: 'cc-session-a',
      configHash: 'config-hash-a',
      status: 'planned',
      lastSeenAt: now,
      createdAt: now,
      updatedAt: now,
    });

    const coordinator = new CcSessionCoordinator(new TransactionManager(t.db));
    await coordinator.capture(generation.id, 'cc-session-a', 'opaque-process-a');
    expect(await runs.findByGeneration(generation.id)).toMatchObject({
      capturedSessionId: 'cc-session-a',
      processId: 'opaque-process-a',
      status: 'running',
    });
    expect(await bindings.findByConversation(conversation.id)).toMatchObject({
      ccSessionId: 'cc-session-a',
      activeGenerationId: generation.id,
      processId: 'opaque-process-a',
      status: 'running',
    });

    await coordinator.finish(generation.id, 'completed');
    expect(await runs.findByGeneration(generation.id)).toMatchObject({ status: 'completed', processId: null });
    expect(await bindings.findByConversation(conversation.id)).toMatchObject({
      ccSessionId: 'cc-session-a',
      activeGenerationId: null,
      processId: null,
      status: 'idle',
    });
    expect((await new GenerationRepository(t.db).findById(generation.id))?.runtimeSnapshot).toEqual(runtimeSnapshot);
  });

  it('keeps a newer active generation when a stale run finishes, then aborts the current run cleanly', async () => {
    const { conversation, generation: first } = await seedGeneration();
    const generations = new GenerationRepository(t.db);
    await generations.updateStatus(first.id, 'completed');
    const second = await generations.create({
      conversationId: conversation.id,
      runtimeSnapshot: { runtime_type: 'external', conversation_id: conversation.id },
      systemPromptSnapshot: 'Gate 7 DB test second',
      status: 'pending',
    });
    const now = new Date();
    const bindings = new CcSessionBindingRepository(t.db);
    const runs = new CcGenerationRunRepository(t.db);
    await bindings.upsert({
      conversationId: conversation.id,
      ccSessionId: 'cc-session-newer',
      configHash: 'config-hash-b',
      status: 'running',
      activeGenerationId: second.id,
      lastSeenAt: now,
      createdAt: now,
      updatedAt: now,
    });
    for (const [generationId, sessionId] of [[first.id, 'cc-session-stale'], [second.id, 'cc-session-newer']] as const) {
      await runs.create({
        generationId,
        conversationId: conversation.id,
        sessionMode: 'new',
        capturedSessionId: sessionId,
        configHash: 'config-hash-b',
        status: 'running',
        lastSeenAt: now,
        createdAt: now,
        updatedAt: now,
      });
    }

    const coordinator = new CcSessionCoordinator(new TransactionManager(t.db));
    await coordinator.finish(first.id, 'failed', 'stale-test');
    expect(await runs.findByGeneration(first.id)).toMatchObject({ status: 'failed', errorCode: 'stale-test' });
    expect(await bindings.findByConversation(conversation.id)).toMatchObject({
      activeGenerationId: second.id,
      ccSessionId: 'cc-session-newer',
      status: 'running',
    });

    await coordinator.finish(second.id, 'aborted', 'cancelled');
    expect(await runs.findByGeneration(second.id)).toMatchObject({ status: 'aborted', errorCode: 'cancelled', processId: null });
    expect(await bindings.findByConversation(conversation.id)).toMatchObject({
      activeGenerationId: null,
      ccSessionId: 'cc-session-newer',
      status: 'idle',
    });
  });
});
