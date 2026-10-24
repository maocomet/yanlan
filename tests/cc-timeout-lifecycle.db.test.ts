import { expect, it, vi } from 'vitest';
import { createTestDb, resolveTestDatabaseUrl } from './helpers/test-db.js';
import { ActorRepository, ConversationRepository, GenerationRepository, GenerationMessageLinkRepository, MessageRepository, GenerationUsageRepository, GenerationEventRepository } from '../src/repository/index.js';
import { TransactionManager } from '../src/db/db.js';
import { InMemorySecretStore } from '../src/secret/SecretStore.js';
import { GenerationLifecycleService } from '../src/chat/lifecycle.js';
import { GenerationRunRegistry } from '../src/chat/run-registry.js';
import { GenerationEventBus } from '../src/sse/live-bus.js';
import { RuntimeRegistry } from '../src/runtime/registry.js';
import type { ChatRuntime } from '../src/runtime/interface.js';

it('deadline retains timeout history and waits for cancellation of the actual remote run before retry can return', async () => {
  const t = await createTestDb(resolveTestDatabaseUrl()!);
  let finishAbort!: () => void;
  const cancelled = new Promise<void>(resolve => { finishAbort = resolve; });
  try {
    await t.truncateAll();
    const agent = await new ActorRepository(t.db).create({ slug: 'fictional-timeout', name: '虚构超时测试' });
    const conversation = await new ConversationRepository(t.db).create({ agentId: agent.id });
    const repo = new GenerationRepository(t.db);
    const gen = await repo.create({ conversationId: conversation.id, agentId: agent.id, runtimeSnapshot: { runtime_type: 'external', model: 'fictional', params: { generation_timeout_ms: 1000 }, context_messages: [] }, systemPromptSnapshot: 'fictional', status: 'pending' });
    const abort = vi.fn(async () => { await cancelled; return 'aborted' as const; });
    const runtime: ChatRuntime = {
      runtimeType: 'external', abort,
      async stream(_request, deps) {
        await new Promise<void>(resolve => {
          if (deps.signal?.aborted) resolve(); else deps.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        return { status: 'aborted', messageIds: [], usage: null, error: null };
      },
      async generate() { throw Error('not used'); },
      async status() { return { status: 'ok' }; },
      async usage() { return { accuracy: 'unavailable' }; },
    };
    const registry = new GenerationRunRegistry();
    const lifecycle = new GenerationLifecycleService({ tx: new TransactionManager(t.db), generationRepo: repo, linkRepo: new GenerationMessageLinkRepository(t.db), messageRepo: new MessageRepository(t.db), usageRepo: new GenerationUsageRepository(t.db), eventRepo: new GenerationEventRepository(t.db), bus: new GenerationEventBus(), registry: new RuntimeRegistry().register('external', () => runtime), secretStore: new InMemorySecretStore(Buffer.alloc(32, 7).toString('base64')), runRegistry: registry });
    let returned = false;
    const running = lifecycle.run(gen.id).then(() => { returned = true; });
    try {
      await vi.waitFor(() => expect(abort).toHaveBeenCalledWith(gen.id), { timeout: 4000 });
      expect((await repo.findById(gen.id))?.errorCode).toBe('timeout');
      expect(returned).toBe(false); expect(registry.size()).toBe(1);
    } finally { finishAbort(); await running; }
    expect(registry.size()).toBe(0);
    const events = await new GenerationEventRepository(t.db).listByGeneration(gen.id);
    expect(events.filter(e => e.eventType === 'generation.error')).toHaveLength(1);
    expect(events.some(e => e.eventType === 'generation.completed')).toBe(false);
    expect((await repo.findById(gen.id))?.status).toBe('failed');
    expect((await t.pool.query('SELECT count(*)::int AS n FROM context_epoch_v1')).rows[0].n).toBe(0);
    expect((await t.pool.query('SELECT count(*)::int AS n FROM memory_review_v1')).rows[0].n).toBe(0);
  } finally { finishAbort?.(); await t.pool.end(); }
});
