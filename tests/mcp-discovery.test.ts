/**
 * 6.5 MCPToolDiscoveryService 单元测试（纯本地 + fake MCP 端点）：
 * - discoverAndCache：tools/list → 归一化 → cached_tools 持久化 + ToolRegistry 注册；
 * - enabled=0 fail-closed（不发起发现）；
 * - 刷新失败保留上一版 cached_tools、标记 status=error（点 6）；
 * - 跨 Server 同名冲突 fail-closed（点 2）+ 冲突自愈；
 * - unregisterServer（停用/删除，点 7）；
 * - hydrateFromCache：从 cached_tools 恢复 handler、无真实出站（点 8）；
 * - MCP 工具 handler：成功 / isError 内容保留（点 4）/ disabled / deleted / 解密失败 / 超时 → mcp_error。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { McpClientService, MCPToolDiscoveryService } from '../src/mcp/index.js';
import type { MCPServerRow } from '../src/repository/index.js';
import type { RuntimeToolDeclaration } from '../src/runtime/index.js';
import { ToolRegistry, UnifiedToolExecutor, extractCachedTools } from '../src/tools/index.js';
import type { ToolResult } from '../src/tools/index.js';
import { createMockMcpServer, type MockMcpServer } from './helpers/mcp-mock.js';

function makeServer(overrides: Partial<MCPServerRow> & { id: string; name: string; url: string }): MCPServerRow {
  return {
    id: overrides.id,
    name: overrides.name,
    url: overrides.url,
    description: overrides.description ?? null,
    transport: overrides.transport ?? 'streamable-http',
    authType: overrides.authType ?? 'none',
    authTokenRef: overrides.authTokenRef ?? null,
    authTokenCiphertext: overrides.authTokenCiphertext ?? null,
    cachedTools: overrides.cachedTools ?? null,
    status: overrides.status ?? 'disconnected',
    enabled: overrides.enabled ?? 1,
    createdAt: overrides.createdAt ?? new Date(),
    updatedAt: overrides.updatedAt ?? new Date(),
  };
}

/** 内存 fake serverRepo（覆盖 discovery 用到的 findById / update / listEnabled）。 */
class FakeServerRepo {
  private rows = new Map<string, MCPServerRow>();
  seed(...rows: MCPServerRow[]): void {
    for (const r of rows) this.rows.set(r.id, r);
  }
  async findById(id: string): Promise<MCPServerRow | undefined> {
    return this.rows.get(id);
  }
  async update(id: string, patch: Partial<MCPServerRow>): Promise<MCPServerRow | undefined> {
    const row = this.rows.get(id);
    if (row === undefined) return undefined;
    const updated = { ...row, ...patch, updatedAt: new Date() };
    this.rows.set(id, updated);
    return updated;
  }
  async listEnabled(): Promise<MCPServerRow[]> {
    return [...this.rows.values()]
      .filter((r) => r.enabled === 1)
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  /** 模拟 server 硬删除（handler 执行期 findById 查不到）。 */
  remove(id: string): void {
    this.rows.delete(id);
  }
}

/** 捕获 warn 的日志桩（冲突 fail-closed 断言用）。 */
function makeLogger() {
  const warns: Array<{ msg?: string; [k: string]: unknown }> = [];
  return {
    warns,
    log: {
      info: () => undefined,
      warn: (obj: unknown, msg?: string) => warns.push({ ...(typeof obj === 'object' && obj !== null ? (obj as object) : { obj }), msg }),
      error: () => undefined,
    },
  };
}

/** 调用 registry 中已注册 handler（kind='mcp'）。 */
async function callRegistered(
  registry: ToolRegistry,
  toolName: string,
  opts: { mcpServerId?: string; signal?: AbortSignal } = {},
): Promise<ToolResult> {
  const entry = registry.resolve(toolName)!;
  return entry.handler(
    { toolName, arguments: { q: 1 } },
    { toolCallId: 'tc1', agentId: 'agent_a', mcpServerId: opts.mcpServerId ?? entry.mcpServerId, signal: opts.signal },
  );
}

describe('6.5 · MCPToolDiscoveryService', () => {
  let mocks: MockMcpServer[] = [];

  afterEach(async () => {
    for (const m of mocks) await m.stop();
    mocks = [];
  });

  async function startMock(opts: Parameters<typeof createMockMcpServer>[0] = {}): Promise<MockMcpServer> {
    const m = createMockMcpServer(opts);
    await m.start();
    mocks.push(m);
    return m;
  }

  function makeDiscovery(serverRepo: FakeServerRepo, registry: ToolRegistry, logger = makeLogger()) {
    const client = new McpClientService();
    const discovery = new MCPToolDiscoveryService({
      serverRepo,
      secretService: {
        getDecryptedAuthToken: async (s) => (s.authType === 'bearer' ? 'tok-mcp' : undefined),
      },
      registry,
      client,
      log: logger.log,
    });
    return { discovery, client, logger };
  }

  it('discoverAndCache 成功：tools/list → cached_tools 持久化（{tools,fetched_at,version}）+ Registry 注册 MCP handler', async () => {
    const m = await startMock();
    const repo = new FakeServerRepo();
    const server = makeServer({ id: 's1', name: 's1', url: m.baseUrl, authType: 'none' });
    repo.seed(server);
    const registry = new ToolRegistry();
    const { discovery } = makeDiscovery(repo, registry);

    const result = await discovery.discoverAndCache('s1');
    expect(result).toMatchObject({ status: 'connected', toolCount: 2 });

    const updated = await repo.findById('s1');
    expect(updated?.status).toBe('connected');
    const cache = updated?.cachedTools as { tools: RuntimeToolDeclaration[]; fetched_at: string; version: string };
    expect(Array.isArray(cache.tools)).toBe(true);
    expect(cache.tools.map((t) => t.name)).toEqual(['t_alpha', 't_beta']);
    expect(typeof cache.fetched_at).toBe('string');
    expect(cache.version).toBe('2025-03-26');

    // Registry：MCP handler 带归属
    const alpha = registry.resolve('t_alpha')!;
    expect(alpha.kind).toBe('mcp');
    expect(alpha.mcpServerId).toBe('s1');
    expect(registry.resolve('t_beta')).toBeDefined();

    // cached_tools 读取归一化附元数据（与 tool-set 同路径）
    const decls = extractCachedTools(updated?.cachedTools, 's1');
    expect(decls[0]).toMatchObject({ name: 't_alpha', tool_kind: 'mcp', mcp_server_id: 's1' });
  });

  it('8.0（8-3，只标注不门禁）：MCP annotations.readOnlyHint → 声明 read_only_hint 标注持久化 + 归一化保留', async () => {
    const m = await startMock({
      toolsPages: [
        {
          tools: [
            { name: 'read_only_tool', description: 'ro', annotations: { readOnlyHint: true } },
            { name: 'write_tool', annotations: { readOnlyHint: false } },
            { name: 'no_annotation_tool' },
          ],
        },
      ],
    });
    const repo = new FakeServerRepo();
    repo.seed(makeServer({ id: 's1', name: 's1', url: m.baseUrl, authType: 'none' }));
    const { discovery } = makeDiscovery(repo, new ToolRegistry());
    const result = await discovery.discoverAndCache('s1');
    expect(result).toMatchObject({ status: 'connected', toolCount: 3 });

    // cached_tools（纯声明）携带 read_only_hint（true / false / 无）
    const updated = await repo.findById('s1');
    const cache = updated?.cachedTools as { tools: RuntimeToolDeclaration[] };
    const byName = new Map(cache.tools.map((t) => [t.name, t]));
    expect(byName.get('read_only_tool')).toMatchObject({ name: 'read_only_tool', read_only_hint: true });
    expect(byName.get('write_tool')).toMatchObject({ name: 'write_tool', read_only_hint: false });
    expect(byName.get('no_annotation_tool')).not.toHaveProperty('read_only_hint');

    // 归一化读取（extractCachedTools）保留 read_only_hint（8-3：声明层只读/读写标注可查）
    const decls = extractCachedTools(updated?.cachedTools, 's1');
    expect(decls.find((d) => d.name === 'read_only_tool')?.read_only_hint).toBe(true);
    expect(decls.find((d) => d.name === 'write_tool')?.read_only_hint).toBe(false);
  });

  it('OB policy keeps only schema-verified breath_search and marks it read-only', async () => {
    const schema = {
      type: 'object',
      properties: { query: { type: 'string' }, max_results: { anyOf: [{ type: 'integer' }, { type: 'null' }] } },
      required: ['query'],
    };
    const m = await startMock({ toolsPages: [{ tools: [
      { name: 'breath_search', inputSchema: schema },
      { name: 'memory_write', inputSchema: { type: 'object' } },
    ] }] });
    const repo = new FakeServerRepo();
    repo.seed(makeServer({ id: 'ob', name: 'ombre-brain', url: m.baseUrl, authType: 'oauth' }));
    const registry = new ToolRegistry();
    const discovery = new MCPToolDiscoveryService({
      serverRepo: repo,
      secretService: { getDecryptedAuthToken: async () => 'oauth-token', refreshOAuthAccessToken: async () => 'oauth-token' },
      registry,
      client: new McpClientService(),
      memoryRecallPolicy: { serverName: 'ombre-brain', origin: new URL(m.baseUrl).origin },
    });
    expect(await discovery.discoverAndCache('ob')).toMatchObject({ status: 'connected', toolCount: 1 });
    const cached = (await repo.findById('ob'))?.cachedTools as { tools: RuntimeToolDeclaration[] };
    expect(cached.tools).toEqual([expect.objectContaining({ name: 'breath_search', parameters: schema, read_only_hint: true })]);
    expect(registry.resolve('breath_search')).toBeDefined();
    expect(registry.resolve('memory_write')).toBeUndefined();
  });

  it('OB policy rejects schema drift without replacing the previous cache', async () => {
    const m = await startMock({ toolsPages: [{ tools: [{ name: 'breath_search', inputSchema: { type: 'object' } }] }] });
    const oldCache = { tools: [{ name: 'breath_search', read_only_hint: true }], fetched_at: 'old', version: 'old' };
    const repo = new FakeServerRepo();
    repo.seed(makeServer({ id: 'ob', name: 'ombre-brain', url: m.baseUrl, authType: 'oauth', cachedTools: oldCache }));
    const discovery = new MCPToolDiscoveryService({
      serverRepo: repo,
      secretService: { getDecryptedAuthToken: async () => 'oauth-token', refreshOAuthAccessToken: async () => 'oauth-token' },
      registry: new ToolRegistry(),
      client: new McpClientService(),
      memoryRecallPolicy: { serverName: 'ombre-brain', origin: new URL(m.baseUrl).origin },
    });
    expect(await discovery.discoverAndCache('ob')).toMatchObject({ status: 'error', toolCount: -1 });
    expect((await repo.findById('ob'))?.cachedTools).toEqual(oldCache);
  });

  it('enabled=0 → fail-closed 抛 invalid_state（不发起点发现，出站 0）', async () => {
    const m = await startMock();
    const repo = new FakeServerRepo();
    repo.seed(makeServer({ id: 's-off', name: 's-off', url: m.baseUrl, enabled: 0 }));
    const { discovery } = makeDiscovery(repo, new ToolRegistry());
    await expect(discovery.discoverAndCache('s-off')).rejects.toMatchObject({ code: 'invalid_state' });
    expect(m.requests.length).toBe(0);
  });

  it('刷新失败（tools/list 持续 404）→ 保留上一版 cached_tools、标记 status=error、返回 error（点 6）', async () => {
    const m = await startMock({ toolsListAlways404: true });
    const repo = new FakeServerRepo();
    const oldCache = { tools: [{ name: 'old_tool' }], fetched_at: '2026-08-01T00:00:00.000Z', version: 'v0' };
    repo.seed(makeServer({ id: 's1', name: 's1', url: m.baseUrl, cachedTools: oldCache, status: 'connected' }));
    const { discovery } = makeDiscovery(repo, new ToolRegistry());

    const result = await discovery.discoverAndCache('s1');
    expect(result).toMatchObject({ status: 'error', toolCount: -1 });
    const updated = await repo.findById('s1');
    expect(updated?.status).toBe('error');
    // 旧缓存保留（未被清空）
    expect(updated?.cachedTools).toEqual(oldCache);
  });

  it('同名工具按冻结连接执行，缺少或失效的归属不能回落到其他账号', async () => {
    // 生产为单一 discovery 实例（registry + 声称表共享）；两个 server 各连自己的 fake（工具目录不同）。
    const mA = await startMock({ toolsPages: [{ tools: [{ name: 't_dup' }, { name: 'only_a' }] }] });
    const mB = await startMock({ toolsPages: [{ tools: [{ name: 't_dup' }] }] });
    const repo = new FakeServerRepo();
    repo.seed(makeServer({ id: 'sA', name: 'A', url: mA.baseUrl }));
    repo.seed(makeServer({ id: 'sB', name: 'B', url: mB.baseUrl }));
    const registry = new ToolRegistry();
    const logger = makeLogger();
    const { discovery } = makeDiscovery(repo, registry, logger);

    await discovery.discoverAndCache('sA'); // 注册 t_dup + only_a
    await discovery.discoverAndCache('sB'); // t_dup 冲突 → 双端排除（reconcile 注销）

    expect(registry.resolve('only_a')).toBeDefined();
    expect(registry.resolve('t_dup')).toBeUndefined(); // 冲突排除
    expect(registry.resolve('t_dup', 'sA')?.mcpServerId).toBe('sA');
    expect(registry.resolve('t_dup', 'sB')?.mcpServerId).toBe('sB');
    expect(registry.resolve('t_dup', 'other')).toBeUndefined();
    const executor = new UnifiedToolExecutor({ registry });
    const call = { toolName: 't_dup', toolKind: 'mcp', toolCallId: 'tc', externalToolCallId: 'ext', arguments: {} };
    for (const id of ['sA', 'sB']) {
      expect((await executor.execute({ ...call, mcpServerId: id })).status).toBe('completed');
    }
    discovery.unregisterServer('sA');
    expect((await executor.execute({ ...call, mcpServerId: 'sA' })).status).toBe('failed');
    for (const endpoint of [mA, mB]) {
      expect(endpoint.requests.filter(r => (r.body as { method: string }).method === 'tools/call')).toHaveLength(1);
    }
  });

  it('B1 内置保留名：MCP server 暴露 web_search → MCP handler 不注册（builtin 保留）+ 内部 warn', async () => {
    const m = await startMock({ toolsPages: [{ tools: [{ name: 'web_search' }, { name: 'mem_read' }] }] });
    const repo = new FakeServerRepo();
    repo.seed(makeServer({ id: 's1', name: 's1', url: m.baseUrl }));
    const registry = new ToolRegistry();
    // 内置 web_search 先注册（app.ts 常驻）；MCP 同名必须被排除、builtin 保留
    registry.registerBuiltin('web_search', async () => ({ status: 'completed' as const, result: 'builtin' }));
    const logger = makeLogger();
    const { discovery } = makeDiscovery(repo, registry, logger);

    await discovery.discoverAndCache('s1');

    const ws = registry.resolve('web_search')!;
    expect(ws.kind).toBe('builtin'); // builtin 保留
    expect(ws.mcpServerId).toBeUndefined(); // 不是 MCP 版本
    expect(registry.resolve('mem_read')).toBeDefined(); // 其他 MCP 工具正常
    expect(logger.warns.some((w) => w.msg?.includes('内置工具重名'))).toBe(true);
  });

  it('冲突自愈：移除一个声称 server 后同名工具恢复可调用', async () => {
    const mA = await startMock({ toolsPages: [{ tools: [{ name: 't_dup' }] }] });
    const mB = await startMock({ toolsPages: [{ tools: [{ name: 't_dup' }] }] });
    const repo = new FakeServerRepo();
    repo.seed(makeServer({ id: 'sA', name: 'A', url: mA.baseUrl }));
    repo.seed(makeServer({ id: 'sB', name: 'B', url: mB.baseUrl }));
    const registry = new ToolRegistry();
    const { discovery } = makeDiscovery(repo, registry);

    await discovery.discoverAndCache('sA');
    await discovery.discoverAndCache('sB');
    expect(registry.resolve('t_dup')).toBeUndefined();

    discovery.unregisterServer('sB'); // B 停用/删除 → t_dup 只剩 A 声称 → 恢复
    const entry = registry.resolve('t_dup');
    expect(entry).toBeDefined();
    expect(entry?.mcpServerId).toBe('sA');
  });

  it('unregisterServer：停用/删除后工具从 Registry 移除（点 7）', async () => {
    const m = await startMock();
    const repo = new FakeServerRepo();
    repo.seed(makeServer({ id: 's1', name: 's1', url: m.baseUrl }));
    const registry = new ToolRegistry();
    const { discovery } = makeDiscovery(repo, registry);
    await discovery.discoverAndCache('s1');
    expect(registry.resolve('t_alpha')).toBeDefined();
    discovery.unregisterServer('s1');
    expect(registry.resolve('t_alpha')).toBeUndefined();
  });

  it('hydrateFromCache：从 enabled cached_tools 恢复 handler，无真实出站（点 8）', async () => {
    const m = await startMock();
    const repo = new FakeServerRepo();
    repo.seed(
      makeServer({
        id: 's1',
        name: 's1',
        url: m.baseUrl,
        cachedTools: { tools: [{ name: 'mem_read', description: '读记忆', parameters: { type: 'object' } }], fetched_at: '2026-08-01T00:00:00.000Z', version: '2025-03-26' },
        status: 'connected',
      }),
      makeServer({ id: 's2', name: 's2', url: 'http://127.0.0.1:9/mcp' }), // 无 cached_tools → 跳过
    );
    const registry = new ToolRegistry();
    const { discovery } = makeDiscovery(repo, registry);

    const result = await discovery.hydrateFromCache();
    expect(result.servers).toBe(2);
    expect(result.toolsSeen).toBe(1);
    const entry = registry.resolve('mem_read')!;
    expect(entry.kind).toBe('mcp');
    expect(entry.mcpServerId).toBe('s1');
    // 无真实出站
    expect(m.requests.length).toBe(0);
  });

  it('handler 成功：tools/call → completed + 结构化结果', async () => {
    const m = await startMock();
    const repo = new FakeServerRepo();
    repo.seed(makeServer({ id: 's1', name: 's1', url: m.baseUrl }));
    const registry = new ToolRegistry();
    const { discovery } = makeDiscovery(repo, registry);
    await discovery.discoverAndCache('s1');

    const result = await callRegistered(registry, 't_alpha');
    expect(result.status).toBe('completed');
    expect(result.result).toMatchObject({ content: [{ type: 'text', text: 'ok' }] });
  });

  it('handler isError=true → failed + mcp_error，且保留脱敏的 error content 回灌（点 4）', async () => {
    const m = await startMock({ callIsError: true });
    const repo = new FakeServerRepo();
    repo.seed(makeServer({ id: 's1', name: 's1', url: m.baseUrl }));
    const registry = new ToolRegistry();
    const { discovery } = makeDiscovery(repo, registry);
    await discovery.discoverAndCache('s1');

    const result = await callRegistered(registry, 't_alpha');
    expect(result.status).toBe('failed');
    expect(result.error?.code).toBe('mcp_error');
    expect(result.error?.message).toContain('tool boom'); // 内容保留（非空泛错误码）
  });

  it('handler 时 server 已禁用 → mcp_error（fail-closed，点 7）', async () => {
    const m = await startMock();
    const repo = new FakeServerRepo();
    repo.seed(makeServer({ id: 's1', name: 's1', url: m.baseUrl }));
    const registry = new ToolRegistry();
    const { discovery } = makeDiscovery(repo, registry);
    await discovery.discoverAndCache('s1');
    await repo.update('s1', { enabled: 0 }); // 禁用（声明仍在 snapshot，执行 fail-closed）

    const result = await callRegistered(registry, 't_alpha');
    expect(result.status).toBe('failed');
    expect(result.error?.code).toBe('mcp_error');
  });

  it('handler 时 server 已删除 → mcp_error（点 7，不暴露 tool_not_found）', async () => {
    const m = await startMock();
    const repo = new FakeServerRepo();
    repo.seed(makeServer({ id: 's1', name: 's1', url: m.baseUrl }));
    const registry = new ToolRegistry();
    const { discovery } = makeDiscovery(repo, registry);
    await discovery.discoverAndCache('s1');
    repo.remove('s1'); // 模拟 s1 被硬删除（handler 执行期 findById 查不到）

    const result = await callRegistered(registry, 't_alpha');
    expect(result.status).toBe('failed');
    expect(result.error?.code).toBe('mcp_error');
  });

  it('handler auth_token 解密失败 → mcp_error（fail-closed）', async () => {
    const m = await startMock();
    const repo = new FakeServerRepo();
    // authType='none' 时 discovery 不调用 secretService（注册成功）；随后改为 bearer，handler 执行期解密失败。
    repo.seed(makeServer({ id: 's1', name: 's1', url: m.baseUrl, authType: 'none' }));
    const registry = new ToolRegistry();
    const client = new McpClientService();
    const discovery = new MCPToolDiscoveryService({
      serverRepo: repo,
      secretService: {
        getDecryptedAuthToken: async () => {
          throw new Error('decrypt failed');
        },
      },
      registry,
      client,
    });
    await discovery.discoverAndCache('s1');
    expect(registry.resolve('t_alpha')).toBeDefined();
    await repo.update('s1', { authType: 'bearer', authTokenRef: 'mcp:sk_s1' });

    const result = await callRegistered(registry, 't_alpha');
    expect(result.status).toBe('failed');
    expect(result.error?.code).toBe('mcp_error');
  });

  it('handler tools/call 超时 → mcp_error', async () => {
    const m = await startMock({ callFault: 'timeout' }); // tools/call 不响应（无全局 delayMs，避免拖慢 tools/list）
    const repo = new FakeServerRepo();
    repo.seed(makeServer({ id: 's1', name: 's1', url: m.baseUrl }));
    const registry = new ToolRegistry();
    const client = new McpClientService({ timeoutMs: 300 });
    const discovery = new MCPToolDiscoveryService({ serverRepo: repo, secretService: { getDecryptedAuthToken: async () => undefined }, registry, client });
    await discovery.discoverAndCache('s1');

    const result = await callRegistered(registry, 't_alpha');
    expect(result.status).toBe('failed');
    expect(result.error?.code).toBe('mcp_error');
  });
});
