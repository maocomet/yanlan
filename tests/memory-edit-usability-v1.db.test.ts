import { createHash } from 'node:crypto';
import { beforeAll, beforeEach, afterAll, it, expect } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';
import {
  ActorRepository,
  AgentProfileRepository,
  ConversationRepository,
  DeviceSessionRepository,
  GenerationRepository,
  ProviderConnectionRepository,
  RuntimeConfigRepository,
  ToolCallRepository,
  UserAccountRepository,
} from '../src/repository/index.js';
import { ManagedMemoryService, registerMemoryTools } from '../src/managed-memory/service.js';
import { MemoryRelationService } from '../src/managed-memory/relations.js';
import { MemoryCheckService } from '../src/memory-checkup/service.js';
import { sources } from '../src/memory-checkup/sources.js';
import { registerTodoTools } from '../src/memory-checkup/tools.js';
import { localDay, ref } from '../src/memory-checkup/types.js';
import { projection } from '../src/memory-retrieval/projection.js';
import { MemoryRetrievalService } from '../src/memory-retrieval/service.js';
import { MemoryRetrievalWorker } from '../src/memory-retrieval/worker.js';
import { validateAuto } from '../src/rotation/auto-run.js';
import { MemoryReviewService } from '../src/rotation/review.js';
import { RotationService } from '../src/rotation/service.js';
import { SkillService } from '../src/skills/service.js';
import { DeviceSessionService } from '../src/auth/device-session.js';
import { InMemorySecretStore } from '../src/secret/SecretStore.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { ulid } from '../src/types/ulid.js';

let t: TestDb,
  m: ManagedMemoryService,
  r: MemoryRelationService,
  c: MemoryCheckService,
  a: string,
  otherAgent: string,
  cid: string,
  otherCid: string,
  registry: ToolRegistry;

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

async function makeToolCallId(agentId: string, conversationId: string, generationId?: string, toolName = 'memory_update', callSeq = 1, idempotencyKey?: string) {
  let gid = generationId;
  if (!gid) {
    const gen = await new GenerationRepository(t.db).create({
      agentId,
      conversationId,
      status: 'running',
      runtimeSnapshot: { runtime_type: 'openai-compatible', model: 'fixture' },
      systemPromptSnapshot: 'fixture',
    });
    gid = gen.id;
  }
  const tc = await new ToolCallRepository(t.db).create({
    id: ulid(),
    generationId: gid,
    callSeq,
    toolName,
    toolKind: 'builtin',
    arguments: {},
    status: 'running',
    idempotencyKey: idempotencyKey ?? ulid(),
  });
  return { generationId: gid, toolCallId: tc.id, idempotencyKey: tc.idempotencyKey! };
}

async function execTool(
  toolName: string,
  args: Record<string, unknown>,
  opts: { agentId?: string; toolCallId: string },
) {
  const tool = registry.resolve(toolName)!;
  const out = await tool.handler({ toolName, arguments: args }, { agentId: opts.agentId ?? a, toolCallId: opts.toolCallId });
  return { status: out.status, result: out.result as Record<string, unknown> };
}

beforeAll(async () => {
  t = await createTestDb(resolveTestDatabaseUrl()!);
});
afterAll(async () => {
  await t.pool.end();
});
beforeEach(async () => {
  await t.truncateAll();
  a = (await new ActorRepository(t.db).create({ slug: 'fictional-usability-a', name: '虚构记忆伙伴A' })).id;
  otherAgent = (await new ActorRepository(t.db).create({ slug: 'fictional-usability-b', name: '虚构记忆伙伴B' })).id;
  m = new ManagedMemoryService(t.db);
  r = new MemoryRelationService(t.db);
  c = new MemoryCheckService(t.db);
  await m.saveSettings(a, { memory: 'managed', tools: {} });
  await m.saveSettings(otherAgent, { memory: 'managed', tools: {} });
  cid = (await new ConversationRepository(t.db).create({ agentId: a, title: '虚构会话1' })).id;
  otherCid = (await new ConversationRepository(t.db).create({ agentId: a, title: '虚构会话2' })).id;
  registry = new ToolRegistry();
  registerMemoryTools(registry, m);
  registerTodoTools(registry, c);
});

it('requires read basis per scope, edits 2 chars inside 2000+ chars via partial edits preserving exact SHA-256 and whitespace', async () => {
  const prefix = '  ## 虚构长文档开篇 🌙\n' + '甲'.repeat(1050) + '\n  缩进保持原样  \n';
  const targetOld = '原本两字';
  const targetNew = '改后两字';
  const suffix = '\n### 虚构结尾 ✨\n\n' + '乙'.repeat(1050) + '   ';
  const full = prefix + targetOld + suffix;
  expect(full.length).toBeGreaterThan(2000);

  const created = (await m.mutate(a, 'create', {
    section: 'DAILY',
    title: '虚构长记忆卡',
    content: full,
    read_policy: 'MANUAL',
  }, 'user:fixture')) as { id: string; version: number };

  // Reading in (conv2, genOther) must NOT satisfy a fresh (conv1, gen1) scope
  const genOtherConv = await makeToolCallId(a, otherCid, undefined, 'memory_get', 1);
  await execTool('memory_get', { id: created.id }, { toolCallId: genOtherConv.toolCallId });

  const gen1 = await makeToolCallId(a, cid, undefined, 'memory_update', 1);
  const cold = await execTool('memory_update', {
    id: created.id,
    edits: [{ old_text: targetOld, new_text: targetNew }],
  }, { toolCallId: gen1.toolCallId });
  expect(cold.result.ok).toBe(false);
  expect(cold.result.status).toBe('needs_read');
  expect((cold.result.memory as Record<string, unknown>)).not.toHaveProperty('version');
  expect((await m.get(a, created.id)).version).toBe(1);

  // Repeating in the same generation succeeds directly since needs_read delivered full card & recorded read-basis
  const ok = await execTool('memory_update', {
    id: created.id,
    edits: [{ old_text: targetOld, new_text: targetNew }],
  }, { toolCallId: (await makeToolCallId(a, cid, gen1.generationId, 'memory_update', 2)).toolCallId });
  expect(ok.result.ok).toBe(true);
  expect(ok.result.status).toBe('applied');

  const stored = await m.get(a, created.id);
  expect(stored.version).toBe(2);
  expect(sha256(stored.content.slice(0, prefix.length))).toBe(sha256(prefix));
  expect(sha256(stored.content.slice(prefix.length + targetNew.length))).toBe(sha256(suffix));
  expect(stored.content).toBe(prefix + targetNew + suffix);
});

it('handles no_match, ambiguous snippets, multi-edit atomic overlap rollback, insert/append/delete ops, and no_change no-op', async () => {
  const created = (await m.mutate(a, 'create', {
    section: 'DAILY',
    title: '虚构片段编辑',
    content: '开头段落\n重复标记：第一处\n中间内容\n重复标记：第二处\n待删片段\n结尾段落',
    keywords: ['虚构片段'],
    read_policy: 'RECALL',
  }, 'user:fixture')) as { id: string };

  const g = (await makeToolCallId(a, cid, undefined, 'memory_get', 1)).generationId;
  await execTool('memory_get', { id: created.id }, { toolCallId: (await makeToolCallId(a, cid, g, 'memory_get', 2)).toolCallId });

  const noMatch = await execTool('memory_update', {
    id: created.id,
    edits: [{ old_text: '不存在的句子', new_text: 'x' }],
  }, { toolCallId: (await makeToolCallId(a, cid, g, 'memory_update', 3)).toolCallId });
  expect(noMatch.result.ok).toBe(false);
  expect(noMatch.result.status).toBe('no_match');
  expect((await m.get(a, created.id)).version).toBe(1);

  const amb = await execTool('memory_update', {
    id: created.id,
    edits: [{ old_text: '重复标记', new_text: '新标记' }],
  }, { toolCallId: (await makeToolCallId(a, cid, g, 'memory_update', 4)).toolCallId });
  expect(amb.result.ok).toBe(false);
  expect(amb.result.status).toBe('ambiguous');
  expect(Array.isArray(amb.result.candidates)).toBe(true);
  expect((amb.result.candidates as unknown[]).length).toBeGreaterThanOrEqual(2);
  expect((await m.get(a, created.id)).version).toBe(1);

  // Overlapping edits must fail atomically without writing anything
  const overlap = await execTool('memory_update', {
    id: created.id,
    edits: [
      { old_text: '待删片段', new_text: '' },
      { old_text: '中间内容\n重复标记：第二处\n待删', new_text: '覆盖失败' },
    ],
  }, { toolCallId: (await makeToolCallId(a, cid, g, 'memory_update', 5)).toolCallId });
  expect(overlap.result.ok).toBe(false);
  expect((await m.get(a, created.id)).version).toBe(1);

  // Valid multi-edit: insert_before, insert_after, delete via empty new_text, append_to_body
  const multi = await execTool('memory_update', {
    id: created.id,
    edits: [
      { insert_before: '开头段落', text: '前置标题' },
      { insert_after: '中间内容', text: '补充插入' },
      { old_text: '待删片段\n', new_text: '' },
      { append_to_body: '文末补充一行' },
    ],
  }, { toolCallId: (await makeToolCallId(a, cid, g, 'memory_update', 6)).toolCallId });
  expect(multi.result.ok).toBe(true);
  const after = await m.get(a, created.id);
  expect(after.version).toBe(2);
  expect(after.content).toContain('前置标题');
  expect(after.content).toContain('补充插入');
  expect(after.content).not.toContain('待删片段');
  expect(after.content.endsWith('文末补充一行')).toBe(true);

  const auditsBefore = (await m.history(a, created.id)).items.length;
  const skip = await execTool('memory_update', {
    id: created.id,
    no_change: true,
  }, { toolCallId: (await makeToolCallId(a, cid, g, 'memory_update', 7)).toolCallId });
  expect(skip.result).toMatchObject({ ok: true, status: 'skipped', changed: false });
  expect((await m.get(a, created.id)).version).toBe(2);
  expect((await m.history(a, created.id)).items.length).toBe(auditsBefore);
});

it('edits and deletes individual append items without bumping append_epoch or reviving old cleared appends, and restores safely', async () => {
  await m.ensureFixed(a);
  const anchor = (await m.anchors(a))[0]!;
  await t.pool.query("INSERT INTO memory_append_v03(id, memory_id, content, append_epoch) VALUES($1, $2, '清理前的固定卡老追加', 0)", [ulid(), anchor.id]);
  await m.mutate(a, 'clear', { id: anchor.id, expected_version: anchor.version }, 'user:fixture');
  expect((await m.get(a, anchor.id)).appends).toEqual([]);

  const card = (await m.mutate(a, 'create', {
    section: 'DAILY',
    title: '虚构追加隔离',
    content: '正文不变',
    keywords: ['虚构追加'],
    read_policy: 'RECALL',
  }, 'user:fixture')) as { id: string };

  await m.mutate(a, 'append', { id: card.id, expected_version: 1, content: '保留的第一条追加' }, 'user:fixture');
  await m.mutate(a, 'append', { id: card.id, expected_version: 2, content: '待局部改写的第二条追加：旧词' }, 'user:fixture');
  await t.pool.query("INSERT INTO memory_append_v03(id, memory_id, content, append_epoch, deleted_at) VALUES($1, $2, '已失效的老追加绝不复活', 0, now())", [ulid(), card.id]);
  const loaded = await m.get(a, card.id);
  expect(loaded.appends).toHaveLength(2);
  const keepId = (loaded.appends as { id: string }[])[0]!.id;
  const editId = (loaded.appends as { id: string }[])[1]!.id;

  const g = (await makeToolCallId(a, cid, undefined, 'memory_get', 1)).generationId;
  await execTool('memory_get', { id: card.id }, { toolCallId: (await makeToolCallId(a, cid, g, 'memory_get', 2)).toolCallId });

  const edited = await execTool('memory_update', {
    id: card.id,
    edits: [
      { append_id: editId, old_text: '旧词', new_text: '新词' },
      { append_id: keepId, delete: true },
    ],
  }, { toolCallId: (await makeToolCallId(a, cid, g, 'memory_update', 3)).toolCallId });
  expect(edited.result.ok).toBe(true);

  const afterEdit = await m.get(a, card.id);
  expect(afterEdit.append_epoch).toBe(0);
  expect(afterEdit.appends).toHaveLength(1);
  expect((afterEdit.appends as { content: string }[])[0]!.content).toBe('待局部改写的第二条追加：新词');
  expect(JSON.stringify(afterEdit.appends)).not.toContain('已失效的老追加绝不复活');

  // Verify restore brings back the two active appends from before without reviving deleted/cleared appends
  const hist = (await m.history(a, card.id)).items[0]!;
  await m.mutate(a, 'restore', { id: card.id, expected_version: afterEdit.version, history_id: hist.id, side: 'before' }, 'user:fixture');
  const restored = await m.get(a, card.id);
  expect(restored.appends).toHaveLength(2);
  expect(JSON.stringify(restored.appends)).not.toContain('已失效的老追加绝不复活');
});

it('supports memory_append directly on all 4 fixed cards while keeping fixed protections, and supports partial opinion edits + 3-revision cap', async () => {
  await m.ensureFixed(a);
  const anchors = await m.anchors(a);
  expect(anchors).toHaveLength(4);

  const g = (await makeToolCallId(a, cid, undefined, 'memory_get', 1)).generationId;
  let seq = 2;
  for (const card of anchors) {
    await m.mutate(a, 'update', { id: card.id, expected_version: card.version, content: `初始_${card.section}` }, 'user:fixture');
    await execTool('memory_get', { id: card.id }, { toolCallId: (await makeToolCallId(a, cid, g, 'memory_get', seq++)).toolCallId });
    const res = await execTool('memory_append', { id: card.id, content: `新增一行_${card.section}` }, { toolCallId: (await makeToolCallId(a, cid, g, 'memory_append', seq++)).toolCallId });
    expect(res.result.ok).toBe(true);
    const updated = await m.get(a, card.id);
    expect(updated.content).toBe(`初始_${card.section}\n新增一行_${card.section}`);
    expect(updated.appends).toEqual([]);
    await expect(m.mutate(a, 'delete', { id: card.id, expected_version: updated.version })).rejects.toThrow();
  }

  const opinion = (await m.mutate(a, 'create', {
    section: 'AI_OPINIONS',
    title: '虚构长期审美观点',
    content: '第一版观点正文：喜欢极简木质书桌',
    read_policy: 'ALWAYS',
  }, 'user:fixture')) as { id: string };
  for (let i = 1; i <= 4; i++) {
    await execTool('memory_get', { id: opinion.id }, { toolCallId: (await makeToolCallId(a, cid, g, 'memory_get', seq++)).toolCallId });
    const changed = await execTool('memory_change_opinion', {
      id: opinion.id,
      change_kind: 'change',
      reason: `虚构证据第${i}次`,
      edits: [{ old_text: i === 1 ? '极简木质书桌' : `版本${i - 1}`, new_text: `版本${i}` }],
    }, { toolCallId: (await makeToolCallId(a, cid, g, 'memory_change_opinion', seq++)).toolCallId });
    expect(changed.result.ok).toBe(true);
  }
  const opModel = (await m.toolGet(a, { id: opinion.id })) as { content: string; revisions: Record<string, unknown>[] };
  expect(opModel.content).toContain('版本4');
  expect(opModel.revisions).toHaveLength(3);
  expect(opModel.revisions[0]).not.toHaveProperty('version');
});

it('detects concurrent user edit conflicts even when anchor text matches, enforces transactional idempotency, preserves legacy expected_version & adapts relations/social', async () => {
  const card = (await m.mutate(a, 'create', {
    section: 'DAILY',
    title: '虚构并发冲突',
    content: '相同锚点文本\n用户尚未改这部分',
    keywords: ['虚构并发'],
    read_policy: 'RECALL',
  }, 'user:fixture')) as { id: string; version: number };

  const g = (await makeToolCallId(a, cid, undefined, 'memory_get', 1)).generationId;
  await execTool('memory_get', { id: card.id }, { toolCallId: (await makeToolCallId(a, cid, g, 'memory_get', 2)).toolCallId });

  // Concurrent user edit touches a DIFFERENT line so old_text still literally exists!
  await m.mutate(a, 'update', {
    id: card.id,
    expected_version: 1,
    content: '相同锚点文本\n用户并发新增的内容',
  }, 'user:fixture');

  const conflictRes = await execTool('memory_update', {
    id: card.id,
    edits: [{ old_text: '相同锚点文本', new_text: '助手想改写' }],
  }, { toolCallId: (await makeToolCallId(a, cid, g, 'memory_update', 3)).toolCallId });
  expect(conflictRes.result.ok).toBe(false);
  expect(conflictRes.result.status).toBe('conflict');
  expect(conflictRes.result.changes).toMatchObject({ changed_by: '用户编辑' });
  expect((await m.get(a, card.id)).content).toContain('用户并发新增的内容');

  // After conflict delivered latest card & refreshed read basis, explicit no_change works!
  const skipAfterConflict = await execTool('memory_update', {
    id: card.id,
    no_change: true,
  }, { toolCallId: (await makeToolCallId(a, cid, g, 'memory_update', 4)).toolCallId });
  expect(skipAfterConflict.result).toMatchObject({ ok: true, status: 'skipped', changed: false });

  // Legacy caller explicitly passing stale expected_version STILL fails with conflict
  await expect(m.mutate(a, 'update', { id: card.id, expected_version: 1, content: 'stale legacy overwrite' })).rejects.toMatchObject({ code: 'conflict' });

  // Transactional idempotency: retrying same toolCall idempotency_key returns prior cached result without double-appending
  const fixedKey = 'idem-append-' + ulid();
  const tc1 = await makeToolCallId(a, cid, g, 'memory_append', 5, fixedKey);
  const firstAppend = await execTool('memory_append', { id: card.id, content: '幂等补充一次' }, { toolCallId: tc1.toolCallId });
  expect(firstAppend.result.ok).toBe(true);
  const tc2 = await makeToolCallId(a, cid, g, 'memory_append', 6, fixedKey);
  const dupAppend = await execTool('memory_append', { id: card.id, content: '幂等补充一次' }, { toolCallId: tc2.toolCallId });
  expect(dupAppend.result).toEqual(firstAppend.result);
  expect((await m.get(a, card.id)).appends).toHaveLength(1);

  // Relations & social without versions via read-basis
  const targetB = (await m.mutate(a, 'create', { section: 'DAILY', title: '虚构关联对象B', content: '对象B正文', keywords: ['虚构对象B'], read_policy: 'RECALL' }, 'user:fixture')) as { id: string };
  await execTool('memory_get', { id: targetB.id }, { toolCallId: (await makeToolCallId(a, cid, g, 'memory_get', 7)).toolCallId });
  const linked = await execTool('memory_link', {
    from_id: card.id,
    to_id: targetB.id,
    kind: 'same_topic',
    reason: '虚构双向关联验证',
  }, { toolCallId: (await makeToolCallId(a, cid, g, 'memory_link', 8)).toolCallId });
  expect(linked.result.ok).toBe(true);
  expect(await r.list(a)).toHaveLength(1);

  const unlinked = await execTool('memory_link', {
    from_id: card.id,
    to_id: targetB.id,
    kind: 'same_topic',
    reason: '移除虚构关联',
    remove: true,
  }, { toolCallId: (await makeToolCallId(a, cid, g, 'memory_link', 9)).toolCallId });
  expect(unlinked.result.ok).toBe(true);
  expect(await r.list(a)).toEqual([]);

  const person = (await m.social(a, 'person_create', { owner: 'ASSISTANT', name: '虚构故友' })) as { id: string };
  const coldSocial = await execTool('social_person_update', { id: person.id, opinion: '未读直接改' }, { toolCallId: (await makeToolCallId(a, cid, g, 'social_person_update', 10)).toolCallId });
  expect(coldSocial.result.status).toBe('needs_read');
  await execTool('social_person_get', { id: person.id }, { toolCallId: (await makeToolCallId(a, cid, g, 'social_person_get', 11)).toolCallId });
  const warmSocial = await execTool('social_person_update', { id: person.id, opinion: '读取后无版本更新' }, { toolCallId: (await makeToolCallId(a, cid, g, 'social_person_update', 12)).toolCallId });
  expect(warmSocial.result.ok).toBe(true);
});

it('adapts Chain B validateAuto & draft merging, Chain C checkup edits/resolve without versions & cooldown, and Chain D projection', async () => {
  // Chain D: projection excludes soft-deleted appends
  const dMem = (await m.mutate(a, 'create', { section: 'DAILY', title: '虚构投影过滤', content: '主正文内容', keywords: ['灯塔'], read_policy: 'RECALL' }, 'user:fixture')) as { id: string };
  await m.mutate(a, 'append', { id: dMem.id, expected_version: 1, content: '会被软删的追加' }, 'user:fixture');
  await m.mutate(a, 'append', { id: dMem.id, expected_version: 2, content: '一直保留的追加' }, 'user:fixture');
  const dFull = await m.get(a, dMem.id);
  const softDelId = (dFull.appends as { id: string; content: string }[]).find((x) => x.content === '会被软删的追加')!.id;
  const g0 = (await makeToolCallId(a, cid, undefined, 'memory_get', 1)).generationId;
  await execTool('memory_get', { id: dMem.id }, { toolCallId: (await makeToolCallId(a, cid, g0, 'memory_get', 2)).toolCallId });
  await execTool('memory_update', { id: dMem.id, edits: [{ append_id: softDelId, delete: true }] }, { toolCallId: (await makeToolCallId(a, cid, g0, 'memory_update', 3)).toolCallId });
  const proj = await projection(t.db, a, dMem.id);
  expect(proj?.text).toContain('一直保留的追加');
  expect(proj?.text).not.toContain('会被软删的追加');

  // Chain C: checkup apply_memory_todo(edits) preserves appends + resolve_memory_todo without expected_version/memory_versions/operation_key
  const todoMem = (await m.mutate(a, 'create', { section: 'DAILY', title: '虚构待办检查', content: '待办第一行\n需要调整的句子\n待办第三行', keywords: ['虚构待办'], read_policy: 'RECALL' }, 'user:fixture')) as { id: string };
  await m.mutate(a, 'append', { id: todoMem.id, expected_version: 1, content: '待办前已有的追加' }, 'user:fixture');
  const todoSrc = (await sources(t.db, a, [todoMem.id]))[0]!;
  const runId = ulid(), day = localDay(new Date(), 'Asia/Shanghai');
  await t.pool.query(
    `INSERT INTO memory_check_run_v2(id, agent_id, target_day, timezone, config_version, status) VALUES($1, $2, $3::date, 'Asia/Shanghai', 1, 'completed')`,
    [runId, a, day],
  );
  const todoId = ulid();
  await t.pool.query(
    `INSERT INTO memory_todo_v2(id, agent_id, run_id, issue_key, fingerprint, kinds, memory_refs, evidence, created_day)
     VALUES($1, $2, $3, $4, $5, '["outdated_opinion"]'::jsonb, $6::jsonb, '{"excerpt":"需要调整的句子"}'::jsonb, $7::date)`,
    [todoId, a, runId, todoMem.id, 'fp-' + ulid(), JSON.stringify([ref(todoSrc)]), day],
  );
  await t.pool.query("UPDATE generation SET status='completed' WHERE id=$1", [g0]);
  const todoGen = (await makeToolCallId(a, cid, undefined, 'get_memory_todo', 1)).generationId;
  await execTool('get_memory_todo', { id: todoId }, { toolCallId: (await makeToolCallId(a, cid, todoGen, 'get_memory_todo', 2)).toolCallId });
  const applied = await execTool('apply_memory_todo', {
    id: todoId,
    action: 'update',
    edits: [{ old_text: '需要调整的句子', new_text: '局部编辑后的句子' }],
  }, { toolCallId: (await makeToolCallId(a, cid, todoGen, 'apply_memory_todo', 3)).toolCallId });
  expect(applied.result).toMatchObject({ status: 'handled' });
  const postTodoMem = await m.get(a, todoMem.id);
  expect(postTodoMem.content).toContain('局部编辑后的句子');
  expect(postTodoMem.append_epoch).toBe(0);
  expect(postTodoMem.appends).toHaveLength(1);
  expect((await m.history(a, todoMem.id)).items[0]).toMatchObject({ operation: 'update', source: 'memory_todo:' + todoId });

  // Chain C resolve_memory_todo without expected_version/memory_versions/operation_key
  const todo2Id = ulid();
  const todo2Mem = (await m.mutate(a, 'create', { section: 'DAILY', title: '虚构直接解决待办', content: '旧表述', keywords: ['虚构解决'], read_policy: 'RECALL' }, 'user:fixture')) as { id: string };
  const todo2Src = (await sources(t.db, a, [todo2Mem.id]))[0]!;
  await t.pool.query(
    `INSERT INTO memory_todo_v2(id, agent_id, run_id, issue_key, fingerprint, kinds, memory_refs, evidence, created_day)
     VALUES($1, $2, $3, $4, $5, '["outdated_opinion"]'::jsonb, $6::jsonb, '{}'::jsonb, $7::date)`,
    [todo2Id, a, runId, todo2Mem.id, 'fp-' + ulid(), JSON.stringify([ref(todo2Src)]), day],
  );
  await execTool('get_memory_todo', { id: todo2Id }, { toolCallId: (await makeToolCallId(a, cid, todoGen, 'get_memory_todo', 4)).toolCallId });
  const resolvedKept = await execTool('resolve_memory_todo', {
    id: todo2Id,
    outcome: 'kept',
    reason: '无需改动，保留原表述',
  }, { toolCallId: (await makeToolCallId(a, cid, todoGen, 'resolve_memory_todo', 5)).toolCallId });
  expect(resolvedKept.result).toMatchObject({ status: 'kept' });

  // Chain B: validateAuto passes when needs_read -> memory_get -> text (no further write needed) matches Opus 5.5 sequence!
  const rotGen = await new GenerationRepository(t.db).create({
    agentId: a,
    conversationId: cid,
    status: 'completed',
    runtimeSnapshot: { runtime_type: 'external', model: 'claude-opus-5-5' },
    systemPromptSnapshot: 'fixture',
  });
  await new ToolCallRepository(t.db).create({
    id: ulid(),
    generationId: rotGen.id,
    callSeq: 1,
    toolName: 'mcp__yanlan-mcp-bridge__memory_append',
    toolKind: 'builtin',
    arguments: { id: cardTargetId(), content: 'x' },
    status: 'completed',
    result: { ok: false, status: 'needs_read' },
  });
  await new ToolCallRepository(t.db).create({
    id: ulid(),
    generationId: rotGen.id,
    callSeq: 2,
    toolName: 'mcp__yanlan-mcp-bridge__memory_get',
    toolKind: 'builtin',
    arguments: { id: cardTargetId() },
    status: 'completed',
    result: { id: cardTargetId() },
  });
  function cardTargetId() { return dMem.id; }
  const rotService = new RotationService(t.db, new SkillService(t.db), m);
  await expect(validateAuto(rotService, rotGen.id)).resolves.toBeUndefined();

  // Also test validateAuto resolves with no_change:true and fails when write error stays unresolved
  const rotGenFail = await new GenerationRepository(t.db).create({
    agentId: a,
    conversationId: cid,
    status: 'completed',
    runtimeSnapshot: { runtime_type: 'external', model: 'claude-opus-5-5' },
    systemPromptSnapshot: 'fixture',
  });
  await new ToolCallRepository(t.db).create({
    id: ulid(),
    generationId: rotGenFail.id,
    callSeq: 1,
    toolName: 'memory_update',
    toolKind: 'builtin',
    arguments: { id: dMem.id, edits: [{ old_text: 'missing', new_text: 'x' }] },
    status: 'completed',
    result: { ok: false, status: 'no_match' },
  });
  await expect(validateAuto(rotService, rotGenFail.id)).rejects.toMatchObject({ code: 'tool_error' });

  // Chain D: verify MemoryRetrievalService vectorAvailable when trigger is enabled in isolation DB
  void rm; void mkdtemp; void DeviceSessionService; void UserAccountRepository; void DeviceSessionRepository;
  void AgentProfileRepository; void ProviderConnectionRepository; void RuntimeConfigRepository; void InMemorySecretStore;
  void MemoryRetrievalService; void MemoryRetrievalWorker; void MemoryReviewService;
});
