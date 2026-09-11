/**
 * 7.2 Avatar 内部工具接线测试：
 * - 声明（`list_avatar_gallery` 无参数 / `set_my_avatar` 只收 avatar_asset_id，**无 agent_id**）；
 * - `createListAvatarGalleryHandler`（纯单测，mock service）：active 元数据 + content_url 相对路径；
 *   无资源 → 空列表（非失败）；查询失败 → tool_error；
 * - `createSetMyAvatarHandler`（纯单测，mock service）：**身份边界（7-2）**——只消费 ctx.agentId、
 *   无身份 → tool_error、传入 agent_id 参数被忽略（无法越权）；资源校验（不存在 / deleted → tool_error）；
 *   成功调 setCurrentAvatar（changed_by='ai'，reason='set_my_avatar'）；
 * - DB 集成（chat_backend_test，真实 AvatarService）：set_my_avatar 落 state + history；身份边界只改 A；
 *   list_avatar_gallery 返回真实 active 资源；tool-loop 端到端（ToolRegistry + UnifiedToolExecutor +
 *   runToolRound）事件序列 + tool_call 行 tool_kind='builtin' 与 6.2 一致。
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AvatarService, AvatarStorage } from '../src/avatar/index.js';
import { GenerationLifecycleSink } from '../src/chat/index.js';
import { TransactionManager } from '../src/db/db.js';
import type { ToolStartedPayload } from '../src/events/types.js';
import {
  ActorRepository,
  AgentAvatarHistoryRepository,
  AgentAvatarStateRepository,
  AvatarAssetRepository,
  ConversationRepository,
  GenerationEventRepository,
  GenerationMessageLinkRepository,
  GenerationRepository,
  GenerationUsageRepository,
  MessageRepository,
  ToolCallRepository,
} from '../src/repository/index.js';
import type { AvatarAssetRow } from '../src/repository/index.js';
import { runToolRound } from '../src/runtime/index.js';
import { GenerationEventBus } from '../src/sse/index.js';
import {
  BUILTIN_RESERVED_TOOL_NAMES,
  createListAvatarGalleryHandler,
  createSetMyAvatarHandler,
  LIST_AVATAR_GALLERY_DECLARATION,
  SET_MY_AVATAR_DECLARATION,
  ToolRegistry,
  UnifiedToolExecutor,
} from '../src/tools/index.js';
import type { ToolHandlerContext } from '../src/tools/index.js';
import { ulid } from '../src/types/ulid.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';
import { MIN_PNG } from './helpers/image-fixtures.js';

/** 完整最小合法 PNG（8.0 8-1 正式校验；不含真实 Secret，Secret 边界）。 */
const PNG_BYTES = MIN_PNG;

function b64(buf: Buffer): string {
  return buf.toString('base64');
}

function handlerCtx(overrides: Partial<ToolHandlerContext> = {}): ToolHandlerContext {
  return { toolCallId: 'tc_1', agentId: 'agent_A', ...overrides };
}

/** 构造 mock AvatarService（handler 只消费 listActive / findAssetById / setCurrentAvatar）。 */
function makeService(
  overrides: Partial<Pick<AvatarService, 'listActive' | 'findAssetById' | 'setCurrentAvatar'>> = {},
): AvatarService {
  return {
    listActive: async () => ({ items: [], next_cursor: null }),
    findAssetById: async () => undefined,
    setCurrentAvatar: async () => {},
    ...overrides,
  } as unknown as AvatarService;
}

function makeAsset(overrides: Partial<AvatarAssetRow> = {}): AvatarAssetRow {
  return {
    id: 'asset_1',
    storageKey: '01HZ0000000000000000000001.png',
    originalName: 'a.png',
    mimeType: 'image/png',
    sizeBytes: PNG_BYTES.length,
    width: null,
    height: null,
    checksumSha256: 'ab'.repeat(32),
    status: 'active',
    createdAt: new Date('2026-08-20T00:00:00Z'),
    ...overrides,
  };
}

describe('7.2 · avatar 工具声明（纯单测）', () => {
  it('list_avatar_gallery：name + 无参数 parameters（空 properties，无 required）', () => {
    expect(LIST_AVATAR_GALLERY_DECLARATION.name).toBe('list_avatar_gallery');
    expect(LIST_AVATAR_GALLERY_DECLARATION.read_only_hint).toBe(true);
    const params = LIST_AVATAR_GALLERY_DECLARATION.parameters as {
      type: string;
      properties: Record<string, unknown>;
      required?: string[];
    };
    expect(params.type).toBe('object');
    expect(params.properties).toEqual({});
    expect(params.required).toBeUndefined();
  });

  it('set_my_avatar：name + 只收 avatar_asset_id（required），**无 agent_id 属性**（7-2）', () => {
    expect(SET_MY_AVATAR_DECLARATION.name).toBe('set_my_avatar');
    expect(SET_MY_AVATAR_DECLARATION.read_only_hint).toBe(false);
    const params = SET_MY_AVATAR_DECLARATION.parameters as {
      type: string;
      properties: Record<string, unknown>;
      required?: string[];
    };
    expect(params.type).toBe('object');
    expect(Object.keys(params.properties)).toEqual(['avatar_asset_id']);
    expect(params.required).toEqual(['avatar_asset_id']);
    // 不提供 agent_id 参数（7-2：无法越权改别的 Agent）
    expect('agent_id' in params.properties).toBe(false);
  });

  it('7-8：list_avatar_gallery / set_my_avatar 在 BUILTIN_RESERVED_TOOL_NAMES（MCP 不得占用）', () => {
    expect(BUILTIN_RESERVED_TOOL_NAMES).toContain('list_avatar_gallery');
    expect(BUILTIN_RESERVED_TOOL_NAMES).toContain('set_my_avatar');
  });
});

describe('7.2 · createListAvatarGalleryHandler（纯单测，mock service）', () => {
  it('成功：返回 active 元数据 + content_url 相对路径；listActive 收到 limit 200', async () => {
    let receivedLimit: number | undefined;
    const service = makeService({
      listActive: async (opts) => {
        receivedLimit = opts.limit;
        return { items: [makeAsset(), makeAsset({ id: 'asset_2' })], next_cursor: null };
      },
    });
    const handler = createListAvatarGalleryHandler(service);
    const res = await handler({ toolName: 'list_avatar_gallery', arguments: {} }, handlerCtx());
    expect(res).toEqual({
      status: 'completed',
      result: {
        avatar_assets: [
          {
            id: 'asset_1',
            original_name: 'a.png',
            mime_type: 'image/png',
            size_bytes: PNG_BYTES.length,
            width: null,
            height: null,
            content_url: '/api/v1/avatar-assets/asset_1/content',
          },
          {
            id: 'asset_2',
            original_name: 'a.png',
            mime_type: 'image/png',
            size_bytes: PNG_BYTES.length,
            width: null,
            height: null,
            content_url: '/api/v1/avatar-assets/asset_2/content',
          },
        ],
      },
    });
    expect(receivedLimit).toBe(200);
  });

  it('无资源 → 空列表（completed，非失败）', async () => {
    const handler = createListAvatarGalleryHandler(makeService());
    const res = await handler({ toolName: 'list_avatar_gallery', arguments: {} }, handlerCtx());
    expect(res).toEqual({ status: 'completed', result: { avatar_assets: [] } });
  });

  it('listActive 查询失败 → tool_error（6-5，不终结 Generation）', async () => {
    const service = makeService({
      listActive: async () => {
        throw new Error('db down');
      },
    });
    const handler = createListAvatarGalleryHandler(service);
    const res = await handler({ toolName: 'list_avatar_gallery', arguments: {} }, handlerCtx());
    expect(res).toMatchObject({ status: 'failed', error: { code: 'tool_error' } });
  });
});

describe('7.2 · createSetMyAvatarHandler（纯单测，mock service）', () => {
  it('身份边界：无 ctx.agentId → tool_error（"调用者身份缺失"），不调 setCurrentAvatar', async () => {
    let called = false;
    const service = makeService({
      setCurrentAvatar: async () => {
        called = true;
      },
    });
    const handler = createSetMyAvatarHandler(service);
    const res = await handler(
      { toolName: 'set_my_avatar', arguments: { avatar_asset_id: 'asset_1' } },
      handlerCtx({ agentId: undefined }),
    );
    expect(res).toMatchObject({ status: 'failed', error: { code: 'tool_error', message: '调用者身份缺失' } });
    expect(called).toBe(false);
  });

  it('缺 avatar_asset_id → tool_error', async () => {
    const handler = createSetMyAvatarHandler(makeService());
    const res = await handler({ toolName: 'set_my_avatar', arguments: {} }, handlerCtx());
    expect(res).toMatchObject({ status: 'failed', error: { code: 'tool_error' } });
    expect(JSON.stringify(res)).toContain('avatar_asset_id');
  });

  it('资源校验：avatar_asset_id 不存在 → tool_error', async () => {
    const handler = createSetMyAvatarHandler(makeService({ findAssetById: async () => undefined }));
    const res = await handler(
      { toolName: 'set_my_avatar', arguments: { avatar_asset_id: 'missing' } },
      handlerCtx(),
    );
    expect(res).toMatchObject({ status: 'failed', error: { code: 'tool_error' } });
    expect(JSON.stringify(res)).toContain('不存在');
  });

  it('资源校验：status=deleted → tool_error（已软删不可设为头像）', async () => {
    const service = makeService({ findAssetById: async () => makeAsset({ status: 'deleted' }) });
    const handler = createSetMyAvatarHandler(service);
    const res = await handler(
      { toolName: 'set_my_avatar', arguments: { avatar_asset_id: 'asset_1' } },
      handlerCtx(),
    );
    expect(res).toMatchObject({ status: 'failed', error: { code: 'tool_error' } });
    expect(JSON.stringify(res)).toContain('已删除');
  });

  it('成功：completed + 调 setCurrentAvatar（ctx.agentId / avatarAssetId / changed_by=ai / reason=set_my_avatar）', async () => {
    let received: Parameters<AvatarService['setCurrentAvatar']>[0] | undefined;
    const service = makeService({
      findAssetById: async () => makeAsset(),
      setCurrentAvatar: async (input) => {
        received = input;
      },
    });
    const handler = createSetMyAvatarHandler(service);
    const res = await handler(
      { toolName: 'set_my_avatar', arguments: { avatar_asset_id: 'asset_1' } },
      handlerCtx({ agentId: 'agent_A' }),
    );
    expect(res).toEqual({
      status: 'completed',
      result: { ok: true, agent_id: 'agent_A', avatar_asset_id: 'asset_1' },
    });
    expect(received).toEqual({
      agentId: 'agent_A',
      avatarAssetId: 'asset_1',
      changedBy: 'ai',
      reason: 'set_my_avatar',
    });
  });

  it('身份边界：传入 agent_id 参数被忽略（7-2 无法越权改 B）→ 仍改 ctx.agentId=A', async () => {
    let received: Parameters<AvatarService['setCurrentAvatar']>[0] | undefined;
    const service = makeService({
      findAssetById: async () => makeAsset(),
      setCurrentAvatar: async (input) => {
        received = input;
      },
    });
    const handler = createSetMyAvatarHandler(service);
    // 模型恶意传 agent_id='agent_B'（无此参数通道）→ handler 只消费 ctx.agentId='agent_A'
    const res = await handler(
      { toolName: 'set_my_avatar', arguments: { avatar_asset_id: 'asset_1', agent_id: 'agent_B' } },
      handlerCtx({ agentId: 'agent_A' }),
    );
    expect(res).toMatchObject({ status: 'completed' });
    expect(received).toMatchObject({ agentId: 'agent_A' });
  });

  it('setCurrentAvatar 抛错 → tool_error', async () => {
    const service = makeService({
      findAssetById: async () => makeAsset(),
      setCurrentAvatar: async () => {
        throw new Error('tx failed');
      },
    });
    const handler = createSetMyAvatarHandler(service);
    const res = await handler(
      { toolName: 'set_my_avatar', arguments: { avatar_asset_id: 'asset_1' } },
      handlerCtx(),
    );
    expect(res).toMatchObject({ status: 'failed', error: { code: 'tool_error' } });
  });
});

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

runIfDb('7.2 · avatar 工具 DB 集成（chat_backend_test）', () => {
  let t: TestDb;
  let tempDir: string;

  beforeAll(async () => {
    t = await createTestDb(url!);
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yanlan-avatar-tools-'));
  });
  beforeEach(async () => {
    await t.truncateAll();
    for (const f of fs.readdirSync(tempDir)) {
      fs.rmSync(path.join(tempDir, f), { force: true });
    }
  });
  afterEach(async () => {
    if (tempDir === undefined) return;
    for (const f of fs.readdirSync(tempDir)) {
      fs.rmSync(path.join(tempDir, f), { force: true });
    }
  });
  afterAll(async () => {
    if (tempDir !== undefined) fs.rmSync(tempDir, { recursive: true, force: true });
    await t?.pool.end();
  });

  function makeService(): AvatarService {
    return new AvatarService({
      tx: new TransactionManager(t.db),
      assetRepo: new AvatarAssetRepository(t.db),
      stateRepo: new AgentAvatarStateRepository(t.db),
      historyRepo: new AgentAvatarHistoryRepository(t.db),
      storage: new AvatarStorage(tempDir),
    });
  }

  async function seedActor(): Promise<string> {
    // slug 必须含随机性：ulid().slice(0,8) 是纯时间戳，同毫秒两次调用会碰撞（身份边界用例 A/B 两 actor）。
    const actor = await new ActorRepository(t.db).create({
      slug: `ag-${ulid()}-${Math.random().toString(36).slice(2, 8)}`,
      name: '测试 Agent',
    });
    return actor.id;
  }

  async function uploadOne(service: AvatarService, variant = 0): Promise<string> {
    // variant 追加一字节使每次上传字节不同 → checksum 不同 → 不同资源（避免 7.1 checksum 去重返回同一资源）。
    const data = Buffer.concat([PNG_BYTES, Buffer.from([variant])]);
    const up = await service.upload({
      dataBase64: b64(data),
      originalName: `a${variant}.png`,
      mimeType: 'image/png',
    });
    return up.asset.id;
  }

  it('set_my_avatar：落 agent_avatar_state + agent_avatar_history（changed_by=ai / reason=set_my_avatar）', async () => {
    const service = makeService();
    const agentA = await seedActor();
    const assetId = await uploadOne(service);
    const handler = createSetMyAvatarHandler(service);
    const res = await handler(
      { toolName: 'set_my_avatar', arguments: { avatar_asset_id: assetId } },
      handlerCtx({ agentId: agentA }),
    );
    expect(res).toMatchObject({ status: 'completed' });

    const state = await new AgentAvatarStateRepository(t.db).getByAgent(agentA);
    expect(state).toMatchObject({ agentId: agentA, avatarAssetId: assetId, changedBy: 'ai' });
    const history = await new AgentAvatarHistoryRepository(t.db).listByAgent(agentA);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      agentId: agentA,
      avatarAssetId: assetId,
      changedBy: 'ai',
      reason: 'set_my_avatar',
    });
  });

  it('身份边界（7-2）：A 调用只改 A 的 state，B 的 state 不变（无法越权改 B）', async () => {
    const service = makeService();
    const agentA = await seedActor();
    const agentB = await seedActor();
    const assetId = await uploadOne(service);
    const handler = createSetMyAvatarHandler(service);
    // 即使传入 agent_id=agentB，也只改 ctx.agentId=agentA
    const res = await handler(
      { toolName: 'set_my_avatar', arguments: { avatar_asset_id: assetId, agent_id: agentB } },
      handlerCtx({ agentId: agentA }),
    );
    expect(res).toMatchObject({ status: 'completed' });

    const stateA = await new AgentAvatarStateRepository(t.db).getByAgent(agentA);
    expect(stateA).toMatchObject({ agentId: agentA, avatarAssetId: assetId });
    const stateB = await new AgentAvatarStateRepository(t.db).getByAgent(agentB);
    expect(stateB).toBeUndefined(); // B 未被改动
  });

  it('list_avatar_gallery：真实 service 返回 active 资源（含 content_url）；deleted 资源不含', async () => {
    const service = makeService();
    await seedActor();
    const a1 = await uploadOne(service, 1);
    const a2 = await uploadOne(service, 2);
    // 软删 a2（未使用）→ 图库不含
    await service.softDelete(a2);
    const handler = createListAvatarGalleryHandler(service);
    const res = await handler({ toolName: 'list_avatar_gallery', arguments: {} }, handlerCtx());
    expect(res).toMatchObject({ status: 'completed' });
    const assets = (res as { result: { avatar_assets: Array<{ id: string; content_url: string }> } }).result
      .avatar_assets;
    expect(assets).toHaveLength(1);
    expect(assets[0].id).toBe(a1);
    expect(assets[0].content_url).toBe(`/api/v1/avatar-assets/${a1}/content`);
  });

  it('tool-loop 接线：runToolRound(set_my_avatar) → tool.started/tool.completed 事件 + tool_call 行 tool_kind=builtin + state/history 落库', async () => {
    const service = makeService();
    const agentA = await seedActor();
    const assetId = await uploadOne(service);

    // active generation + lifecycle sink（tool_call 行生命周期）
    const convId = (await new ConversationRepository(t.db).create({ agentId: agentA, title: '会话' })).id;
    const genRepo = new GenerationRepository(t.db);
    const gen = await genRepo.create({
      conversationId: convId,
      runtimeSnapshot: {
        runtime_type: 'external',
        model: 'mock',
        tools: [LIST_AVATAR_GALLERY_DECLARATION, SET_MY_AVATAR_DECLARATION],
      },
      systemPromptSnapshot: 'sp',
      status: 'running',
      startedAt: new Date(),
    });
    const sink = new GenerationLifecycleSink({
      tx: new TransactionManager(t.db),
      generationRepo: genRepo,
      linkRepo: new GenerationMessageLinkRepository(t.db),
      messageRepo: new MessageRepository(t.db),
      usageRepo: new GenerationUsageRepository(t.db),
      eventRepo: new GenerationEventRepository(t.db),
      bus: new GenerationEventBus(),
      gen,
      request: {
        generationId: gen.id,
        conversationId: convId,
        agentId: agentA,
        model: 'mock',
        systemPrompt: 'sp',
        messages: [],
      },
      toolCallRepo: new ToolCallRepository(t.db),
    });

    // 统一 ToolExecutor：avatar 工具注册进 ToolRegistry（builtin）
    const registry = new ToolRegistry();
    registry.registerBuiltin('list_avatar_gallery', createListAvatarGalleryHandler(service));
    registry.registerBuiltin('set_my_avatar', createSetMyAvatarHandler(service));
    // Real isolated PostgreSQL may sit behind an SSH Unix-socket proxy; keep the
    // tool timeout above transport latency so this verifies lifecycle semantics,
    // not an unrelated 1s fixture race.
    const executor = new UnifiedToolExecutor({ registry, defaultTimeoutMs: 30_000 });

    const calls = [
      {
        index: 0,
        id: 'ext_set_avatar_1',
        name: 'set_my_avatar',
        rawArguments: JSON.stringify({ avatar_asset_id: assetId }),
        arguments: { avatar_asset_id: assetId },
      },
    ];
    const outcome = await runToolRound(calls, {
      generationId: gen.id,
      agentId: agentA,
      sink: sink.handle,
      toolExecutor: executor,
      tools: [LIST_AVATAR_GALLERY_DECLARATION, SET_MY_AVATAR_DECLARATION],
    });
    expect(outcome.aborted).toBe(false);

    // 事件序列（6.2 一致）：tool.started → tool.completed
    const events = await new GenerationEventRepository(t.db).listByGeneration(gen.id);
    expect(events.map((e) => e.eventType)).toEqual(['tool.started', 'tool.completed']);
    const started = events[0].payload as ToolStartedPayload;
    expect(started.tool_name).toBe('set_my_avatar');
    expect(started.arguments).toEqual({ avatar_asset_id: assetId });

    // tool_call 行：tool_kind='builtin' + 与 generation 绑定
    const rows = await new ToolCallRepository(t.db).listByGeneration(gen.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      generationId: gen.id,
      toolName: 'set_my_avatar',
      toolKind: 'builtin',
      status: 'completed',
    });
    expect(rows[0].result).toMatchObject({ ok: true, agent_id: agentA, avatar_asset_id: assetId });

    // state + history 落库（changed_by='ai'，reason='set_my_avatar'）
    const state = await new AgentAvatarStateRepository(t.db).getByAgent(agentA);
    expect(state).toMatchObject({ agentId: agentA, avatarAssetId: assetId, changedBy: 'ai' });
    const history = await new AgentAvatarHistoryRepository(t.db).listByAgent(agentA);
    expect(history[0]).toMatchObject({ changedBy: 'ai', reason: 'set_my_avatar' });

    // 回灌消息对（assistant tool_calls + tool 结果摘要）
    expect(outcome.messages).toHaveLength(2);
    expect(outcome.messages[0]).toMatchObject({
      role: 'assistant',
      tool_calls: [{ id: 'ext_set_avatar_1', type: 'function', function: { name: 'set_my_avatar' } }],
    });
    expect(outcome.messages[1]).toMatchObject({ role: 'tool', tool_call_id: 'ext_set_avatar_1' });
  });
});
