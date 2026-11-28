import { beforeAll, beforeEach, afterEach, afterAll, it, expect, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';
import { buildApp, getRotationRunner } from '../src/server/app.js';
import { loadConfig } from '../src/config/load.js';
import { RuntimeRegistry } from '../src/runtime/registry.js';
import { OpenRouterRuntime } from '../src/runtime/openrouter/runtime.js';
import { InMemorySecretStore } from '../src/secret/SecretStore.js';
import {
  UserAccountRepository,
  DeviceSessionRepository,
  ActorRepository,
  AgentProfileRepository,
  ProviderConnectionRepository,
  RuntimeConfigRepository,
  ConversationRepository,
  GenerationRepository,
  MessageRepository,
  GenerationMessageLinkRepository,
} from '../src/repository/index.js';
import { DeviceSessionService } from '../src/auth/device-session.js';
import { ManagedMemoryService } from '../src/managed-memory/service.js';
import { SkillService } from '../src/skills/service.js';
import { packageFiles } from '../src/skills/package.js';
import { RotationService } from '../src/rotation/service.js';
import { MemoryReviewService } from '../src/rotation/review.js';
import { currentEpoch } from '../src/rotation/epoch.js';
import { resolveContextBudget } from '../src/context/budget.js';
import type { RuntimeSnapshot } from '../src/chat/types.js';
import { ulid } from '../src/types/ulid.js';

let t: TestDb,
  app: ReturnType<typeof buildApp>,
  dir: string,
  agent: string,
  cid: string,
  uid: string,
  cookie: string,
  skills: SkillService,
  memory: ManagedMemoryService,
  service: RotationService,
  review: MemoryReviewService,
  skillId: string;
let plans: Array<() => Promise<{ name: string; args: Record<string, unknown> }>>, maintenanceCalls: number;
const wires: Record<string, unknown>[] = [];

beforeAll(async () => {
  t = await createTestDb(resolveTestDatabaseUrl()!);
  dir = await mkdtemp('/tmp/yanlan-manual-rotation-');
});
afterAll(async () => {
  await t.pool.end();
  await rm(dir, { recursive: true, force: true });
});
afterEach(async () => {
  await app?.close();
});
beforeEach(async () => {
  await t.truncateAll();
  plans = [];
  maintenanceCalls = 0;
  wires.length = 0;
  const user = await new UserAccountRepository(t.db).create({ username: 'fictional-manual-owner', passwordHash: 'unused' });
  uid = user.id;
  cookie = 'yanlan_session=' + (await new DeviceSessionService(new DeviceSessionRepository(t.db)).issue(uid, {})).token;
  agent = (await new ActorRepository(t.db).create({ slug: 'fictional-manual', name: '虚构手动轮换伙伴' })).id;
  await new AgentProfileRepository(t.db).upsert({ agentId: agent, systemPrompt: '我是虚构伙伴。', userManaged: { configuration_state: 'ready' } });
  const secret = new InMemorySecretStore(Buffer.alloc(32, 9).toString('base64'));
  const provider = await new ProviderConnectionRepository(t.db).create({
    provider: 'openai-compatible',
    name: 'fixture',
    baseUrl: 'https://fixture.example/v1',
    apiKeyCiphertext: Buffer.from(await secret.encrypt('fictional-only')),
    keyRef: 'fictional',
  });
  await new RuntimeConfigRepository(t.db).create({
    agentId: agent,
    runtimeType: 'openai-compatible',
    providerConnectionId: provider.id,
    model: 'fictional-manual-model',
    params: {},
    capabilities: { tools: true, context_window_mode: 'manual', context_window_tokens: 200000 },
  });
  memory = new ManagedMemoryService(t.db);
  await memory.saveSettings(agent, { memory: 'managed', tools: {} });
  skills = new SkillService(t.db);
  const installed = await skills.install(
    uid,
    packageFiles([{ path: 'SKILL.md', data: Buffer.from('---\nname: fictional-manual\ndescription: 虚构手动整理\n---\n按新规则安全整理。') }]),
    { type: 'upload' },
    'fixture',
    '127.0.0.1',
  );
  skillId = installed.skill.id;
  await skills.grant(uid, agent, skillId, true, 'fixture', '127.0.0.1');
  cid = (await new ConversationRepository(t.db).create({ agentId: agent, title: '虚构手动轮换对话' })).id;
  service = new RotationService(t.db, skills, memory);
  review = new MemoryReviewService(t.db);
  await service.save(agent, { conversation_id: cid, skill_id: skillId, auto_enabled: false });
  const registry = new RuntimeRegistry().register(
    'openai-compatible',
    (snap) =>
      new OpenRouterRuntime({
        params: (snap as RuntimeSnapshot).params,
        apiKey: 'fictional',
        fetchImpl: async (_url, init) => {
          const wire = JSON.parse(String(init?.body));
          wires.push(wire);
          const internal = String(wire.messages[0].content).includes('[后台上下文轮换权限]');
          let delta: unknown = { content: '正常回复' },
            finish = 'stop';
          if (internal) {
            maintenanceCalls++;
            if (plans.length) {
              const p = await plans.shift()!();
              delta = { tool_calls: [{ index: 0, id: 'manual-call-' + maintenanceCalls, type: 'function', function: { name: p.name, arguments: JSON.stringify(p.args) } }] };
              finish = 'tool_calls';
            } else {
              delta = { content: '手动上下文轮换已完成。' };
            }
          }
          return new Response('data: ' + JSON.stringify({ choices: [{ delta, finish_reason: finish }] }) + '\n\ndata: [DONE]\n\n', {
            headers: { 'content-type': 'text/event-stream' },
          });
        },
      }),
  );
  app = buildApp({
    db: t.db,
    logger: false,
    secretStore: secret,
    runtimeRegistry: registry,
    config: loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'silent', YANLAN_ATTACHMENT_DIR: dir, AVATAR_DATA_DIR: dir + '/avatars' }),
  });
});

async function seedRound(text = '虚构新消息') {
  const messages = new MessageRepository(t.db);
  const u = await messages.create({ conversationId: cid, conversationSeq: await messages.nextConversationSeq(cid), authorKind: 'user', role: 'user', content: text });
  const ai = await messages.create({ conversationId: cid, conversationSeq: await messages.nextConversationSeq(cid), authorKind: 'ai', authorId: agent, role: 'assistant', content: '好', status: 'complete' });
  const budget = resolveContextBudget({ params: {}, capabilities: { context_window_mode: 'manual', context_window_tokens: 200000 }, tools: [] });
  const gen = await new GenerationRepository(t.db).create({
    conversationId: cid,
    agentId: agent,
    status: 'completed',
    runtimeSnapshot: { runtime_type: 'openai-compatible', model: 'fictional-manual-model', params: {}, capabilities: { tools: true }, context_policy: { budget, truncatedMessageCount: 0 } },
    systemPromptSnapshot: '',
    createdAt: new Date(),
    finishedAt: new Date(),
  });
  const links = new GenerationMessageLinkRepository(t.db);
  await links.create({ generationId: gen.id, messageId: u.id, direction: 'input', seqInGeneration: 1, roleSnapshot: 'user', contentSnapshot: u.content, isTrigger: true });
  await links.create({ generationId: gen.id, messageId: ai.id, direction: 'output', seqInGeneration: 2, roleSnapshot: 'assistant', contentSnapshot: ai.content, isTrigger: false });
  return gen.id;
}

it('executes manual rotation through auto_v1 with auto_enabled=false, leaves auto_enabled unchanged, and handles no_new_chat cleanly', async () => {
  const emptyRes = await app.inject({ method: 'POST', url: `/api/v1/agents/${agent}/rotation/run`, headers: { cookie }, payload: {} });
  expect(emptyRes.statusCode).toBe(200);
  expect(emptyRes.json()).toMatchObject({ ok: false, no_new_chat: true });
  expect(await currentEpoch(t.db, cid)).toBeUndefined();

  await seedRound('准备触发手动轮换');
  plans = [async () => ({ name: 'memory_create', args: { section: 'DAILY', title: '虚构手动记忆提案', content: '来自手动 auto_v1', read_policy: 'MANUAL' } })];
  const runRes = await app.inject({ method: 'POST', url: `/api/v1/agents/${agent}/rotation/run`, headers: { cookie }, payload: {} });
  expect(runRes.statusCode).toBe(200);
  expect(runRes.json()).toMatchObject({
    ok: true,
    deduplicated: false,
    task: { mode: 'manual', auto_v1: true, trigger_source: 'manual' },
  });

  await vi.waitFor(async () => {
    const row = (await t.pool.query('SELECT status, mode, snapshot FROM rotation_task_v1 WHERE agent_id=$1 ORDER BY created_at DESC LIMIT 1', [agent])).rows[0];
    expect(row?.status).toBe('completed');
    return row;
  }, { timeout: 10000 });

  expect((await service.config(agent)).auto_enabled).toBe(false);
  expect(await currentEpoch(t.db, cid)).toBeTruthy();
  expect(wires[0] && String((wires[0].messages as { content: string }[])[0].content)).toContain('[后台上下文轮换权限]');
  expect((await review.list(agent)).proposals).toHaveLength(1);
});

it('deduplicates concurrent manual triggers and active auto tasks on the same epoch', async () => {
  await seedRound('并发去重测试');
  const first = await app.inject({ method: 'POST', url: `/api/v1/agents/${agent}/rotation/run`, headers: { cookie }, payload: {} });
  const second = await app.inject({ method: 'POST', url: `/api/v1/agents/${agent}/rotation/run`, headers: { cookie }, payload: {} });
  expect(first.json().deduplicated).toBe(false);
  expect(second.json().deduplicated).toBe(true);
  expect(second.json().task.id).toBe(first.json().task.id);
  expect((await t.pool.query('SELECT count(*)::int n FROM rotation_task_v1 WHERE agent_id=$1', [agent])).rows[0].n).toBe(1);
});

it('waits cleanly during active chat or call and retries failed tasks without mutating old task rows', async () => {
  await seedRound('等待安全边界及失败重跑');
  const activeGen = await new GenerationRepository(t.db).create({
    agentId: agent,
    conversationId: cid,
    status: 'streaming',
    runtimeSnapshot: { runtime_type: 'openai-compatible', model: 'fictional' },
    systemPromptSnapshot: 'fixture',
  });
  const waitingRes = await app.inject({ method: 'POST', url: `/api/v1/agents/${agent}/rotation/run`, headers: { cookie }, payload: {} });
  expect(waitingRes.json().task.status).toBe('waiting');
  expect(waitingRes.json().task.stage).toBe('waiting_chat_submission');

  await t.pool.query("UPDATE generation SET status='completed' WHERE id=$1", [activeGen.id]);
  const failedOldId = ulid();
  await t.pool.query("UPDATE rotation_task_v1 SET status='failed', error_code='tool_error', finished_at=now() WHERE id=$1", [waitingRes.json().task.id]);
  await t.pool.query(
    `INSERT INTO rotation_task_v1(id, agent_id, conversation_id, mode, status, stage, trigger_epoch_key, error_code, snapshot, finished_at)
     VALUES($1, $2, $3, 'auto', 'failed', 'validating_completion', 'initial', 'tool_error', '{"auto_v1":true}'::jsonb, now())`,
    [failedOldId, agent, cid],
  );

  const retryRes = await app.inject({
    method: 'POST',
    url: `/api/v1/agents/${agent}/rotation/run`,
    headers: { cookie },
    payload: { retry_task_id: failedOldId },
  });
  expect(retryRes.statusCode).toBe(200);
  expect(retryRes.json().task.id).not.toBe(failedOldId);
  expect(retryRes.json().task.retried_from_task_id).toBe(failedOldId);

  await vi.waitFor(async () => {
    const row = (await t.pool.query('SELECT status FROM rotation_task_v1 WHERE id=$1', [retryRes.json().task.id])).rows[0];
    expect(row?.status).toBe('completed');
  }, { timeout: 10000 });

  // Original failed task row stays completely untouched
  const oldAfter = (await t.pool.query('SELECT status, error_code FROM rotation_task_v1 WHERE id=$1', [failedOldId])).rows[0];
  expect(oldAfter).toEqual({ status: 'failed', error_code: 'tool_error' });
  expect(getRotationRunner(app)).toBeTruthy();
});
