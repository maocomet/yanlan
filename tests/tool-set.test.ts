/**
 * 6.0 Agent Tool 集解析专项测试（6-2）+ 6.3 web_search 注入 + 7.2 avatar 无条件注入：
 * 内置 avatar 声明（7.2 §16 §12 ⑤：**无条件注入**所有 Agent 工具集，前缀固定）+ 内置 web_search
 * （6.3 默认开：存在 enabled search_provider_config 时对所有 Agent 注入）+ 启用
 * agent_mcp_link → mcp_server.cached_tools。
 *
 * 覆盖：
 *  A. 无启用 link / 无条件内置 → 仅 avatar 声明
 *  B. 启用 link → cached_tools 解析为 RuntimeToolDeclaration[]（avatar 前缀）
 *  C. agent_mcp_link.enabled=0 → 过滤（listEnabledServerIds 只返回启用 id）
 *  D. mcp_server.enabled=0 → 服务器级撤销门禁（fail-closed 于工具集之外）
 *  E. link 指向已删除 server → 防御性跳过（不炸）
 *  F. 不同 Agent 不同工具集
 *  G. cached_tools 兼容三种形态（数组 / {tools} / inputSchema 归一化）
 *  H. toRuntimeToolDeclaration：非法输入 → undefined
 *  I. 6.3 web_search：存在 enabled 搜索配置 → 注入声明（默认开）；无 / disabled / 未装配 repo → 不注入；
 *     web_search 与 avatar / MCP 工具并存（avatar 在前）。
 *  K. 7.2 avatar：无条件注入（无配置 / 无 MCP 也有 avatar 声明）；7-8 保留名（MCP 不得占用 avatar 名）。
 *
 * 纯本地，fake repo 注入。
 */
import { describe, expect, it } from 'vitest';
import type { MCPServerRow, SearchProviderConfigRow } from '../src/repository/index.js';
import {
  LIST_AVATAR_GALLERY_DECLARATION,
  resolveAgentTools,
  SET_MY_AVATAR_DECLARATION,
  toRuntimeToolDeclaration,
  WEB_SEARCH_TOOL_DECLARATION,
  type AgentToolSetResolverDeps,
} from '../src/tools/index.js';
import type { RuntimeToolDeclaration } from '../src/runtime/index.js';

/** 7.2 avatar 工具声明（无条件注入，固定前缀）。 */
const AVATAR_DECLS = [LIST_AVATAR_GALLERY_DECLARATION, SET_MY_AVATAR_DECLARATION];

/** 构造 SearchProviderConfigRow（6.3 web_search 注入测试用）。 */
function makeSearchConfig(
  overrides: Partial<SearchProviderConfigRow> & { id: string; name: string },
): SearchProviderConfigRow {
  return {
    id: overrides.id,
    provider: overrides.provider ?? 'tavily',
    name: overrides.name,
    apiKeyRef: overrides.apiKeyRef ?? `tavily:sk_${overrides.id}`,
    apiKeyCiphertext: overrides.apiKeyCiphertext ?? Buffer.from('cipher'),
    defaultMaxResults: overrides.defaultMaxResults ?? 5,
    status: overrides.status ?? 'untested',
    enabled: overrides.enabled ?? 1,
    createdAt: overrides.createdAt ?? new Date(),
    updatedAt: overrides.updatedAt ?? new Date(),
  };
}

function makeServer(overrides: Partial<MCPServerRow> & { id: string; name: string; url: string }): MCPServerRow {
  return {
    id: overrides.id,
    name: overrides.name,
    url: overrides.url,
    description: overrides.description ?? null,
    transport: overrides.transport ?? 'streamable-http',
    authType: overrides.authType ?? 'none',
    authTokenRef: overrides.authTokenRef ?? null,
    cachedTools: overrides.cachedTools ?? null,
    status: overrides.status ?? 'connected',
    enabled: overrides.enabled ?? 1,
    createdAt: overrides.createdAt ?? new Date(),
    updatedAt: overrides.updatedAt ?? new Date(),
  };
}

/** 构造假 repos：server 列表按 id 查；可注入 searchConfigRepo（6.3 web_search 注入）。 */
function makeDeps(
  servers: MCPServerRow[],
  opts: { searchConfigs?: SearchProviderConfigRow[] } = {},
): AgentToolSetResolverDeps {
  const deps: AgentToolSetResolverDeps = {
    mcpLinkRepo: {
      listEnabledServerIds: async (agentId: string): Promise<string[]> => {
        // 按 agent 前缀匹配 server id，模拟 agent_mcp_link（enabled 已由"启用 id"语义过滤）。
        return servers.filter((s) => s.id.startsWith(`${agentId}:`)).map((s) => s.id);
      },
    },
    mcpServerRepo: {
      findById: async (id: string): Promise<MCPServerRow | undefined> => servers.find((s) => s.id === id),
      // 6.5：全局同名冲突计算依赖全部 enabled server 的 cached_tools（与真实 MCPServerRepository.listEnabled 一致）。
      listEnabled: async (): Promise<MCPServerRow[]> => servers.filter((s) => s.enabled === 1),
    },
  };
  if (opts.searchConfigs !== undefined) {
    // 与真实 SearchProviderConfigRepository.listEnabled 一致：只返回 enabled=1
    deps.searchConfigRepo = {
      listEnabled: async (): Promise<SearchProviderConfigRow[]> => opts.searchConfigs!.filter((c) => c.enabled === 1),
    };
  }
  return deps;
}

describe('6.0 · resolveAgentTools', () => {
  it('A. 无启用 link / 无条件内置 → 仅 avatar 声明（7.2 无条件注入）', async () => {
    const deps = makeDeps([]);
    expect(await resolveAgentTools('agent_a', deps)).toEqual(AVATAR_DECLS);
  });

  it('B. 启用 link → cached_tools 解析为声明', async () => {
    const servers = [
      makeServer({
        id: 'agent_a:s1',
        name: 's1',
        url: 'http://mcp:1',
        cachedTools: [
          { name: 'read_memory', description: '读记忆', parameters: { type: 'object' } },
          { name: 'write_memory', description: '写记忆' },
        ],
      }),
    ];
    const decls = await resolveAgentTools('agent_a', makeDeps(servers));
    // 7.2：avatar 声明前缀 + 6.5 MCP 声明附加内部元数据 tool_kind='mcp' + mcp_server_id
    expect(decls).toEqual([
      ...AVATAR_DECLS,
      { name: 'read_memory', description: '读记忆', parameters: { type: 'object' }, tool_kind: 'mcp', mcp_server_id: 'agent_a:s1' },
      { name: 'write_memory', description: '写记忆', tool_kind: 'mcp', mcp_server_id: 'agent_a:s1' },
    ] satisfies RuntimeToolDeclaration[]);
  });

  it('C. agent_mcp_link 未绑定该 Agent → 工具不进工具集（不同 Agent 不同集）', async () => {
    const servers = [makeServer({ id: 'agent_b:s1', name: 's1', url: 'http://mcp:1', cachedTools: [{ name: 't1' }] })];
    // agent_a 无 link → 仅 avatar 声明；agent_b 有 link → 含 t1（附 MCP 元数据）
    const deps = makeDeps(servers);
    expect(await resolveAgentTools('agent_a', deps)).toEqual(AVATAR_DECLS);
    expect(await resolveAgentTools('agent_b', deps)).toEqual([
      ...AVATAR_DECLS,
      { name: 't1', tool_kind: 'mcp', mcp_server_id: 'agent_b:s1' },
    ]);
  });

  it('D. mcp_server.enabled=0 → 服务器级撤销门禁（工具不进工具集）', async () => {
    const servers = [
      makeServer({ id: 'agent_a:s1', name: 's1', url: 'http://mcp:1', enabled: 0, cachedTools: [{ name: 't1' }] }),
      makeServer({ id: 'agent_a:s2', name: 's2', url: 'http://mcp:2', enabled: 1, cachedTools: [{ name: 't2' }] }),
    ];
    const decls = await resolveAgentTools('agent_a', makeDeps(servers));
    expect(decls).toEqual([...AVATAR_DECLS, { name: 't2', tool_kind: 'mcp', mcp_server_id: 'agent_a:s2' }]);
  });

  it('E. link 指向已删除 server → 防御性跳过（不炸）', async () => {
    // listEnabledServerIds 返回 agent_a:s1，但 serverRepo.findById 查不到（模拟删除竞态）
    const servers: MCPServerRow[] = [];
    const deps = makeDeps(servers);
    // 手动注入一个孤儿 id
    const depsWithOrphan = {
      mcpLinkRepo: { listEnabledServerIds: async () => ['agent_a:ghost'] },
      mcpServerRepo: { findById: async () => undefined, listEnabled: async () => [] },
    };
    const decls = await resolveAgentTools('agent_a', depsWithOrphan);
    expect(decls).toEqual(AVATAR_DECLS); // avatar 无条件注入；孤儿 link 跳过
    void deps;
  });

  it('F. 不同 Agent 不同工具集', async () => {
    const servers = [
      makeServer({ id: 'agent_a:s1', name: 's1', url: 'http://mcp:1', cachedTools: [{ name: 'a_tool' }] }),
      makeServer({ id: 'agent_b:s1', name: 's1', url: 'http://mcp:1', cachedTools: [{ name: 'b_tool' }] }),
    ];
    const deps = makeDeps(servers);
    expect(await resolveAgentTools('agent_a', deps)).toEqual([
      ...AVATAR_DECLS,
      { name: 'a_tool', tool_kind: 'mcp', mcp_server_id: 'agent_a:s1' },
    ]);
    expect(await resolveAgentTools('agent_b', deps)).toEqual([
      ...AVATAR_DECLS,
      { name: 'b_tool', tool_kind: 'mcp', mcp_server_id: 'agent_b:s1' },
    ]);
  });

  it('G. cached_tools 兼容三种形态（数组 / {tools} / inputSchema 归一化）', async () => {
    const servers = [
      makeServer({ id: 'agent_a:s1', name: 's1', url: 'http://mcp:1', cachedTools: { tools: [{ name: 't_arr' }] } }),
      makeServer({
        id: 'agent_a:s2',
        name: 's2',
        url: 'http://mcp:2',
        cachedTools: [{ name: 't_raw', description: 'd', inputSchema: { type: 'object' } }],
      }),
      makeServer({ id: 'agent_a:s3', name: 's3', url: 'http://mcp:3', cachedTools: 'not-an-array' }),
    ];
    const decls = await resolveAgentTools('agent_a', makeDeps(servers));
    expect(decls).toContainEqual({ name: 't_arr', tool_kind: 'mcp', mcp_server_id: 'agent_a:s1' });
    expect(decls).toContainEqual({ name: 't_raw', description: 'd', parameters: { type: 'object' }, tool_kind: 'mcp', mcp_server_id: 'agent_a:s2' });
    // s3 非法形态 → 跳过；avatar 声明前缀
    expect(decls.length).toBe(4);
  });

  it('H. toRuntimeToolDeclaration：非法输入 → undefined', () => {
    expect(toRuntimeToolDeclaration(undefined)).toBeUndefined();
    expect(toRuntimeToolDeclaration(null)).toBeUndefined();
    expect(toRuntimeToolDeclaration('str')).toBeUndefined();
    expect(toRuntimeToolDeclaration({ name: '' })).toBeUndefined();
    expect(toRuntimeToolDeclaration({ name: 42 })).toBeUndefined();
    expect(toRuntimeToolDeclaration({ name: 'ok' })).toEqual({ name: 'ok' });
  });

  it('I1. 6.3 存在 enabled 搜索配置 → 对所有 Agent 注入 web_search 声明（默认开，无 per-agent 权限）', async () => {
    const deps = makeDeps([], {
      searchConfigs: [makeSearchConfig({ id: 'cfg1', name: 'A', enabled: 1 })],
    });
    expect(await resolveAgentTools('agent_a', deps)).toEqual([...AVATAR_DECLS, WEB_SEARCH_TOOL_DECLARATION]);
  });

  it('I2. 无 enabled 配置 / disabled → 不注入 web_search（avatar 仍无条件注入）', async () => {
    expect(await resolveAgentTools('agent_a', makeDeps([], { searchConfigs: [] }))).toEqual(AVATAR_DECLS);
    const disabled = makeDeps([], {
      searchConfigs: [makeSearchConfig({ id: 'c', name: 'A', enabled: 0 })],
    });
    expect(await resolveAgentTools('agent_a', disabled)).toEqual(AVATAR_DECLS);
  });

  it('I3. searchConfigRepo 未提供（6.0 兼容）→ 不注入 web_search（avatar 仍无条件注入）', async () => {
    expect(await resolveAgentTools('agent_a', makeDeps([]))).toEqual(AVATAR_DECLS);
  });

  it('I4. avatar + web_search 与 MCP 工具并存（avatar 在前）', async () => {
    const servers = [
      makeServer({ id: 'agent_a:s1', name: 's1', url: 'http://mcp:1', cachedTools: [{ name: 'read_memory' }] }),
    ];
    const deps = makeDeps(servers, { searchConfigs: [makeSearchConfig({ id: 'c', name: 'A' })] });
    const decls = await resolveAgentTools('agent_a', deps);
    expect(decls[0]).toEqual(LIST_AVATAR_GALLERY_DECLARATION);
    expect(decls[1]).toEqual(SET_MY_AVATAR_DECLARATION);
    expect(decls[2]).toEqual(WEB_SEARCH_TOOL_DECLARATION);
    expect(decls[3]).toEqual({ name: 'read_memory', tool_kind: 'mcp', mcp_server_id: 'agent_a:s1' });
  });

  it('J1. 6.5 同一助手绑定的同名工具 fail-closed：两个 enabled server 都暴露同名工具 → 均不暴露到工具集', async () => {
    const servers = [
      makeServer({ id: 'agent_a:s1', name: 's1', url: 'http://mcp:1', cachedTools: [{ name: 't_dup' }, { name: 'only_a' }] }),
      makeServer({ id: 'agent_a:s2', name: 's2', url: 'http://mcp:2', cachedTools: [{ name: 't_dup' }] }),
    ];
    const decls = await resolveAgentTools('agent_a', makeDeps(servers));
    // t_dup 冲突被排除；only_a 不受影响；avatar 前缀保留
    expect(decls.map((d) => d.name)).toEqual(['list_avatar_gallery', 'set_my_avatar', 'only_a']);
  });

  it('J2. 不同助手各绑定一个同名工具时，各自得到绑定的 server', async () => {
    const servers = [
      makeServer({ id: 'agent_a:s1', name: 's1', url: 'http://mcp:1', cachedTools: [{ name: 't_dup' }] }),
      makeServer({ id: 'agent_b:s2', name: 's2', url: 'http://mcp:2', cachedTools: [{ name: 't_dup' }] }),
    ];
    const decls = await resolveAgentTools('agent_a', makeDeps(servers));
    expect(decls.find(t => t.name === 't_dup')?.mcp_server_id).toBe('agent_a:s1');
    const other = await resolveAgentTools('agent_b', makeDeps(servers));
    expect(other.find(t => t.name === 't_dup')?.mcp_server_id).toBe('agent_b:s2');
  });

  it('J3. 6.5 B1 内置保留名：MCP server 暴露 web_search → MCP 声明不进工具集（builtin 保留）', async () => {
    // 无搜索配置（不注入内置 web_search）→ MCP web_search 因保留名被排除 → 仅 avatar 声明
    const servers = [
      makeServer({ id: 'agent_a:s1', name: 's1', url: 'http://mcp:1', cachedTools: [{ name: 'web_search' }] }),
    ];
    expect(await resolveAgentTools('agent_a', makeDeps(servers))).toEqual(AVATAR_DECLS);

    // 有搜索配置（注入内置 web_search）+ MCP 也暴露 web_search → avatar + 仅一个内置 web_search
    const deps2 = makeDeps(servers, { searchConfigs: [makeSearchConfig({ id: 'c', name: 'A' })] });
    const decls2 = await resolveAgentTools('agent_a', deps2);
    expect(decls2).toEqual([...AVATAR_DECLS, WEB_SEARCH_TOOL_DECLARATION]); // 无 MCP 副本、无同名重复
  });

  it('J4. 6.5 B1 内置保留名：MCP 与内置同名不影响其他 MCP 工具', async () => {
    const servers = [
      makeServer({ id: 'agent_a:s1', name: 's1', url: 'http://mcp:1', cachedTools: [{ name: 'web_search' }, { name: 'mem_read' }] }),
    ];
    const decls = await resolveAgentTools('agent_a', makeDeps(servers));
    expect(decls.map((d) => d.name)).toEqual(['list_avatar_gallery', 'set_my_avatar', 'mem_read']);
  });

  it('K1. 7.2 无条件注入 avatar：无 MCP / 无搜索配置 → avatar 声明固定前缀（覆盖 §16 §12 ⑤）', async () => {
    expect(await resolveAgentTools('agent_a', makeDeps([]))).toEqual(AVATAR_DECLS);
  });

  it('K2. 7-8 内置保留名：MCP server 暴露 list_avatar_gallery / set_my_avatar → MCP 声明不进工具集（builtin 保留）', async () => {
    const servers = [
      makeServer({
        id: 'agent_a:s1',
        name: 's1',
        url: 'http://mcp:1',
        cachedTools: [
          { name: 'list_avatar_gallery' },
          { name: 'set_my_avatar' },
          { name: 'other_mcp' },
        ],
      }),
    ];
    const decls = await resolveAgentTools('agent_a', makeDeps(servers));
    // avatar 工具名被保留 → MCP 同名排除；内置 avatar 声明仍在；other_mcp 不受影响
    expect(decls.map((d) => d.name)).toEqual(['list_avatar_gallery', 'set_my_avatar', 'other_mcp']);
  });
});
