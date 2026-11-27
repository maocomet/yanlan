import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { DeviceSessionService } from '../src/auth/device-session.js';
import { loadConfig } from '../src/config/load.js';
import { AppError } from '../src/errors/AppError.js';
import {
  ActorRepository,
  AgentProfileRepository,
  ConversationRepository,
  DeviceSessionRepository,
  GenerationMessageLinkRepository,
  GenerationRepository,
  MessageRepository,
  ProviderConnectionRepository,
  RuntimeConfigRepository,
  ToolCallRepository,
  UserAccountRepository,
} from '../src/repository/index.js';
import { OpenRouterRuntime } from '../src/runtime/openrouter/runtime.js';
import { RuntimeRegistry } from '../src/runtime/registry.js';
import { InMemorySecretStore } from '../src/secret/SecretStore.js';
import { buildApp } from '../src/server/app.js';
import { ulid } from '../src/types/ulid.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

let t: TestDb;
let dir: string;
let app: ReturnType<typeof buildApp>;
let cookie: string;
let agentId: string;
let normalCid: string;
let normalMsgId: string;
let normalGenId: string;
let normalToolId: string;
let internalCid: string;
let internalMsgId: string;
let internalGenId: string;
let internalToolId: string;
let sharedGenId: string;
let sharedToolId: string;
let sharedInputMsgId: string;
let sharedOutputMsgId: string;

interface ExplainPlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  Plans?: ExplainPlanNode[];
}

function collectScans(node: ExplainPlanNode, out: Array<{ type: string; relation?: string }> = []) {
  out.push({ type: node['Node Type'], relation: node['Relation Name'] });
  for (const child of node.Plans ?? []) {
    collectScans(child, out);
  }
  return out;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

beforeAll(async () => {
  t = await createTestDb(resolveTestDatabaseUrl()!);
  dir = await mkdtemp('/tmp/yanlan-rotation-guard-');
});

afterAll(async () => {
  await app?.close();
  await t.pool.end();
  await rm(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  await app?.close();
  await t.truncateAll();

  const user = await new UserAccountRepository(t.db).create({
    username: 'fictional-guard-owner',
    passwordHash: 'unused-fictional',
  });
  cookie =
    'yanlan_session=' +
    (await new DeviceSessionService(new DeviceSessionRepository(t.db)).issue(user.id, {})).token;

  const secret = new InMemorySecretStore(randomBytes(32).toString('base64'));
  const registry = new RuntimeRegistry().register(
    'openai-compatible',
    () =>
      new OpenRouterRuntime({
        apiKey: 'fictional',
        runtimeIdentity: 'openai-compatible',
        baseUrl: 'https://fixture.example/v1',
        fetchImpl: async () =>
          new Response(
            'data: ' +
              JSON.stringify({ choices: [{ delta: { content: '虚构回复' }, finish_reason: 'stop' }] }) +
              '\n\ndata: [DONE]\n\n',
            { headers: { 'content-type': 'text/event-stream' } },
          ),
      }),
  );

  app = buildApp({
    config: loadConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      AUTH_TOKEN: 'fictional-bootstrap',
      YANLAN_ATTACHMENT_DIR: dir,
      AVATAR_DATA_DIR: dir + '/avatars',
    }),
    db: t.db,
    logger: false,
    secretStore: secret,
    runtimeRegistry: registry,
  });

  const actor = await new ActorRepository(t.db).create({
    name: '虚构隔离测试伙伴',
    slug: 'fictional-guard-partner',
  });
  agentId = actor.id;
  await new AgentProfileRepository(t.db).upsert({
    agentId,
    systemPrompt: '虚构提示词',
    userManaged: { configuration_state: 'ready' },
  });
  const provider = await new ProviderConnectionRepository(t.db).create({
    provider: 'openai-compatible',
    name: '虚构连接',
    baseUrl: 'https://fixture.example/v1',
    apiKeyCiphertext: Buffer.from(await secret.encrypt('fictional-key')),
    keyRef: 'fictional',
  });
  await new RuntimeConfigRepository(t.db).create({
    agentId,
    runtimeType: 'openai-compatible',
    providerConnectionId: provider.id,
    model: 'fictional-model',
    params: { context_window_mode: 'manual', context_window_tokens: 65536 },
    capabilities: { tools: true },
  });

  const convRepo = new ConversationRepository(t.db);
  const msgRepo = new MessageRepository(t.db);
  const genRepo = new GenerationRepository(t.db);
  const linkRepo = new GenerationMessageLinkRepository(t.db);
  const toolRepo = new ToolCallRepository(t.db);

  const normalConv = await convRepo.create({ agentId, title: '虚构普通聊天' });
  normalCid = normalConv.id;
  const normalUserMsg = await msgRepo.create({
    id: ulid(),
    conversationId: normalCid,
    conversationSeq: 1,
    authorKind: 'user',
    agentId,
    role: 'user',
    content: '虚构普通用户消息',
    status: 'complete',
  });
  normalMsgId = normalUserMsg.id;
  const normalGen = await genRepo.create({
    conversationId: normalCid,
    agentId,
    status: 'completed',
    runtimeSnapshot: { runtime_type: 'openai-compatible', model: 'fictional-model' },
    systemPromptSnapshot: '虚构',
  });
  normalGenId = normalGen.id;
  const normalAssistantMsg = await msgRepo.create({
    id: ulid(),
    conversationId: normalCid,
    conversationSeq: 2,
    authorKind: 'ai',
    agentId,
    role: 'assistant',
    content: '虚构普通助手消息',
    status: 'complete',
  });
  for (const link of [
    {
      generationId: normalGenId,
      messageId: normalMsgId,
      direction: 'input' as const,
      seqInGeneration: 1,
      isTrigger: true,
      roleSnapshot: 'user',
      contentSnapshot: normalUserMsg.content,
    },
    {
      generationId: normalGenId,
      messageId: normalAssistantMsg.id,
      direction: 'output' as const,
      seqInGeneration: 1,
      isTrigger: false,
      roleSnapshot: 'assistant',
      contentSnapshot: normalAssistantMsg.content,
    },
  ]) {
    await linkRepo.create(link);
  }
  const normalTool = await toolRepo.create({
    generationId: normalGenId,
    callSeq: 1,
    toolName: 'memory_search',
    toolKind: 'builtin',
    status: 'completed',
  });
  normalToolId = normalTool.id;

  // Shared-reading generation inside the normal conversation:
  // parent conversation + input user message stay public; shared generation, its tool call, and its output message must be 404.
  const sharedInput = await msgRepo.create({
    id: ulid(),
    conversationId: normalCid,
    conversationSeq: 3,
    authorKind: 'user',
    agentId,
    role: 'user',
    content: '虚构共读触发消息',
    status: 'complete',
  });
  sharedInputMsgId = sharedInput.id;
  const sharedOutput = await msgRepo.create({
    id: ulid(),
    conversationId: normalCid,
    conversationSeq: 4,
    authorKind: 'ai',
    agentId,
    role: 'assistant',
    content: '虚构共读私有输出',
    hidden: true,
    status: 'complete',
  });
  sharedOutputMsgId = sharedOutput.id;
  const sharedGen = await genRepo.create({
    conversationId: normalCid,
    agentId,
    status: 'completed',
    runtimeSnapshot: {
      runtime_type: 'openai-compatible',
      model: 'fictional-model',
      reading: { sharedConversation: true, taskId: ulid() },
    },
    systemPromptSnapshot: '虚构共读',
  });
  sharedGenId = sharedGen.id;
  for (const link of [
    {
      generationId: sharedGenId,
      messageId: sharedInputMsgId,
      direction: 'input' as const,
      seqInGeneration: 1,
      isTrigger: true,
      roleSnapshot: 'user',
      contentSnapshot: sharedInput.content,
    },
    {
      generationId: sharedGenId,
      messageId: sharedOutputMsgId,
      direction: 'output' as const,
      seqInGeneration: 1,
      isTrigger: false,
      roleSnapshot: 'assistant',
      contentSnapshot: sharedOutput.content,
    },
  ]) {
    await linkRepo.create(link);
  }
  const sharedTool = await toolRepo.create({
    generationId: sharedGenId,
    callSeq: 1,
    toolName: 'reading_search',
    toolKind: 'builtin',
    status: 'completed',
  });
  sharedToolId = sharedTool.id;

  // Internal maintenance conversation + message + generation + tool_call: all must return 404.
  internalCid = ulid();
  const internalTaskId = ulid();
  await t.pool.query(
    `INSERT INTO conversation(id, agent_id, title, internal_task_id, created_at, updated_at)
     VALUES ($1, $2, '虚构内部维护', $3, now(), now())`,
    [internalCid, agentId, internalTaskId],
  );
  const internalMsg = await msgRepo.create({
    id: ulid(),
    conversationId: internalCid,
    conversationSeq: 1,
    authorKind: 'user',
    agentId,
    role: 'user',
    content: '虚构内部维护消息',
    status: 'complete',
  });
  internalMsgId = internalMsg.id;
  const internalGen = await genRepo.create({
    conversationId: internalCid,
    agentId,
    status: 'completed',
    runtimeSnapshot: { runtime_type: 'openai-compatible', maintenance_task_id: internalTaskId },
    systemPromptSnapshot: '内部维护',
  });
  internalGenId = internalGen.id;
  const internalTool = await toolRepo.create({
    generationId: internalGenId,
    callSeq: 1,
    toolName: 'skill_read',
    toolKind: 'builtin',
    status: 'completed',
  });
  internalToolId = internalTool.id;
});

it('preserves auth and exact allow/deny/mixed-ID isolation semantics across path, body, and query', async () => {
  // Auth guard remains intact
  expect((await app.inject({ url: `/api/v1/conversations/${normalCid}/messages` })).statusCode).toBe(401);

  // Allowed public resources
  expect(
    (await app.inject({ url: `/api/v1/conversations/${normalCid}`, headers: { cookie } })).statusCode,
  ).toBe(200);
  expect(
    (await app.inject({ url: `/api/v1/conversations/${normalCid}/messages`, headers: { cookie } })).statusCode,
  ).toBe(200);
  expect(
    (await app.inject({ url: `/api/v1/generations/${normalGenId}`, headers: { cookie } })).statusCode,
  ).toBe(200);
  expect(
    (await app.inject({ url: `/api/v1/tool-calls/${normalToolId}`, headers: { cookie } })).statusCode,
  ).toBe(200);
  // Shared reading input message is normal user input and remains allowed; parent conversation remains allowed
  expect(
    (
      await app.inject({
        url: `/api/v1/conversations/${normalCid}/messages?anchor=${sharedInputMsgId}`,
        headers: { cookie },
      })
    ).statusCode,
  ).toBe(200);

  // Forbidden internal conversation / message / generation / tool_call via path
  for (const url of [
    `/api/v1/conversations/${internalCid}`,
    `/api/v1/conversations/${internalCid}/messages`,
    `/api/v1/messages/${internalMsgId}/revisions`,
    `/api/v1/generations/${internalGenId}`,
    `/api/v1/tool-calls/${internalToolId}`,
    `/api/v1/generations/${sharedGenId}`,
    `/api/v1/tool-calls/${sharedToolId}`,
  ]) {
    const res = await app.inject({ url, headers: { cookie } });
    expect(res.statusCode, url).toBe(404);
    expect(res.json().error.message).toBe('资源不存在');
  }

  // Forbidden IDs in JSON body fields (single + mixed arrays) and query params
  const bodyRejections: Array<{ method: 'POST'; url: string; payload: Record<string, unknown> }> = [
    {
      method: 'POST',
      url: '/api/v1/conversations',
      payload: { agent_id: agentId, forked_from_conversation_id: internalCid },
    },
    {
      method: 'POST',
      url: `/api/v1/conversations/${normalCid}/generations`,
      payload: { message_ids: [normalMsgId, internalMsgId] },
    },
    {
      method: 'POST',
      url: `/api/v1/conversations/${normalCid}/generations`,
      payload: { message_ids: [normalMsgId, sharedOutputMsgId] },
    },
    {
      method: 'POST',
      url: `/api/v1/conversations/${normalCid}/last-turn/select`,
      payload: { message_id: normalMsgId, generation_id: sharedGenId, expected_version: 1 },
    },
    {
      method: 'POST',
      url: `/api/v1/conversations/${normalCid}/last-turn/select`,
      payload: { message_id: sharedOutputMsgId, generation_id: normalGenId, expected_version: 1 },
    },
    {
      method: 'POST',
      url: `/api/v1/conversations/${normalCid}/messages?ref=${internalToolId}`,
      payload: { content: '虚构混合查询' },
    },
    {
      method: 'POST',
      url: `/api/v1/conversations/${normalCid}/messages?ref=${sharedToolId}`,
      payload: { content: '虚构混合共读查询' },
    },
  ];
  for (const req of bodyRejections) {
    const res = await app.inject({ ...req, headers: { cookie } });
    expect(res.statusCode, `${req.url} ${JSON.stringify(req.payload)} => ${res.body}`).toBe(404);
    expect(res.json().error.message).toBe('资源不存在');
  }

  // Allowed POST /messages and POST /generations two-phase flow still succeeds
  const posted = await app.inject({
    method: 'POST',
    url: `/api/v1/conversations/${normalCid}/messages`,
    headers: { cookie },
    payload: { content: '虚构允许发送测试' },
  });
  expect(posted.statusCode).toBe(201);
  const postedMsgId = posted.json().message.id as string;

  const genRes = await app.inject({
    method: 'POST',
    url: `/api/v1/conversations/${normalCid}/generations`,
    headers: { cookie },
    payload: { message_ids: [postedMsgId] },
  });
  expect(genRes.statusCode).toBe(202);
  const genId = genRes.json().generation.generation_id as string;
  await expect.poll(async () => (await new GenerationRepository(t.db).findById(genId))?.status).toBe('completed');
});

it('uses index-only candidate lookups without table scans and improves guard query + two-phase send timings on synthetic bulk JSONB data', async () => {
  // Seed 2,500 conversations + 2,500 site-wide synthetic generations with ~25KB JSONB runtime_snapshot payloads + messages/links/tool_calls
  const padding = '虚'.repeat(24000);
  await t.pool.query(
    `
    WITH conv_nums AS (SELECT generate_series(1, 2500) AS n),
    ins_conv AS (
      INSERT INTO conversation(id, agent_id, title, internal_task_id, created_at, updated_at)
      SELECT '01TESTCNV' || lpad(n::text, 17, '0'), $1, '虚构压测会话 ' || n,
        CASE WHEN n <= 500 THEN '01INTTASK' || lpad(n::text, 17, '0') ELSE NULL END,
        now(), now()
      FROM conv_nums
    ),
    nums AS (SELECT generate_series(1, 2500) AS n),
    ins_msg AS (
      INSERT INTO message(id, conversation_id, conversation_seq, author_kind, agent_id, role, content, status, created_at)
      SELECT '01TESTMSG' || lpad(n::text, 17, '0'),
        '01TESTCNV' || lpad(n::text, 17, '0'),
        100 + n, 'user', $1, 'user', '虚构压测消息 ' || n, 'complete', now()
      FROM nums
      RETURNING id
    ),
    ins_gen AS (
      INSERT INTO generation(id, conversation_id, agent_id, runtime_snapshot, system_prompt_snapshot, status, created_at)
      SELECT '01TESTGEN' || lpad(n::text, 17, '0'),
        '01TESTCNV' || lpad(n::text, 17, '0'),
        $1,
        jsonb_build_object('runtime_type', 'openai-compatible', 'padding', $2::text),
        '虚构压测提示词', 'completed', now()
      FROM nums
      RETURNING id
    ),
    ins_tool AS (
      INSERT INTO tool_call(id, generation_id, call_seq, tool_name, tool_kind, status)
      SELECT '01TESTTOOL' || lpad(n::text, 16, '0'), '01TESTGEN' || lpad(n::text, 17, '0'), 1, 'memory_search', 'builtin', 'completed'
      FROM nums
    )
    INSERT INTO generation_message_link(id, generation_id, message_id, direction, seq_in_generation, is_trigger, role_snapshot, content_snapshot)
    SELECT '01TESTLNK' || lpad(n::text, 17, '0'),
      '01TESTGEN' || lpad(n::text, 17, '0'),
      '01TESTMSG' || lpad(n::text, 17, '0'),
      'output', 1, false, 'assistant', '虚构链接'
    FROM nums
    `,
    [agentId, padding],
  );
  await t.pool.query('ANALYZE conversation, message, generation, tool_call, generation_message_link');

  const testIds = [normalCid, normalMsgId];
  const values = sql.join(testIds.map((id) => sql`${id}`), sql`,`);

  const newHiddenExplain = await t.db.execute(sql`
    EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
    SELECT id FROM (
      SELECT c.id FROM conversation c WHERE c.id IN (${values}) AND c.internal_task_id IS NOT NULL
      UNION ALL
      SELECT c.id FROM message m JOIN conversation c ON c.id=m.conversation_id WHERE m.id IN (${values}) AND c.internal_task_id IS NOT NULL
      UNION ALL
      SELECT c.id FROM generation g JOIN conversation c ON c.id=g.conversation_id WHERE g.id IN (${values}) AND c.internal_task_id IS NOT NULL
      UNION ALL
      SELECT c.id FROM tool_call t JOIN generation g ON g.id=t.generation_id JOIN conversation c ON c.id=g.conversation_id WHERE t.id IN (${values}) AND c.internal_task_id IS NOT NULL
    ) h LIMIT 1
  `);
  const newSharedExplain = await t.db.execute(sql`
    EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
    SELECT id FROM (
      SELECT g.id FROM generation g WHERE g.id IN (${values}) AND g.runtime_snapshot#>>'{reading,sharedConversation}'='true'
      UNION ALL
      SELECT g.id FROM tool_call t JOIN generation g ON g.id=t.generation_id WHERE t.id IN (${values}) AND g.runtime_snapshot#>>'{reading,sharedConversation}'='true'
      UNION ALL
      SELECT g.id FROM generation_message_link l JOIN generation g ON g.id=l.generation_id WHERE l.message_id IN (${values}) AND l.direction='output' AND g.runtime_snapshot#>>'{reading,sharedConversation}'='true'
    ) s LIMIT 1
  `);

  const oldHiddenExplain = await t.db.execute(sql`
    EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
    SELECT c.id FROM conversation c WHERE c.internal_task_id IS NOT NULL AND (
      c.id IN (${values})
      OR EXISTS(SELECT 1 FROM generation g WHERE g.conversation_id=c.id AND (g.id IN (${values}) OR EXISTS(SELECT 1 FROM tool_call t WHERE t.generation_id=g.id AND t.id IN (${values}))))
      OR EXISTS(SELECT 1 FROM message m WHERE m.conversation_id=c.id AND m.id IN (${values}))
    ) LIMIT 1
  `);
  const oldSharedExplain = await t.db.execute(sql`
    EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
    SELECT g.id FROM generation g WHERE g.runtime_snapshot#>>'{reading,sharedConversation}'='true' AND (
      g.id IN (${values})
      OR EXISTS(SELECT 1 FROM tool_call t WHERE t.generation_id=g.id AND t.id IN (${values}))
      OR EXISTS(SELECT 1 FROM generation_message_link l WHERE l.generation_id=g.id AND l.direction='output' AND l.message_id IN (${values}))
    ) LIMIT 1
  `);

  type ExplainRow = { 'QUERY PLAN': Array<{ Plan: ExplainPlanNode; 'Execution Time': number }> };
  const newHiddenPlan = (newHiddenExplain.rows[0] as ExplainRow)['QUERY PLAN'][0]!;
  const newSharedPlan = (newSharedExplain.rows[0] as ExplainRow)['QUERY PLAN'][0]!;
  const oldHiddenPlan = (oldHiddenExplain.rows[0] as ExplainRow)['QUERY PLAN'][0]!;
  const oldSharedPlan = (oldSharedExplain.rows[0] as ExplainRow)['QUERY PLAN'][0]!;

  for (const plan of [newHiddenPlan.Plan, newSharedPlan.Plan]) {
    const scans = collectScans(plan);
    const seqScans = scans.filter((s) => s.type === 'Seq Scan');
    expect(seqScans, JSON.stringify(scans)).toEqual([]);
  }

  // Benchmark two-phase send separately: POST /messages and POST /generations
  // First with the new guard active (5 iterations)
  const newMsgMs: number[] = [];
  const newGenMs: number[] = [];
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    const mRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${normalCid}/messages`,
      headers: { cookie },
      payload: { content: `虚构基准新路由-${i}` },
    });
    const t1 = performance.now();
    expect(mRes.statusCode).toBe(201);
    const mid = mRes.json().message.id as string;
    newMsgMs.push(t1 - t0);

    const g0 = performance.now();
    const gRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${normalCid}/generations`,
      headers: { cookie },
      payload: { message_ids: [mid] },
    });
    const g1 = performance.now();
    expect(gRes.statusCode).toBe(202);
    newGenMs.push(g1 - g0);
    const gid = gRes.json().generation.generation_id as string;
    await expect.poll(async () => (await new GenerationRepository(t.db).findById(gid))?.status).toBe('completed');
  }

  // Baseline comparison: attach an isolated hook simulating only the old SQL guard on a cloned route harness
  // Wait: let's measure the old guard on a separate Fastify instance with the same buildApp, or compare guard preHandler overhead + total two-phase timings directly:
  await app.close();
  const oldApp = buildApp({
    config: loadConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      AUTH_TOKEN: 'fictional-bootstrap',
      YANLAN_ATTACHMENT_DIR: dir,
      AVATAR_DATA_DIR: dir + '/avatars',
    }),
    db: t.db,
    logger: false,
    secretStore: new InMemorySecretStore(randomBytes(32).toString('base64')),
    runtimeRegistry: new RuntimeRegistry().register(
      'openai-compatible',
      () =>
        new OpenRouterRuntime({
          apiKey: 'fictional',
          runtimeIdentity: 'openai-compatible',
          baseUrl: 'https://fixture.example/v1',
          fetchImpl: async () =>
            new Response(
              'data: ' +
                JSON.stringify({ choices: [{ delta: { content: '虚构回复' }, finish_reason: 'stop' }] }) +
                '\n\ndata: [DONE]\n\n',
              { headers: { 'content-type': 'text/event-stream' } },
            ),
        }),
    ),
  });
  // Add an extra preHandler running the legacy full-scan guard on oldApp to measure end-to-end impact on identical DB
  oldApp.addHook('preHandler', async (req) => {
    const url = new URL(req.url, 'http://localhost');
    const segments = url.pathname.split('/').filter(Boolean);
    if (!url.pathname.startsWith('/api/v1/')) return;
    if (['conversations', 'generations', 'messages', 'tool-calls'].some((s) => segments.includes(s))) {
      const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
      const ids = [
        ...segments,
        ...['forked_from_conversation_id', 'generation_id', 'message_id'].map((k) => body[k]),
        ...(Array.isArray(body.message_ids) ? body.message_ids : []),
        ...url.searchParams.values(),
      ].filter((v): v is string => typeof v === 'string' && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(v));
      if (ids.length) {
        const vals = sql.join(ids.map((id) => sql`${id}`), sql`,`);
        const hidden = await t.db.execute(
          sql`SELECT c.id FROM conversation c WHERE c.internal_task_id IS NOT NULL AND (c.id IN (${vals}) OR EXISTS(SELECT 1 FROM generation g WHERE g.conversation_id=c.id AND (g.id IN (${vals}) OR EXISTS(SELECT 1 FROM tool_call t WHERE t.generation_id=g.id AND t.id IN (${vals})))) OR EXISTS(SELECT 1 FROM message m WHERE m.conversation_id=c.id AND m.id IN (${vals}))) LIMIT 1`,
        );
        const shared = await t.db.execute(
          sql`SELECT g.id FROM generation g WHERE g.runtime_snapshot#>>'{reading,sharedConversation}'='true' AND (g.id IN (${vals}) OR EXISTS(SELECT 1 FROM tool_call t WHERE t.generation_id=g.id AND t.id IN (${vals})) OR EXISTS(SELECT 1 FROM generation_message_link l WHERE l.generation_id=g.id AND l.direction='output' AND l.message_id IN (${vals}))) LIMIT 1`,
        );
        if (hidden.rows.length || shared.rows.length) throw new AppError('not_found', { message: '资源不存在' });
      }
    }
  });

  const oldMsgMs: number[] = [];
  const oldGenMs: number[] = [];
  try {
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      const mRes = await oldApp.inject({
        method: 'POST',
        url: `/api/v1/conversations/${normalCid}/messages`,
        headers: { cookie },
        payload: { content: `虚构基准旧对比-${i}` },
      });
      const t1 = performance.now();
      expect(mRes.statusCode).toBe(201);
      const mid = mRes.json().message.id as string;
      oldMsgMs.push(t1 - t0);

      const g0 = performance.now();
      const gRes = await oldApp.inject({
        method: 'POST',
        url: `/api/v1/conversations/${normalCid}/generations`,
        headers: { cookie },
        payload: { message_ids: [mid] },
      });
      const g1 = performance.now();
      expect(gRes.statusCode).toBe(202);
      oldGenMs.push(g1 - g0);
      const gid = gRes.json().generation.generation_id as string;
      await expect.poll(async () => (await new GenerationRepository(t.db).findById(gid))?.status).toBe('completed');
    }
  } finally {
    await oldApp.close();
  }

  console.log(
    'ROTATION_GUARD_BENCHMARK',
    JSON.stringify({
      bulk_rows: { generations: 2502, messages: 2505, tool_calls: 2502, links: 2504 },
      explain_execution_ms: {
        old_hidden_ms: oldHiddenPlan['Execution Time'],
        old_shared_ms: oldSharedPlan['Execution Time'],
        new_hidden_ms: newHiddenPlan['Execution Time'],
        new_shared_ms: newSharedPlan['Execution Time'],
      },
      explain_scans: {
        old_hidden: collectScans(oldHiddenPlan.Plan),
        old_shared: collectScans(oldSharedPlan.Plan),
        new_hidden: collectScans(newHiddenPlan.Plan),
        new_shared: collectScans(newSharedPlan.Plan),
      },
      post_messages_ms: {
        new_median: Number(median(newMsgMs).toFixed(2)),
        new_samples: newMsgMs.map((n) => Number(n.toFixed(2))),
        old_plus_legacy_guard_median: Number(median(oldMsgMs).toFixed(2)),
        old_samples: oldMsgMs.map((n) => Number(n.toFixed(2))),
      },
      post_generations_ms: {
        new_median: Number(median(newGenMs).toFixed(2)),
        new_samples: newGenMs.map((n) => Number(n.toFixed(2))),
        old_plus_legacy_guard_median: Number(median(oldGenMs).toFixed(2)),
        old_samples: oldGenMs.map((n) => Number(n.toFixed(2))),
      },
    }),
  );
}, 120_000);
