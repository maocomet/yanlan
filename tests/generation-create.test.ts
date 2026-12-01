import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../src/config/types.js';
import {
  ActorRepository,
  AgentMCPLinkRepository,
  AgentProfileRepository,
  ConversationRepository,
  CcGenerationRunRepository,
  CcSessionBindingRepository,
  ExternalRuntimeConfigRepository,
  GenerationMessageLinkRepository,
  GenerationRepository,
  MCPServerRepository,
  MessageRepository,
  ProviderConnectionRepository,
  RuntimeConfigRepository,
  type ActorRow,
  type ConversationRow,
  type ExternalRuntimeConfigRow,
} from '../src/repository/index.js';
import { buildApp } from '../src/server/app.js';
import { ContextAssembler, HistoryBuilder, TriggerSelector } from '../src/context/index.js';
import { GenerationCreateService } from '../src/chat/index.js';
import { TransactionManager } from '../src/db/db.js';
import {
  LIST_AVATAR_GALLERY_DECLARATION,
  SET_MY_AVATAR_DECLARATION,
} from '../src/tools/index.js';
import { countRows, createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

/**
 * 5.3 Generation 创建（chat_backend_test）：Trigger 选择 + 创建即快照 + single-active +
 * Idempotency 重放先于并发 + runtime_snapshot 真正冻结 + executor 调度边界。
 *
 * 5.3 Review 覆盖：
 * - A. runtime_snapshot 冻结执行所需全部非 Secret 配置值 + secret_ref（base_url / key_ref /
 *   auth_token_ref / provider / model / params / capabilities）；修改原配置后快照不变；
 *   执行所需字段全部可由 snapshot + SecretStore(ref) 得到。
 * - B. executor 仅在 commit 后调用；同步 throw / async reject 不反转 202、不 rollback。
 * - C. message_ids 语义：缺省自动；显式 [] → 409；非空过滤后为空 → 409。
 * - D. ContextBudgetExceededError → 422 context_budget_exceeded。
 */

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

const AUTH = { authorization: 'Bearer test-token' };

/** 7.2 avatar 工具声明（resolveAgentTools 无条件注入；快照断言前缀）。 */
const AVATAR_DECLS = [LIST_AVATAR_GALLERY_DECLARATION, SET_MY_AVATAR_DECLARATION];

function testConfig(partial: Partial<AppConfig> = {}): AppConfig {
  return {
    host: '127.0.0.1',
    port: 4000,
    nodeEnv: 'test',
    logLevel: 'silent',
    logRedact: true,
    maxRequestBodyBytes: 1024 * 1024,
    authToken: 'test-token',
    ...partial,
  };
}

interface GenerationCreated {
  generation: {
    generation_id: string;
    status: string;
    trigger_messages: Array<{ message_id: string; conversation_seq: number; content: string }>;
    runtime_snapshot: Record<string, unknown>;
    system_prompt_snapshot: string;
    context: { system_prompt: string; message_count: number; assembled_by: string };
  };
}

runIfDb('5.3 · Generation 创建（chat_backend_test）', () => {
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

  async function makeApp(executor?: (id: string) => void | Promise<void>) {
    return buildApp({ config: testConfig(), db: t.db, logger: false, generationExecutor: executor });
  }

  async function seedAgent(): Promise<ActorRow> {
    const repo = new ActorRepository(t.db);
    return repo.create({ slug: `ag-${Math.random().toString(36).slice(2)}`, name: '测试 Agent' });
  }

  async function seedProfile(agentId: string, systemPrompt = '你是檐岚'): Promise<void> {
    await new AgentProfileRepository(t.db).upsert({ agentId, systemPrompt });
  }

  async function seedConversation(agentId: string): Promise<ConversationRow> {
    return new ConversationRepository(t.db).create({ agentId, title: '会话' });
  }

  /** seed 外部 Mock Runtime 配置（external_runtime_config + 关联 runtime_config）。 */
  async function seedExternalRuntime(
    agentId: string,
    opts: { baseUrl?: string; authTokenRef?: string; model?: string; params?: Record<string, unknown> } = {},
  ): Promise<{ external: ExternalRuntimeConfigRow; config: { id: string } }> {
    const external = await new ExternalRuntimeConfigRepository(t.db).create({
      name: `ext-${Math.random().toString(36).slice(2)}`,
      baseUrl: opts.baseUrl ?? 'http://127.0.0.1:9/mock',
      authTokenRef: opts.authTokenRef ?? 'mock-ext-token-ref',
      capabilities: {},
    });
    const config = await new RuntimeConfigRepository(t.db).create({
      agentId,
      runtimeType: 'external',
      model: opts.model ?? 'mock',
      params: opts.params ?? { mock_scenario: 'echo' },
      capabilities: {},
      externalRuntimeConfigId: external.id,
    });
    return { external, config };
  }

  /** seed Provider Runtime 配置（provider_connection + 关联 runtime_config）。 */
  async function seedProviderRuntime(
    agentId: string,
    opts: { baseUrl?: string; keyRef?: string } = {},
  ): Promise<{ connection: { id: string } }> {
    const connection = await new ProviderConnectionRepository(t.db).create({
      provider: 'openrouter',
      name: 'mock-or',
      baseUrl: opts.baseUrl ?? 'https://openrouter.ai/api/v1',
      apiKeyCiphertext: Buffer.from('fake-ciphertext'),
      keyRef: opts.keyRef ?? 'openrouter:sk_mock-or',
    });
    await new RuntimeConfigRepository(t.db).create({
      agentId,
      runtimeType: 'openrouter',
      model: 'mock-or-model',
      params: {},
      capabilities: {},
      providerConnectionId: connection.id,
    });
    return { connection };
  }

  /** 直接落库用户消息（conversation_seq 自动分配；输入侧 API 已在 5.1 验证）。 */
  async function userMsg(conversationId: string, content: string) {
    const repo = new MessageRepository(t.db);
    return repo.create({
      conversationId,
      conversationSeq: await repo.nextConversationSeq(conversationId),
      authorKind: 'user',
      role: 'user',
      content,
    });
  }

  /** 完整 seed：agent + profile + external runtime + conversation + N 条用户消息。 */
  async function seedChain(
    n: number,
  ): Promise<{ conv: ConversationRow; messages: Array<{ id: string }>; external: ExternalRuntimeConfigRow }> {
    const agent = await seedAgent();
    await seedProfile(agent.id, '你是檐岚');
    const { external } = await seedExternalRuntime(agent.id);
    const conv = await seedConversation(agent.id);
    const messages = [];
    for (let i = 1; i <= n; i += 1) {
      messages.push(await userMsg(conv.id, `M${i}`));
    }
    return { conv, messages, external };
  }

  async function postGeneration(
    app: Awaited<ReturnType<typeof makeApp>>,
    convId: string,
    opts: { body?: unknown; key?: string } = {},
  ) {
    return app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${convId}/generations`,
      headers: opts.key !== undefined ? { ...AUTH, 'idempotency-key': opts.key } : AUTH,
      payload: opts.body !== undefined ? (opts.body as Record<string, unknown>) : undefined,
    });
  }

  it('POST /generations → 202：创建即快照（generation + input links + runtime_snapshot 冻结执行所需字段）', async () => {
    const app = await makeApp();
    const { conv, messages, external } = await seedChain(2);

    const res = await postGeneration(app, conv.id);
    expect(res.statusCode).toBe(202);
    const body = res.json() as GenerationCreated;
    const gen = body.generation;
    expect(gen.generation_id).toBeTruthy();
    expect(gen.status).toBe('pending');
    expect(gen.trigger_messages.map((m) => m.message_id)).toEqual([messages[0]!.id, messages[1]!.id]);
    expect(gen.trigger_messages.map((m) => m.conversation_seq)).toEqual([1, 2]);
    expect(gen.trigger_messages.map((m) => m.content)).toEqual(['M1', 'M2']);
    // runtime_snapshot 必须冻结执行所需全部字段（base_url / auth_token_ref / model / params / capabilities）
    // + 5.8 Review D `conversation_id`（最小稳定执行字段，sticky routing session key 派生用）。
    expect(gen.runtime_snapshot).toEqual({
      context_policy:expect.objectContaining({budget:expect.objectContaining({source:'conservative-fallback',windowTokens:32768}),droppedRounds:0,retainedRounds:0,compressedAttachments:0,truncatedMessageCount:0}),
      runtime_type: 'external',
      model: 'mock',
      params: { mock_scenario: 'echo' },
      capabilities: {},
      provider_connection_id: null,
      external_runtime_config_id: external.id,
      base_url: 'http://127.0.0.1:9/mock',
      auth_token_ref: 'mock-ext-token-ref',
      conversation_id: conv.id,
      // 6.0/7.2：Agent 工具集创建时解析并冻结进 snapshot.tools（本例无 MCP link → avatar 声明显式冻结）
      memory_recall: expect.objectContaining({ schemaVersion: 1, status: 'disabled', mode: 'off', toolName: 'managed_memory', items: [] }),
      tools: [...AVATAR_DECLS],
    });
    expect(gen.system_prompt_snapshot).toBe('你是檐岚');
    expect(gen.context.system_prompt).toBe('你是檐岚');
    expect(gen.context.message_count).toBe(2);
    expect(gen.context.assembled_by).toBe('ContextAssembler');

    // DB 断言：generation 行 + 2 条 input link（seq 1..2、is_trigger=true、content_snapshot）。
    const genRow = await new GenerationRepository(t.db).findById(gen.generation_id);
    expect(genRow).toBeDefined();
    expect(genRow!.status).toBe('pending');
    expect(genRow!.systemPromptSnapshot).toBe('你是檐岚');
    expect(genRow!.runtimeSnapshot).toEqual({
      ...gen.runtime_snapshot,
      memory_recall: {
        ...gen.runtime_snapshot.memory_recall,
        query: 'M1\nM2',
        normalizedQuery: 'M1\nM2',
        promptSections: { always: '', recall: '' },
      },
      context_messages: messages.map((m, index) => ({
        messageId: m.id, role: 'user', content: m.content, isTrigger: true, sourceContent: m.content,
        timeContext: expect.objectContaining({
          version: 1, kind: 'user', mode: index === 0 ? 'first' : 'gap',
          at: expect.any(String), rendered_prefix: expect.any(String),
        }),
      })),
    });
    expect(genRow!.conversationId).toBe(conv.id);

    const links = await new GenerationMessageLinkRepository(t.db).listByGeneration(gen.generation_id);
    expect(links).toHaveLength(2);
    expect(links.map((l) => l.messageId)).toEqual([messages[0]!.id, messages[1]!.id]);
    expect(links.map((l) => l.seqInGeneration)).toEqual([1, 2]);
    expect(links.every((l) => l.direction === 'input' && l.isTrigger === true)).toBe(true);
    expect(links.map((l) => l.contentSnapshot)).toEqual(['M1', 'M2']);
    expect(links.every((l) => l.roleSnapshot === 'user')).toBe(true);
    await app.close();
  });

  it('runtime_snapshot 真正冻结：修改原 external_runtime_config / runtime_config 后快照不变', async () => {
    const app = await makeApp();
    const agent = await seedAgent();
    await seedProfile(agent.id, '你是檐岚');
    const { external, config } = await seedExternalRuntime(agent.id, {
      baseUrl: 'http://orig:9000/v1',
      authTokenRef: 'ref-ORIG',
      model: 'mock-orig',
      params: { mock_scenario: 'echo-orig' },
    });
    const conv = await seedConversation(agent.id);
    const sourceMessage=await userMsg(conv.id, 'M1');

    const res = await postGeneration(app, conv.id);
    expect(res.statusCode).toBe(202);
    const genId = (res.json() as GenerationCreated).generation.generation_id;
    const createdSnapshot = (await new GenerationRepository(t.db).findById(genId))!.runtimeSnapshot;

    // 修改 mutable current config（5.4 执行不得据此改变本 Generation）
    await new ExternalRuntimeConfigRepository(t.db).update(external.id, {
      baseUrl: 'http://changed:9999/v2',
      authTokenRef: 'ref-CHANGED',
    });
    await new RuntimeConfigRepository(t.db).update(config.id, { model: 'other-model', params: { x: 1 } });

    // 快照必须仍为创建时值（含全部执行所需字段）
    const after = (await new GenerationRepository(t.db).findById(genId))!.runtimeSnapshot;
    expect(after).toEqual(createdSnapshot);
    expect(after).toEqual({
      context_policy:expect.objectContaining({budget:expect.objectContaining({source:'conservative-fallback',windowTokens:32768}),droppedRounds:0,retainedRounds:0,compressedAttachments:0,truncatedMessageCount:0}),
      context_messages: [{
        messageId: sourceMessage.id, role: 'user', content: 'M1', isTrigger: true, sourceContent: 'M1',
        timeContext: expect.objectContaining({ version: 1, kind: 'user', mode: 'first', at: expect.any(String) }),
      }],
      runtime_type: 'external',
      model: 'mock-orig',
      params: { mock_scenario: 'echo-orig' },
      capabilities: {},
      provider_connection_id: null,
      external_runtime_config_id: external.id,
      base_url: 'http://orig:9000/v1',
      auth_token_ref: 'ref-ORIG',
      conversation_id: conv.id, // 5.8 Review D：最小稳定执行字段冻结
      memory_recall: expect.objectContaining({ schemaVersion: 1, status: 'disabled', mode: 'off', toolName: 'managed_memory', items: [] }),
      tools: [...AVATAR_DECLS], // 6.0/7.2：Agent 工具集创建时冻结；修改 mutable 配置（此处无 MCP link）快照不变
    });
    // 执行所需字段全部可由 snapshot + SecretStore(ref) 得到：base_url / auth_token_ref / model / params
    expect(after.base_url).toBe('http://orig:9000/v1');
    expect(after.auth_token_ref).toBe('ref-ORIG');
    expect(after.model).toBe('mock-orig');
    expect(after.params).toEqual({ mock_scenario: 'echo-orig' });
    await app.close();
  });

  it('6.0 snapshot.tools 冻结：启用 agent_mcp_link → cached_tools 冻结进快照，配置变化本代不变', async () => {
    const app = await makeApp();
    const agent = await seedAgent();
    await seedProfile(agent.id, '你是檐岚');
    await seedExternalRuntime(agent.id);
    const conv = await seedConversation(agent.id);
    await userMsg(conv.id, 'M1');

    // seed 一个带 cached_tools 的 MCP server + 启用 link
    const mcpServer = await new MCPServerRepository(t.db).create({
      name: `mcp-${Math.random().toString(36).slice(2)}`,
      url: 'http://127.0.0.1:9/mcp',
      transport: 'streamable-http',
      authType: 'none',
      cachedTools: [{ name: 'read_memory', description: '读记忆', parameters: { type: 'object' } }],
      status: 'connected',
    });
    await new AgentMCPLinkRepository(t.db).create({
      agentId: agent.id,
      mcpServerId: mcpServer.id,
      enabled: 1,
    });

    const res = await postGeneration(app, conv.id);
    expect(res.statusCode).toBe(202);
    const genId = (res.json() as GenerationCreated).generation.generation_id;
    const snapshot = (await new GenerationRepository(t.db).findById(genId))!.runtimeSnapshot;
    expect(snapshot.tools).toEqual([
      ...AVATAR_DECLS,
      { name: 'read_memory', description: '读记忆', parameters: { type: 'object' }, tool_kind: 'mcp', mcp_server_id: mcpServer.id },
    ]);

    // 修改 mutable MCP 配置（cached_tools 变更）→ 快照不变（本代用创建时的声明，下代生效 §12 #6）
    await new MCPServerRepository(t.db).update(mcpServer.id, {
      cachedTools: [{ name: 'write_memory' }],
    });
    const after = (await new GenerationRepository(t.db).findById(genId))!.runtimeSnapshot;
    expect(after.tools).toEqual([
      ...AVATAR_DECLS,
      { name: 'read_memory', description: '读记忆', parameters: { type: 'object' }, tool_kind: 'mcp', mcp_server_id: mcpServer.id },
    ]);
    await app.close();
  });

  it('6.0 snapshot.tools 权限边界：mcp_server enabled=0 → 工具不进 Agent 工具集', async () => {
    const app = await makeApp();
    const agent = await seedAgent();
    await seedProfile(agent.id);
    await seedExternalRuntime(agent.id);
    const conv = await seedConversation(agent.id);
    await userMsg(conv.id, 'M1');

    const mcpServer = await new MCPServerRepository(t.db).create({
      name: `mcp-off-${Math.random().toString(36).slice(2)}`,
      url: 'http://127.0.0.1:9/mcp',
      transport: 'streamable-http',
      authType: 'none',
      cachedTools: [{ name: 'off_tool' }],
      status: 'connected',
      enabled: 0,
    });
    await new AgentMCPLinkRepository(t.db).create({ agentId: agent.id, mcpServerId: mcpServer.id, enabled: 1 });

    const res = await postGeneration(app, conv.id);
    expect(res.statusCode).toBe(202);
    const genId = (res.json() as GenerationCreated).generation.generation_id;
    const snapshot = (await new GenerationRepository(t.db).findById(genId))!.runtimeSnapshot;
    expect(snapshot.tools).toEqual([...AVATAR_DECLS]); // 服务器级撤销门禁：MCP 工具不进工具集；avatar 声明仍无条件注入
    await app.close();
  });

  it('runtime_snapshot provider 分支：冻结 provider / base_url / key_ref（secret_ref 不存明文）', async () => {
    const app = await makeApp();
    const agent = await seedAgent();
    await seedProfile(agent.id);
    await seedProviderRuntime(agent.id, { baseUrl: 'https://openrouter.ai/api/v1', keyRef: 'openrouter:sk_or' });
    const conv = await seedConversation(agent.id);
    await userMsg(conv.id, 'M1');

    const res = await postGeneration(app, conv.id);
    expect(res.statusCode).toBe(202);
    const gen = (res.json() as GenerationCreated).generation;
    expect(gen.runtime_snapshot).toMatchObject({
      runtime_type: 'openrouter',
      provider: 'openrouter',
      base_url: 'https://openrouter.ai/api/v1',
      key_ref: 'openrouter:sk_or',
    });
    // Secret 不存明文：snapshot 无 api_key / 明文 token 字段
    expect(JSON.stringify(gen.runtime_snapshot)).not.toContain('fake-ciphertext');
    await app.close();
  });

  it('历史非法 Provider endpoint → Generation 创建 fail-closed 且不持久化、不调度', async () => {
    const executor = vi.fn();
    const app = await makeApp(executor);
    const agent = await seedAgent();
    await seedProfile(agent.id);
    await seedProviderRuntime(agent.id, { baseUrl: 'http://127.0.0.1:9999/private' });
    const conv = await seedConversation(agent.id);
    await userMsg(conv.id, 'M1');

    const res = await postGeneration(app, conv.id);
    expect(res.statusCode).toBe(500);
    expect((res.json() as { error: { code: string } }).error.code).toBe('provider_unconfigured');
    expect(executor).not.toHaveBeenCalled();
    expect(await countRows(t.pool, 'generation')).toBe(0);
    await app.close();
  });

  it('single-active：同会话第二次创建（无幂等键）→ 409 generation_in_progress', async () => {
    const app = await makeApp();
    const { conv } = await seedChain(1);
    expect((await postGeneration(app, conv.id)).statusCode).toBe(202);
    const res2 = await postGeneration(app, conv.id);
    expect(res2.statusCode).toBe(409);
    expect((res2.json() as { error: { code: string } }).error.code).toBe('generation_in_progress');
    await app.close();
  });

  it('并发：两条并发 POST → 一条 202 一条 409；DB 仅一条 active Generation', async () => {
    const app = await makeApp();
    const { conv } = await seedChain(1);
    const results = await Promise.all([postGeneration(app, conv.id), postGeneration(app, conv.id)]);
    const statuses = results.map((r) => r.statusCode).sort();
    expect(statuses).toEqual([202, 409]);
    const genRepo = new GenerationRepository(t.db);
    expect((await genRepo.findByStatus(['pending', 'running', 'streaming'])).items).toHaveLength(1);
    expect(await countRows(t.pool, 'generation')).toBe(1);
    await app.close();
  });

  it('幂等：同 key 同 body 重放原 202 + 原 generation_id（即使原 Generation running 也不 409）', async () => {
    const app = await makeApp();
    const { conv } = await seedChain(1);

    const key = 'idem-gen-1';
    const res1 = await postGeneration(app, conv.id, { key });
    expect(res1.statusCode).toBe(202);
    const genId = (res1.json() as GenerationCreated).generation.generation_id;

    // 幂等记录：resource_type=generation、resource_id=genId；scope 含实际 conversation_id
    //（5.6 Review B：scope 必须含资源 id，不用路由模板）
    const recs = await t.pool.query<{ resource_type: string; resource_id: string }>(
      `SELECT resource_type, resource_id FROM idempotency_record WHERE scope = $1`,
      [`POST /api/v1/conversations/${conv.id}/generations`],
    );
    expect(recs.rows).toHaveLength(1);
    expect(recs.rows[0]!.resource_type).toBe('generation');
    expect(recs.rows[0]!.resource_id).toBe(genId);

    // 把原 Generation 置为 running → 重放仍 202 + 原 id（不 409）
    await new GenerationRepository(t.db).updateStatus(genId, 'running');
    const res2 = await postGeneration(app, conv.id, { key });
    expect(res2.statusCode).toBe(202);
    const body2 = res2.json() as GenerationCreated;
    expect(body2.generation.generation_id).toBe(genId);
    expect(await countRows(t.pool, 'generation')).toBe(1);

    // 同 key 异 body → 409 conflict（不重放）
    const res3 = await postGeneration(app, conv.id, { key, body: { message_ids: ['some-other-message'] } });
    expect(res3.statusCode).toBe(409);
    expect((res3.json() as { error: { code: string } }).error.code).toBe('conflict');
    await app.close();
  });

  it('幂等 scope 含 conversation_id：不同会话 + 同 key → 独立幂等空间，不得跨会话 replay', async () => {
    const app = await makeApp();
    const a = await seedChain(1);
    const b = await seedChain(1);

    const key = 'idem-cross-conv';
    const r1 = await postGeneration(app, a.conv.id, { key });
    expect(r1.statusCode).toBe(202);
    const genA = (r1.json() as GenerationCreated).generation.generation_id;

    // 会话 B + 同 key（同 body）→ 独立执行，不得 replay 会话 A 的 generation
    const r2 = await postGeneration(app, b.conv.id, { key });
    expect(r2.statusCode).toBe(202);
    const genB = (r2.json() as GenerationCreated).generation.generation_id;
    expect(genB).not.toBe(genA);

    // 两个独立幂等记录：scope 各含实际 conversation_id
    const recs = await t.pool.query<{ scope: string; resource_id: string }>(
      `SELECT scope, resource_id FROM idempotency_record WHERE idempotency_key = $1`,
      [key],
    );
    expect(recs.rows).toHaveLength(2);
    const scopes = recs.rows.map((r) => r.scope).sort();
    expect(scopes).toEqual(
      [`POST /api/v1/conversations/${a.conv.id}/generations`, `POST /api/v1/conversations/${b.conv.id}/generations`].sort(),
    );
    expect(recs.rows.map((r) => r.resource_id).sort()).toEqual([genA, genB].sort());
    expect(await countRows(t.pool, 'generation')).toBe(2);
    await app.close();
  });

  it('显式 message_ids 只回答选中项（B 不进上下文、不落 link）', async () => {
    const app = await makeApp();
    const { conv, messages } = await seedChain(2);
    const [a, b] = messages;

    const res = await postGeneration(app, conv.id, { body: { message_ids: [a!.id] } });
    expect(res.statusCode).toBe(202);
    const body = res.json() as GenerationCreated;
    expect(body.generation.trigger_messages.map((m) => m.message_id)).toEqual([a!.id]);
    expect(body.generation.context.message_count).toBe(1);

    const links = await new GenerationMessageLinkRepository(t.db).listByGeneration(body.generation.generation_id);
    expect(links).toHaveLength(1);
    expect(links[0]!.messageId).toBe(a!.id);
    expect(links[0]!.isTrigger).toBe(true);
    expect(links.some((l) => l.messageId === b!.id)).toBe(false);
    await app.close();
  });

  it('message_ids 语义：显式空数组 [] → 409 invalid_state（禁止静默退回自动模式）', async () => {
    const app = await makeApp();
    const { conv } = await seedChain(2); // 有未答复消息，但显式 [] 必须拒绝

    const res = await postGeneration(app, conv.id, { body: { message_ids: [] } });
    expect(res.statusCode).toBe(409);
    expect((res.json() as { error: { code: string } }).error.code).toBe('invalid_state');
    expect(await countRows(t.pool, 'generation')).toBe(0);
    await app.close();
  });

  it('message_ids 语义：非空数组过滤后为空（属其他会话/已答复）→ 409 invalid_state', async () => {
    const app = await makeApp();
    const { conv } = await seedChain(2);
    const res = await postGeneration(app, conv.id, {
      body: { message_ids: ['01J00000000000000000000000'] },
    });
    expect(res.statusCode).toBe(409);
    expect((res.json() as { error: { code: string } }).error.code).toBe('invalid_state');
    await app.close();
  });

  it('无待答复消息（全部已 completed）→ 409 invalid_state', async () => {
    const app = await makeApp();
    const { conv, messages } = await seedChain(1);
    // 把消息标为"已答复"：completed Generation + is_trigger=true input link
    const g = await new GenerationRepository(t.db).create({
      conversationId: conv.id,
      runtimeSnapshot: { runtime_type: 'external', provider: 'mock' },
      systemPromptSnapshot: 'sp',
      status: 'completed',
    });
    await new GenerationMessageLinkRepository(t.db).create({
      generationId: g.id,
      messageId: messages[0]!.id,
      direction: 'input',
      seqInGeneration: 1,
      isTrigger: true,
      roleSnapshot: 'user',
      contentSnapshot: 'M1',
    });

    const res = await postGeneration(app, conv.id);
    expect(res.statusCode).toBe(409);
    expect((res.json() as { error: { code: string } }).error.code).toBe('invalid_state');
    await app.close();
  });

  it('Context budget 超限 → 422 context_budget_exceeded（protected context 超明确手动窗口）', async () => {
    const app = await makeApp();
    const agent = await seedAgent();
    // Explicit 8192 manual configuration keeps the fail-closed protection; auto is no longer a fabricated 8192 model limit.
    await seedProfile(agent.id, '你'.repeat(9000));
    await seedExternalRuntime(agent.id);
    const runtime = await new RuntimeConfigRepository(t.db).findByAgent(agent.id);
    await new RuntimeConfigRepository(t.db).update(runtime!.id, { capabilities: { context_window_mode: 'manual', context_window_tokens: 8192 } });
    const conv = await seedConversation(agent.id);
    await userMsg(conv.id, 'M1');

    const res = await postGeneration(app, conv.id);
    expect(res.statusCode).toBe(422);
    const err = (res.json() as { error: { code: string; message: string } }).error;
    expect(err.code).toBe('context_budget_exceeded');
    expect(err.message).toContain('预算超限');
    expect(await countRows(t.pool, 'generation')).toBe(0);
    await app.close();
  });

  it('conversation 不存在 → 404', async () => {
    const app = await makeApp();
    const res = await postGeneration(app, '01J00000000000000000000000');
    expect(res.statusCode).toBe(404);
    expect((res.json() as { error: { code: string } }).error.code).toBe('not_found');
    await app.close();
  });

  it('deleted conversation → 409 invalid_state（历史只读，不建新 Generation）', async () => {
    const app = await makeApp();
    const { conv } = await seedChain(1);
    await new ConversationRepository(t.db).softDelete(conv.id);
    const res = await postGeneration(app, conv.id);
    expect(res.statusCode).toBe(409);
    expect((res.json() as { error: { code: string } }).error.code).toBe('invalid_state');
    await app.close();
  });

  it('无 runtime_config → 500 provider_unconfigured（fail-closed，不创建）', async () => {
    const app = await makeApp();
    const agent = await seedAgent();
    await seedProfile(agent.id);
    const conv = await seedConversation(agent.id);
    await userMsg(conv.id, 'M1');

    const res = await postGeneration(app, conv.id);
    expect(res.statusCode).toBe(500);
    expect((res.json() as { error: { code: string } }).error.code).toBe('provider_unconfigured');
    expect(await countRows(t.pool, 'generation')).toBe(0);
    await app.close();
  });

  it('runtime_config 无 backend（无 provider/external id）→ 500 provider_unconfigured（fail-closed）', async () => {
    const app = await makeApp();
    const agent = await seedAgent();
    await seedProfile(agent.id);
    await new RuntimeConfigRepository(t.db).create({
      agentId: agent.id,
      runtimeType: 'external',
      model: 'mock',
      params: {},
      capabilities: {},
    });
    const conv = await seedConversation(agent.id);
    await userMsg(conv.id, 'M1');

    const res = await postGeneration(app, conv.id);
    expect(res.statusCode).toBe(500);
    expect((res.json() as { error: { code: string } }).error.code).toBe('provider_unconfigured');
    expect(await countRows(t.pool, 'generation')).toBe(0);
    await app.close();
  });

  it('executor 仅在 commit 后调用：executor 内可见已落库 Generation（status=pending）', async () => {
    const seen: string[] = [];
    const app = await makeApp(async (id) => {
      const g = await new GenerationRepository(t.db).findById(id);
      seen.push(g !== undefined ? g.status : 'MISSING');
    });
    const { conv } = await seedChain(1);

    const res = await postGeneration(app, conv.id);
    expect(res.statusCode).toBe(202);
    const genId = (res.json() as GenerationCreated).generation.generation_id;
    // executor 在 commit 后执行 → 能读到 pending 行（若 commit 前调用则为 MISSING）
    expect(seen).toEqual(['pending']);
    expect(genId).toBeTruthy();
    await app.close();
  });

  it('executor 同步 throw → 202 仍返回、Generation 已创建（不反转创建结果、不 rollback）', async () => {
    const app = await makeApp(() => {
      throw new Error('sync executor boom');
    });
    const { conv } = await seedChain(1);

    const res = await postGeneration(app, conv.id);
    expect(res.statusCode).toBe(202);
    expect(await countRows(t.pool, 'generation')).toBe(1);
    await app.close();
  });

  it('executor async reject → 202 仍返回、Generation 已创建（无 unhandled rejection）', async () => {
    const app = await makeApp(async () => {
      throw new Error('async executor boom');
    });
    const { conv } = await seedChain(1);

    const res = await postGeneration(app, conv.id);
    expect(res.statusCode).toBe(202);
    expect(await countRows(t.pool, 'generation')).toBe(1);
    await app.close();
  });

  it('Gate 7 external + adapter=claude-code：同事务创建 planned run 与 active binding', async () => {
    const app = await makeApp();
    const agent = await seedAgent();
    await seedProfile(agent.id);
    await seedExternalRuntime(agent.id, { model: 'sonnet', params: { adapter: 'claude-code', memory_recall: { mode: 'off' } } });
    const conv = await seedConversation(agent.id);
    await userMsg(conv.id, 'M1');

    const res = await postGeneration(app, conv.id);
    expect(res.statusCode).toBe(202);
    const generationId = (res.json() as GenerationCreated).generation.generation_id;
    expect(await new CcGenerationRunRepository(t.db).findByGeneration(generationId)).toMatchObject({
      conversationId: conv.id,
      sessionMode: 'new',
      status: 'planned',
    });
    expect(await new CcSessionBindingRepository(t.db).findByConversation(conv.id)).toMatchObject({
      status: 'new',
      activeGenerationId: generationId,
    });
    await app.close();
  });

  it('Gate 7 generic external without adapter：不错误创建 CC run/binding', async () => {
    const app = await makeApp();
    const agent = await seedAgent();
    await seedProfile(agent.id);
    await seedExternalRuntime(agent.id, { model: 'generic-model', params: { vendor_option: true } });
    const conv = await seedConversation(agent.id);
    await userMsg(conv.id, 'M1');

    const res = await postGeneration(app, conv.id);
    expect(res.statusCode).toBe(202);
    const generationId = (res.json() as GenerationCreated).generation.generation_id;
    expect(await new CcGenerationRunRepository(t.db).findByGeneration(generationId)).toBeUndefined();
    expect(await new CcSessionBindingRepository(t.db).findByConversation(conv.id)).toBeUndefined();
    await app.close();
  });

  it('Gate 7 CC binding 写入失败：Generation/run/binding 同事务原子回滚', async () => {
    const agent = await seedAgent();
    await seedProfile(agent.id);
    await seedExternalRuntime(agent.id, { model: 'sonnet', params: { adapter: 'claude-code' } });
    const conv = await seedConversation(agent.id);
    await userMsg(conv.id, 'M1');
    const assembler = new ContextAssembler({
      agentProfile: new AgentProfileRepository(t.db),
      triggerSelector: new TriggerSelector({ messages: new MessageRepository(t.db) }),
      historyBuilder: new HistoryBuilder({
        generations: new GenerationRepository(t.db),
        links: new GenerationMessageLinkRepository(t.db),
      }),
    });
    const service = new GenerationCreateService({
      tx: new TransactionManager(t.db),
      conversationRepo: new ConversationRepository(t.db),
      generationRepo: new GenerationRepository(t.db),
      runtimeConfigRepo: new RuntimeConfigRepository(t.db),
      providerConnectionRepo: new ProviderConnectionRepository(t.db),
      externalRuntimeConfigRepo: new ExternalRuntimeConfigRepository(t.db),
      messageRepo: new MessageRepository(t.db),
      assembler,
      ccSessionBindingRepo: new CcSessionBindingRepository(t.db),
      ccSessionBindingRepoFactory: () => ({
        upsert: async () => {
          throw new Error('binding write failed (test injection)');
        },
      }) as never,
    });

    await expect(service.create({ conversationId: conv.id })).rejects.toThrow('binding write failed');
    expect(await countRows(t.pool, 'generation')).toBe(0);
    expect(await countRows(t.pool, 'cc_generation_run')).toBe(0);
    expect(await countRows(t.pool, 'cc_session_binding')).toBe(0);
  });

  it('事务回滚：link 写入失败 → generation 不回写（无脏数据）', async () => {
    const agent = await seedAgent();
    await seedProfile(agent.id, '你是檐岚');
    await seedExternalRuntime(agent.id);
    const conv = await seedConversation(agent.id);
    await userMsg(conv.id, 'M1');

    const assembler = new ContextAssembler({
      agentProfile: new AgentProfileRepository(t.db),
      triggerSelector: new TriggerSelector({ messages: new MessageRepository(t.db) }),
      historyBuilder: new HistoryBuilder({
        generations: new GenerationRepository(t.db),
        links: new GenerationMessageLinkRepository(t.db),
      }),
    });
    const service = new GenerationCreateService({
      tx: new TransactionManager(t.db),
      conversationRepo: new ConversationRepository(t.db),
      generationRepo: new GenerationRepository(t.db),
      runtimeConfigRepo: new RuntimeConfigRepository(t.db),
      providerConnectionRepo: new ProviderConnectionRepository(t.db),
      externalRuntimeConfigRepo: new ExternalRuntimeConfigRepository(t.db),
      messageRepo: new MessageRepository(t.db),
      assembler,
      // 测试注入：link 写入必失败 → generation + link 必须整体回滚
      linkRepoFactory: () => ({
        create: async () => {
          throw new Error('link write failed (test injection)');
        },
      }),
    });

    await expect(service.create({ conversationId: conv.id })).rejects.toThrow('link write failed');
    expect(await countRows(t.pool, 'generation')).toBe(0);
    expect(await countRows(t.pool, 'generation_message_link')).toBe(0);
  });
});
