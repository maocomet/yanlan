import type { RuntimeToolDeclaration } from '../runtime/types.js';
import type { AgentMCPLinkRepository } from '../repository/agent-mcp-link.js';
import type { MCPServerRepository } from '../repository/mcp-server.js';
import type { SearchProviderConfigRepository } from '../repository/search-provider-config.js';
import { LIST_AVATAR_GALLERY_DECLARATION, SET_MY_AVATAR_DECLARATION } from './avatar-tools.js';
import { BUILTIN_RESERVED_TOOL_NAMES, WEB_SEARCH_TOOL_DECLARATION } from './web-search.js';

/**
 * 6.0 Agent Tool 集解析（6-2）：`resolveAgentTools(agentId)` → `RuntimeToolDeclaration[]`。
 *
 * 语义（§0.2 硬约束 6-2 + §12 #4/#5/#6 产品决策）：
 * - **Agent 工具集 = 权限边界**：内置工具（avatar——7.2 无条件注入，§16 §12 ⑤；
 *   web_search——6.3 默认开，存在 enabled search_provider_config 时对所有 Agent 注入，人工确认）
 *   + 启用的 `agent_mcp_link` → `mcp_server.cached_tools`；
 * - **创建即快照**：本函数在 Generation 创建时调用一次，声明冻结进 `runtime_snapshot.tools`，
 *   创建后 MCP cached_tools / 搜索配置变化**下代生效**（本代不变）；
 * - **声明与实现分离**（§13 #1）：这里只产出模型可见的**声明**；执行时的 handler
 *   由 ToolRegistry 按 tool_name **执行时**解析（6.2 / 6.3 注册 web_search，6.5 注册 MCP，7.2 注册 avatar 工具）。
 */

export interface AgentToolSetResolverDeps {
  mcpLinkRepo: Pick<AgentMCPLinkRepository, 'listEnabledServerIds'>;
  mcpServerRepo: Pick<MCPServerRepository, 'findById' | 'listEnabled'>;
  /**
   * 6.3：搜索配置仓储（`listEnabled`）——存在 enabled 配置时注入内置 web_search 声明（§12 #4 默认开）。
   * 缺省未提供 → 不注入（6.0 语义不变）。
   */
  searchConfigRepo?: Pick<SearchProviderConfigRepository, 'listEnabled'>;
}

/**
 * 归一化任意结构 → RuntimeToolDeclaration（防御：缺 name / 非对象 → undefined）。
 * 兼容 `mcp_server.cached_tools` 中可能出现的两种形态：OpenAI 式 `{ name, description, parameters }`
 * 或 MCP JSON Schema 式 `{ name, description, inputSchema }`（后者映射到 `parameters`）。
 */
export function toRuntimeToolDeclaration(raw: unknown): RuntimeToolDeclaration | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const o = raw as {
    name?: unknown;
    description?: unknown;
    parameters?: unknown;
    inputSchema?: unknown;
    read_only_hint?: unknown;
  };
  if (typeof o.name !== 'string' || o.name === '') return undefined;
  const decl: RuntimeToolDeclaration = { name: o.name };
  if (typeof o.description === 'string') decl.description = o.description;
  const params = o.parameters ?? o.inputSchema;
  if (params !== undefined) decl.parameters = params;
  // 8.0（8-3，只标注不门禁）：cached_tools 中保存的 read_only_hint 原样保留。
  if (typeof o.read_only_hint === 'boolean') decl.read_only_hint = o.read_only_hint;
  return decl;
}

/**
 * 从 `mcp_server.cached_tools`（jsonb）提取声明列表。
 * 兼容形态：`RuntimeToolDeclaration[]` / `{ tools: RuntimeToolDeclaration[] }` /
 * `{ tools: [{ name, description, inputSchema }] }` / 6.5 缓存 `{ tools, fetched_at, version }`；
 * 无/空/非法 → []。
 * 6.5：传入 `mcpServerId` 时为 MCP 工具声明附加内部元数据 `tool_kind:'mcp'` + `mcp_server_id`
 * （冻结进 `runtime_snapshot.tools`，runToolRound 据此填充 tool 事件归属）；不传（内置/web_search 或
 * 旧调用）→ 不加元数据。
 */
export function extractCachedTools(cachedTools: unknown, mcpServerId?: string): RuntimeToolDeclaration[] {
  if (cachedTools === undefined || cachedTools === null) return [];
  const raw = cachedTools as unknown;
  let items: unknown[];
  if (Array.isArray(raw)) {
    items = raw;
  } else if (typeof raw === 'object') {
    const tools = (raw as { tools?: unknown }).tools;
    items = Array.isArray(tools) ? tools : [];
  } else {
    return [];
  }
  const out: RuntimeToolDeclaration[] = [];
  for (const it of items) {
    const decl = toRuntimeToolDeclaration(it);
    if (decl !== undefined) {
      if (mcpServerId !== undefined) {
        decl.tool_kind = 'mcp';
        decl.mcp_server_id = mcpServerId;
      }
      out.push(decl);
    }
  }
  return out;
}

/**
 * 6.5 全局同名工具冲突集（确认 2 跨 Server fail-closed + **B1 Review 修复：内置保留名**）：
 * 对**全部 enabled** `mcp_server` 的 `cached_tools` 统计 tool_name 出现次数，以下两类名字视为
 * 冲突，**从 snapshot.tools / Registry 可调用集合双端排除**（Agent 工具集解析与 discovery registry
 * 同步共用同一规则，保证声明与可调用集一致）：
 * - 出现 ≥2 次（跨 MCP Server 同名）；
 * - 命中**内置保留名**（`BUILTIN_RESERVED_TOOL_NAMES`，如 web_search）——MCP 不得占用内置名。
 */
export function computeConflictedToolNames(enabledServers: ReadonlyArray<{ cachedTools: unknown }>): Set<string> {
  const counts = new Map<string, number>();
  for (const server of enabledServers) {
    for (const decl of extractCachedTools(server.cachedTools)) {
      counts.set(decl.name, (counts.get(decl.name) ?? 0) + 1);
    }
  }
  const conflicted = new Set<string>();
  for (const [name, n] of counts) {
    if (n > 1 || isReservedBuiltinName(name)) conflicted.add(name);
  }
  return conflicted;
}

/** 6.5 B1：是否内置保留工具名（MCP 声明 / handler 一律排除）。 */
export function isReservedBuiltinName(name: string): boolean {
  return BUILTIN_RESERVED_TOOL_NAMES.includes(name) || (name.startsWith('artifact_')||name.startsWith('toolbox_')||name.startsWith('skill_') || name.startsWith('reading_')||name.startsWith('maintenance_')||name.startsWith('wakeup_')) || name.startsWith('memory_') || name.startsWith('social_');
}

/**
 * 解析 Agent 工具集声明（6-2）。内置工具：avatar 无条件注入（7.2 §16 §12 ⑤）+ web_search
 * （6.3 存在 enabled 配置时注入）；
 * MCP 工具来自启用的 `agent_mcp_link` → `mcp_server.cached_tools`，并做三层过滤：
 * - `agent_mcp_link.enabled=1`（Agent 绑定开关）；
 * - `mcp_server.enabled=1`（服务器级撤销门禁，fail-closed 于工具集之外）；
 * - **6.5 全局同名冲突（确认 2）**：对全部 enabled server 统计 tool_name，出现 ≥2 次的名字
 *   从本 Agent 工具集排除（fail-closed；与 discovery registry 同步同规则）。
 * link 指向已删除 server（理论上 FK cascade 已清 link）→ 防御性跳过。
 */
export async function resolveAgentTools(agentId: string, deps: AgentToolSetResolverDeps): Promise<RuntimeToolDeclaration[]> {
  // 7.2（§16 确认 §12 ⑤）：avatar 工具声明**无条件注入**所有 Agent 工具集（v0.1 单用户简化，不引入
  // per-agent 配置门禁）；声明冻结进 runtime_snapshot.tools（6-2 创建即固定），实现执行时按名解析。
  const out: RuntimeToolDeclaration[] = [LIST_AVATAR_GALLERY_DECLARATION, SET_MY_AVATAR_DECLARATION];
  // 6.3 内置工具：web_search —— 存在 enabled search_provider_config 时对所有 Agent 注入（§12 #4 默认开，人工确认）。
  // 不引入 per-agent 权限（人工确认 2：当前无 per-agent permission；config.enabled 即全局门禁）。
  if (deps.searchConfigRepo !== undefined) {
    const enabled = await deps.searchConfigRepo.listEnabled();
    if (enabled.length > 0) out.push(WEB_SEARCH_TOOL_DECLARATION);
  }

  // 6.5：一次拉取全部 enabled server，计算全局同名冲突集（声明端与 registry 端同规则）。
  const enabledServers = await deps.mcpServerRepo.listEnabled();
  const conflicted = computeConflictedToolNames(enabledServers);

  const serverIds = await deps.mcpLinkRepo.listEnabledServerIds(agentId);
  for (const serverId of serverIds) {
    const server = enabledServers.find((s) => s.id === serverId);
    if (server === undefined) continue; // 防御：link 指向已删除/已停用 server（跳过不 fail-closed）
    const decls = extractCachedTools(server.cachedTools, server.id).filter((d) => !conflicted.has(d.name));
    out.push(...decls);
  }
  // 6.5 B1：防御性按 name 去重（冲突/保留名排除已保证唯一；双保险确保 Provider wire 无同名 declaration）。
  const seen = new Set<string>();
  const unique: RuntimeToolDeclaration[] = [];
  for (const d of out) {
    if (seen.has(d.name)) continue;
    seen.add(d.name);
    unique.push(d);
  }
  return unique;
}
