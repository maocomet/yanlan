import {mkdtemp, rm} from 'node:fs/promises';
import {afterAll, beforeAll, beforeEach, expect, it} from 'vitest';
import {DeviceSessionService} from '../src/auth/device-session.js';
import {loadConfig} from '../src/config/load.js';
import {ManagedMemoryService} from '../src/managed-memory/service.js';
import {MemoryCheckService} from '../src/memory-checkup/service.js';
import {sources} from '../src/memory-checkup/sources.js';
import {registerTodoTools} from '../src/memory-checkup/tools.js';
import {DEFAULTS, localDay, previousDay, ref, type CheckRun} from '../src/memory-checkup/types.js';
import {expireStaleTodos} from '../src/memory-checkup/worker.js';
import {ActorRepository, DeviceSessionRepository, UserAccountRepository} from '../src/repository/index.js';
import {buildApp} from '../src/server/app.js';
import {ToolRegistry} from '../src/tools/registry.js';
import {ulid} from '../src/types/ulid.js';
import {createTestDb, resolveTestDatabaseUrl, type TestDb} from './helpers/test-db.js';

let t: TestDb;
let agent: string;
let memory: ManagedMemoryService;

beforeAll(async () => {
  t = await createTestDb(resolveTestDatabaseUrl()!);
});

afterAll(async () => {
  await t.pool.end();
});

beforeEach(async () => {
  await t.truncateAll();
  agent = (await new ActorRepository(t.db).create({slug: 'fictional-day-sync', name: '虚构跨日同步伙伴'})).id;
  memory = new ManagedMemoryService(t.db);
  await memory.saveSettings(agent, {memory: 'managed', tools: {}});
});

async function seedMemory(title: string, content: string, targetAgent = agent): Promise<string> {
  const created = (await memory.mutate(targetAgent, 'create', {
    section: 'DAILY',
    title,
    content,
    read_policy: 'RECALL',
    keywords: ['虚构主题'],
  }, 'user:fixture')) as {id: string};
  return created.id;
}

async function seedTodo(params: {
  agentId: string;
  memoryId: string;
  day: string;
  status: 'pending' | 'deferred' | 'kept' | 'handled' | 'expired';
  evidence?: Record<string, unknown>;
  deferUntil?: Date | null;
}): Promise<string> {
  const runId = ulid();
  await t.pool.query(
    "INSERT INTO memory_check_run_v2(id,agent_id,target_day,timezone,config_version,status) VALUES($1,$2,$3::date,'Asia/Shanghai',0,'completed') ON CONFLICT(agent_id,target_day) DO NOTHING",
    [runId, params.agentId, params.day],
  );
  const actualRunId = (
    await t.pool.query<{id: string}>(
      'SELECT id FROM memory_check_run_v2 WHERE agent_id=$1 AND target_day=$2::date',
      [params.agentId, params.day],
    )
  ).rows[0]!.id;
  const src = (await sources(t.db, params.agentId, [params.memoryId]))[0]!;
  const todoId = ulid();
  await t.pool.query(
    `INSERT INTO memory_todo_v2(id,agent_id,run_id,issue_key,kinds,memory_refs,evidence,fingerprint,status,created_day,defer_until,resolved_at)
     VALUES($1,$2,$3,$4,'["stale_review"]'::jsonb,$5,$6,'fixture-fp',$7,$8::date,$9,$10)`,
    [
      todoId,
      params.agentId,
      actualRunId,
      params.memoryId,
      JSON.stringify([ref(src)]),
      JSON.stringify(params.evidence ?? {older_than_days: 14}),
      params.status,
      params.day,
      params.deferUntil ?? null,
      params.status === 'kept' || params.status === 'handled' || params.status === 'expired' ? new Date() : null,
    ],
  );
  return todoId;
}

it('keeps frontend HTTP routes and model tools synchronized across pre-today stale todos without breaking redaction', async () => {
  const service = new MemoryCheckService(t.db);
  const {next_due_at, ...defaults} = DEFAULTS;
  void next_due_at;
  await service.save(agent, {...defaults, enabled: true}, new Date());
  const todayDay = (
    await t.pool.query<{d: string}>("SELECT (statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date::text AS d")
  ).rows[0]!.d;
  const yesterdayDay = previousDay(todayDay, 1);
  const olderDay = previousDay(todayDay, 15);

  const withdrawnSecret = 'FICTIONAL_STALE_WITHDRAWN_BODY';
  const mStalePending = await seedMemory('昨日待办记忆', withdrawnSecret);
  const mStaleDeferred = await seedMemory('早日暂缓记忆', '虚构暂缓记忆正文');
  const mTodayKept = await seedMemory('今日已保留记忆', '虚构已保留记忆正文');
  const mTodayPending = await seedMemory('今日待处理记忆', '虚构今日待处理正文');

  const stalePendingId = await seedTodo({
    agentId: agent,
    memoryId: mStalePending,
    day: yesterdayDay,
    status: 'pending',
    evidence: {older_than_days: 14, basis: withdrawnSecret},
  });
  const staleDeferredId = await seedTodo({
    agentId: agent,
    memoryId: mStaleDeferred,
    day: olderDay,
    status: 'deferred',
    deferUntil: new Date(Date.now() + 86_400_000),
  });
  const todayKeptId = await seedTodo({
    agentId: agent,
    memoryId: mTodayKept,
    day: todayDay,
    status: 'kept',
  });

  const user = await new UserAccountRepository(t.db).create({
    username: 'fictional-day-sync-owner',
    passwordHash: 'unused',
  });
  const cookie =
    'yanlan_session=' +
    (await new DeviceSessionService(new DeviceSessionRepository(t.db)).issue(user.id, {})).token;
  const dir = await mkdtemp('/tmp/yanlan-todo-day-sync-');
  const app = buildApp({
    db: t.db,
    logger: false,
    config: loadConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      YANLAN_ATTACHMENT_DIR: dir,
      AVATAR_DATA_DIR: dir + '/avatars',
    }),
  });

  const registry = new ToolRegistry();
  registerTodoTools(registry, service);
  const invoke = async (name: string, args: unknown) =>
    (await registry.resolve(name)!.handler({toolName: name, arguments: args}, {agentId: agent, toolCallId: ulid()}))
      .result as Record<string, unknown>;

  try {
    const checksRes = await app.inject({method: 'GET', url: `/api/v1/agents/${agent}/memory-checks`, headers: {cookie}});
    expect(checksRes.statusCode, checksRes.body).toBe(200);
    const checksCounts = (checksRes.json() as {counts: Array<{status: string; count: number}>}).counts;
    const httpActive = checksCounts
      .filter((c) => c.status === 'pending' || c.status === 'deferred')
      .reduce((sum, c) => sum + c.count, 0);
    expect(httpActive).toBe(0);
    expect(checksCounts.find((c) => c.status === 'kept')?.count).toBe(1);
    expect(checksCounts.find((c) => c.status === 'expired')?.count).toBe(2);

    const toolAll = await invoke('list_memory_todos', {});
    const toolPending = await invoke('list_memory_todos', {status: 'pending'});
    expect((toolPending.items as unknown[]).length).toBe(0);
    expect((toolAll.items as Array<{id: string}>).map((x) => x.id)).toEqual([todayKeptId]);

    const httpPending = await app.inject({
      method: 'GET',
      url: `/api/v1/agents/${agent}/memory-todos?status=pending`,
      headers: {cookie},
    });
    const httpDeferred = await app.inject({
      method: 'GET',
      url: `/api/v1/agents/${agent}/memory-todos?status=deferred`,
      headers: {cookie},
    });
    const httpKept = await app.inject({
      method: 'GET',
      url: `/api/v1/agents/${agent}/memory-todos?status=kept`,
      headers: {cookie},
    });
    const httpExpired = await app.inject({
      method: 'GET',
      url: `/api/v1/agents/${agent}/memory-todos?status=expired`,
      headers: {cookie},
    });
    expect(httpPending.json().items).toEqual([]);
    expect(httpDeferred.statusCode).toBe(400);
    expect((httpKept.json().items as Array<{id: string}>).map((x) => x.id)).toEqual([todayKeptId]);
    const expiredItems = httpExpired.json().items as Array<{id: string; status: string}>;
    expect(expiredItems.map((x) => x.id).sort()).toEqual([stalePendingId, staleDeferredId].sort());
    expect(expiredItems.every((x) => x.status === 'expired')).toBe(true);

    // Detail on stale pending/deferred reports expired cleanly and stays strictly read-only.
    const staleDeferredDetail = await app.inject({
      method: 'GET',
      url: `/api/v1/agents/${agent}/memory-todos/${staleDeferredId}`,
      headers: {cookie},
    });
    expect(staleDeferredDetail.statusCode).toBe(200);
    expect(staleDeferredDetail.json().todo).toMatchObject({id: staleDeferredId, status: 'expired', defer_until: null});
    const rawDeferred = (
      await t.pool.query<{status: string}>('SELECT status FROM memory_todo_v2 WHERE id=$1', [staleDeferredId])
    ).rows[0]!;
    expect(rawDeferred.status).toBe('deferred');

    // Resolving a stale pre-today pending row via HTTP is rejected.
    const resolveStaleRes = await app.inject({
      method: 'POST',
      url: `/api/v1/agents/${agent}/memory-todos/${stalePendingId}/resolve`,
      headers: {cookie},
      payload: {
        expected_version: 1,
        outcome: 'kept',
        memory_versions: [{id: mStalePending, version: 1}],
        operation_key: ulid(),
        reason: '虚构尝试处理过期昨日待办',
      },
    });
    expect(resolveStaleRes.statusCode).toBe(400);

    // Deleting the underlying memory of the stale pending row keeps privacy redaction intact.
    await memory.mutate(agent, 'delete', {id: mStalePending, expected_version: 1}, 'user:fixture');
    const redactedDetail = await app.inject({
      method: 'GET',
      url: `/api/v1/agents/${agent}/memory-todos/${stalePendingId}`,
      headers: {cookie},
    });
    expect(redactedDetail.statusCode).toBe(200);
    expect(redactedDetail.json()).toMatchObject({
      needs_revalidation: true,
      evidence_withheld: true,
      todo: {status: 'expired', evidence: {}},
    });
    expect(redactedDetail.body).not.toContain(withdrawnSecret);

    // Both entry points present an existing same-day deferred row as pending.
    const todayPendingId = await seedTodo({
      agentId: agent,
      memoryId: mTodayPending,
      day: todayDay,
      status: 'deferred',
      deferUntil: new Date(Date.now() + 86_400_000),
    });
    const checksAfter = await app.inject({
      method: 'GET',
      url: `/api/v1/agents/${agent}/memory-checks`,
      headers: {cookie},
    });
    const httpPendingAfter = await app.inject({
      method: 'GET',
      url: `/api/v1/agents/${agent}/memory-todos?status=pending`,
      headers: {cookie},
    });
    const toolPendingAfter = await invoke('list_memory_todos', {status: 'pending'});
    const sky = await app.inject({method: 'GET', url: `/api/v1/agents/${agent}/memory-todos/today`, headers: {cookie}});
    expect(sky.statusCode).toBe(200);
    expect(sky.json().items.map((item: {id: string}) => item.id).sort()).toEqual([todayPendingId, todayKeptId].sort());
    expect(
      (checksAfter.json() as {counts: Array<{status: string; count: number}>}).counts.find((c) => c.status === 'pending')
        ?.count,
    ).toBe(1);
    expect((httpPendingAfter.json().items as Array<{id: string}>).map((x) => x.id)).toEqual([todayPendingId]);
    expect((toolPendingAfter.items as Array<{id: string}>).map((x) => x.id)).toEqual([todayPendingId]);
    const args = {id: todayPendingId, expected_version: 1, memory_versions: [{id: mTodayPending, version: 1}],
      operation_key: ulid(), reason: '虚构兼容测试'};
    await expect(invoke('resolve_memory_todo', {...args, outcome: 'deferred'})).rejects.toThrow();
    const detail = await invoke('get_memory_todo', {id: todayPendingId});
    expect(detail.todo).toMatchObject({status: 'pending', defer_until: null});
    expect(await invoke('resolve_memory_todo', {...args, outcome: 'kept'})).toMatchObject({status: 'kept'});
  } finally {
    await app.close();
    await rm(dir, {recursive: true, force: true});
  }
});

it('expireStaleTodos expires pre-today pending/deferred across enabled, disabled, and per-agent timezones', async () => {
  const service = new MemoryCheckService(t.db);
  const {next_due_at, ...defaults} = DEFAULTS;
  void next_due_at;
  const now = new Date('2026-11-23T02:00:00Z'); // Asia/Shanghai = 2026-11-23, America/New_York = 2026-11-22

  // Agent A: enabled Asia/Shanghai
  await service.save(agent, {...defaults, enabled: true, timezone: 'Asia/Shanghai'}, now);
  const aOldPending = await seedTodo({agentId: agent, memoryId: await seedMemory('A昨日', '虚构甲1'), day: '2026-11-22', status: 'pending'});
  const aOldDeferred = await seedTodo({
    agentId: agent,
    memoryId: await seedMemory('A旧暂缓', '虚构甲2'),
    day: '2026-11-08',
    status: 'deferred',
    deferUntil: new Date('2026-12-01T00:00:00Z'),
  });
  const aTodayPending = await seedTodo({agentId: agent, memoryId: await seedMemory('A今日', '虚构甲3'), day: '2026-11-23', status: 'pending'});
  const aOldKept = await seedTodo({agentId: agent, memoryId: await seedMemory('A已保留', '虚构甲4'), day: '2026-11-22', status: 'kept'});

  // Agent B: disabled Asia/Shanghai (next_due_at = NULL)
  const agentDisabled = (await new ActorRepository(t.db).create({slug: 'fictional-disabled-agent', name: '虚构停用伙伴'})).id;
  await memory.saveSettings(agentDisabled, {memory: 'managed', tools: {}});
  await new MemoryCheckService(t.db).save(agentDisabled, {...defaults, enabled: false, timezone: 'Asia/Shanghai'}, now);
  const mDisabled = await seedMemory('B昨日', '虚构乙', agentDisabled);
  const bOldPending = await seedTodo({agentId: agentDisabled, memoryId: mDisabled, day: '2026-11-22', status: 'pending'});

  // Agent C: enabled America/New_York (still 2026-11-22 locally)
  const agentNy = (await new ActorRepository(t.db).create({slug: 'fictional-ny-agent', name: '虚构纽约伙伴'})).id;
  await memory.saveSettings(agentNy, {memory: 'managed', tools: {}});
  await new MemoryCheckService(t.db).save(agentNy, {...defaults, enabled: true, timezone: 'America/New_York'}, now);
  const mNy = await seedMemory('C当地当日', '虚构丙', agentNy);
  const cSameLocalDay = await seedTodo({agentId: agentNy, memoryId: mNy, day: '2026-11-22', status: 'pending'});

  await expireStaleTodos(t.db, now);
  await expireStaleTodos(t.db, now); // second pass must be a no-op

  const rows = (
    await t.pool.query<{id: string; status: string; version: number; defer_until: Date | null; resolved_at: Date | null}>(
      'SELECT id,status,version,defer_until,resolved_at FROM memory_todo_v2',
    )
  ).rows;
  const byId = new Map(rows.map((r) => [r.id, r]));

  expect(byId.get(aOldPending)).toMatchObject({status: 'expired', version: 2, defer_until: null, resolved_at: now});
  expect(byId.get(aOldDeferred)).toMatchObject({status: 'expired', version: 2, defer_until: null, resolved_at: now});
  expect(byId.get(aTodayPending)).toMatchObject({status: 'pending', version: 1});
  expect(byId.get(aOldKept)).toMatchObject({status: 'kept', version: 1});
  expect(byId.get(bOldPending)).toMatchObject({status: 'expired', version: 2, defer_until: null, resolved_at: now});
  expect(byId.get(cSameLocalDay)).toMatchObject({status: 'pending', version: 1});
});

it('publish expires a stale same-issue todo from yesterday and counts active_cap per target_day', async () => {
  const now = new Date('2026-11-23T02:00:00Z');
  const today = localDay(now, 'Asia/Shanghai');
  const yesterday = previousDay(today, 1);
  const service = new MemoryCheckService(t.db, t.db, false, undefined, () => now);
  const {next_due_at, ...defaults} = DEFAULTS;
  void next_due_at;
  await service.save(agent, {...defaults, enabled: true, active_cap: 1, daily_cap: 10}, now);

  const m1 = await seedMemory('跨日复用记忆', '虚构长内容'.repeat(200));
  const m2 = await seedMemory('昨日另一占用名额待办', '虚构另一正文');
  const staleSameIssueId = await seedTodo({agentId: agent, memoryId: m1, day: yesterday, status: 'pending'});
  await seedTodo({agentId: agent, memoryId: m2, day: yesterday, status: 'pending'});

  const todayRunId = ulid();
  await t.pool.query(
    "INSERT INTO memory_check_run_v2(id,agent_id,target_day,timezone,config_version,status) VALUES($1,$2,$3::date,'Asia/Shanghai',1,'running')",
    [todayRunId, agent, today],
  );
  const run = (await t.pool.query('SELECT *,target_day::text AS target_day FROM memory_check_run_v2 WHERE id=$1', [todayRunId]))
    .rows[0] as CheckRun;
  const src = (await sources(t.db, agent, [m1]))[0]!;

  const outcome = await t.db.transaction((db) =>
    service.publish(db, run, {refs: [ref(src)], kinds: ['stale_review'], check_kind: 'stale_review', evidence: {older_than_days: 14}}, now),
  );
  expect(outcome).toBe('saved');

  expect((await service.todo(agent, staleSameIssueId)).status).toBe('expired');
  const toolVisible = await service.list(agent, {status: 'pending'}, true);
  const uiVisible = await service.list(agent, {status: 'pending'}, 'active_today');
  expect(toolVisible.items).toHaveLength(1);
  expect(uiVisible.items.map((i) => i.id)).toEqual(toolVisible.items.map((i) => i.id));
  expect(uiVisible.items[0]!.id).not.toBe(staleSameIssueId);
});
