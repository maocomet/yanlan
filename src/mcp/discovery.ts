import { createHash } from 'node:crypto';
import { AppError } from '../errors/AppError.js';
import type { MCPServerRepository, MCPServerRow } from '../repository/mcp-server.js';
import type { RuntimeToolDeclaration } from '../runtime/types.js';
import { redactSecretText } from '../secret/redact.js';
import type { ToolRegistry } from '../tools/registry.js';
import { extractCachedTools, isReservedBuiltinName } from '../tools/tool-set.js';
import type { ToolHandler, ToolResult } from '../tools/types.js';
import { ToolApprovalError } from '../mcp-bridge/avatar-approval.js';
import {
  McpClientService,
  McpError,
  MCP_PROTOCOL_VERSION,
  type McpCallResult,
  type McpToolDefinition,
} from './client.js';
import { parseMcpElicitation, type McpElicitationApprovalService } from './elicitation.js';
import type { McpServerSecretService } from './server-secret.js';
import type { McpDiscoveryResult, McpHydrationResult } from './types.js';

const MAX_ELICITATION_ROUNDS = 3;

/**
 * 6.5 MCP Tool 发现与统一映射服务（顺序书 §6.5 执行面）。
 *
 * 职责：
 * - **发现与缓存**：`discoverAndCache(serverId)` → McpClientService.listTools（cursor 分页）
 *   → 归一化 RuntimeToolDeclaration → 持久化 `mcp_server.cached_tools`
 *   （`{ tools, fetched_at, version }` jsonb，零 schema 变更）+ 同步 ToolRegistry；
 * - **原子替换 / 失败保留旧缓存**（点 6）：刷新成功才替换 cached_tools + registry 映射；
 *   失败保留上一版 cached_tools、标记 status=error，绝不先清缓存；
 * - **同名冲突 fail-closed**（点 2）：跨 enabled server 同名工具**双端排除**（snapshot.tools 由
 *   tool-set `computeConflictedToolNames` 排除；Registry 由本服务 `reconcile` 排除），记录内部 warn；
 * - **启动水合**（点 8）：`hydrateFromCache()` 从 enabled server 的 cached_tools 恢复 handler，
 *   **不做真实出站 discovery**；
 * - **生命周期**（点 7）：disabled → handler 保留但执行 fail-closed（mcp_error）；deleted →
 *   unregisterServer（快照冻结声明仍执行 → executor 归属校验 / kind-aware not-found 归一化为 mcp_error，
 *   不暴露 tool_not_found）。
 *
 * 边界：本层只做 MCP 领域编排（fetch + 缓存 + registry 映射）；tool_call 行生命周期 / SSE 事件
 * 归 6.1 lifecycle sink；不触碰 Runtime abstraction / SSE 核心 / SecretStore / retry / Provider adapter。
 */

/** pino 兼容 logger 子集（`warn(obj, msg)` / `warn(msg)` 均可）。 */
export interface McpDiscoveryLogger {
  info?: (objOrMsg: unknown, msg?: string) => void;
  warn?: (objOrMsg: unknown, msg?: string) => void;
  error?: (objOrMsg: unknown, msg?: string) => void;
}

export interface MCPToolDiscoveryDeps {
  /** 仅需 findById / update / listEnabled（Pick 便于单元测试注入 fake）。 */
  serverRepo: Pick<MCPServerRepository, 'findById' | 'update' | 'listEnabled'>;
  /** 仅需 getDecryptedAuthToken（Pick 便于单元测试注入 fake）。 */
  secretService: Pick<McpServerSecretService, 'getDecryptedAuthToken' | 'refreshOAuthAccessToken'>;
  registry: ToolRegistry;
  client: McpClientService;
  log?: McpDiscoveryLogger;
  /** 真实 OB 专属策略：匹配 server+origin 后只缓存严格 schema 的 breath_search。 */
  memoryRecallPolicy?: { serverName: string; origin: string };
  /** 2026-07-28 stateless MRTR form elicitation interactive approval owner. */
  elicitationApprovals?: McpElicitationApprovalService;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function schemaAllowsType(value: unknown, expected: 'string' | 'integer'): boolean {
  const schema = record(value);
  if (schema === undefined) return false;
  if (schema.type === expected) return true;
  return Array.isArray(schema.anyOf) && schema.anyOf.some((candidate) => record(candidate)?.type === expected);
}

function isVerifiedBreathSearch(tool: McpToolDefinition): boolean {
  if (tool.name !== 'breath_search') return false;
  const schema = record(tool.inputSchema);
  const properties = record(schema?.properties);
  const required = schema?.required;
  return schema?.type === 'object' &&
    Array.isArray(required) && required.length === 1 && required[0] === 'query' &&
    schemaAllowsType(properties?.query, 'string') &&
    schemaAllowsType(properties?.max_results, 'integer');
}

export class MCPToolDiscoveryService {
  /** serverId → 该 server 当前声明的 tool name（含冲突名，供声称登记）。 */
  private readonly serverToolNames = new Map<string, string[]>();
  /** serverId → 最新声明（内存镜像；registry 注册 / 冲突自愈重算用）。 */
  private readonly serverDeclarations = new Map<string, RuntimeToolDeclaration[]>();
  /** toolName → 声称它的 enabled server id 集合。 */
  private readonly claimants = new Map<string, Set<string>>();
  /** toolName → 当前可调用（Registry 已注册）的 server id。 */
  private readonly callable = new Map<string, string>();

  constructor(private readonly deps: MCPToolDiscoveryDeps) {}

  // ── 发现 / 刷新 ────────────────────────────────────────────────

  /**
   * 发现并缓存工具（刷新）：`tools/list` 分页 → 归一化 → 持久化 cached_tools + 同步 Registry。
   * - enabled=0 → fail-closed 抛 invalid_state（不发起连接）；
   * - 成功 → 原子替换 cached_tools + Registry 映射；失败 → 保留上一版缓存、status=error、返回 error；
   * - 网络/协议错误经 redactSecretText 脱敏（不泄漏 token）。
   */
  async discoverAndCache(serverId: string): Promise<McpDiscoveryResult> {
    const server = await this.deps.serverRepo.findById(serverId);
    if (server === undefined) {
      throw new AppError('not_found', { message: `mcp_server not found: ${serverId}` });
    }
    if (server.enabled !== 1) {
      throw new AppError('invalid_state', {
        message: 'MCP server 已禁用（fail-closed，不发起工具发现）',
        userMessage: 'MCP Server 已停用，需先启用才能发现工具',
      });
    }
    let authToken: string | undefined;
    const endpoint = { id: serverId, url: server.url };
    this.deps.client.clearSession(serverId);
    try {
    if (server.authType !== 'none') {
      try {
        authToken = await this.deps.secretService.getDecryptedAuthToken(server);
      } catch {
        throw new AppError('provider_unconfigured', { message: '存储的 MCP auth_token 解密失败（fail-closed）' });
      }
    }
      let tools: McpToolDefinition[];
      try {
        tools = await this.deps.client.listTools(endpoint, authToken);
      } catch (error) {
        if (server.authType !== 'oauth' || !(error instanceof McpError) || ![401, 403].includes(error.status ?? 0)) {
          throw error;
        }
        this.deps.client.clearSession(serverId);
        authToken = await this.deps.secretService.refreshOAuthAccessToken(server);
        tools = await this.deps.client.listTools(endpoint, authToken);
      }
      const selected = this.applyMemoryRecallPolicy(server, tools);
      const plain = selected.map((t) => this.toPlainDeclaration(t));
      const withMeta = plain.map((d) => ({ ...d, tool_kind: 'mcp' as const, mcp_server_id: serverId }));
      const fetchedAt = new Date().toISOString();
      const version = this.deps.client.getProtocolVersion(serverId) ?? MCP_PROTOCOL_VERSION;
      const cache = { tools: plain, fetched_at: fetchedAt, version };
      // 先持久化（cached_tools 为 DB 事实源），再同步内存 registry（失败仅 warn，重启水合自愈）。
      await this.deps.serverRepo.update(serverId, { cachedTools: cache, status: 'connected' });
      try {
        this.syncServerTools(serverId, withMeta);
      } catch (syncErr) {
        this.deps.log?.warn?.(
          { serverId, err: syncErr instanceof Error ? syncErr.message : String(syncErr) },
          'MCP Registry 同步失败（DB 已缓存，重启水合自愈）',
        );
      }
      return { status: 'connected', toolCount: plain.length, fetchedAt, version };
    } catch (err) {
      // 点 6：刷新失败保留上一版 cached_tools（不先清缓存）；标记 status error。
      await this.deps.serverRepo.update(serverId, { status: 'error' }).catch(() => undefined);
      const detail = err instanceof Error ? redactSecretText(err.message) : 'MCP 工具发现失败';
      this.deps.log?.warn?.({ serverId, detail }, 'MCP tools/list 刷新失败，保留上一版 cached_tools');
      return { status: 'error', toolCount: -1, detail };
    }
  }

  private applyMemoryRecallPolicy(
    server: MCPServerRow,
    tools: McpToolDefinition[],
  ): McpToolDefinition[] {
    const policy = this.deps.memoryRecallPolicy;
    if (policy === undefined || server.name !== policy.serverName) return tools;
    let origin: string;
    try { origin = new URL(server.url).origin; } catch { origin = ''; }
    if (server.authType !== 'oauth' || origin !== policy.origin) {
      throw new AppError('provider_unconfigured', { message: 'memory recall MCP server 不满足 OAuth/origin 策略' });
    }
    const matches = tools.filter((tool) => tool.name === 'breath_search');
    if (matches.length !== 1 || !isVerifiedBreathSearch(matches[0]!)) {
      throw new AppError('provider_unconfigured', { message: 'breath_search schema 不满足只读召回契约' });
    }
    const tool = matches[0]!;
    return [{ ...tool, annotations: { ...record(tool.annotations), readOnlyHint: true } }];
  }

  // ── 生命周期（禁用 / 删除） ─────────────────────────────────────

  /** server 停用 / 删除：从 Registry 可调用集合移除其工具（DB cached_tools 保留，启用时重发现覆盖）。 */
  unregisterServer(serverId: string): void {
    this.unregisterTools(serverId);
  }

  // ── 启动水合（点 8） ────────────────────────────────────────────

  /**
   * 启动水合：从全部 enabled `mcp_server.cached_tools` 恢复 MCP handler 到 ToolRegistry。
   * **不做真实出站 discovery**（不 initialize / tools/list）；声明与实现按 name 执行时解析。
   * 同名冲突在同一 reconcile 中 fail-closed 排除。
   */
  async hydrateFromCache(): Promise<McpHydrationResult> {
    const servers = await this.deps.serverRepo.listEnabled();
    let toolsSeen = 0;
    for (const server of servers) {
      if (server.cachedTools === undefined || server.cachedTools === null) continue;
      const declarations = extractCachedTools(server.cachedTools, server.id);
      if (declarations.length === 0) continue;
      toolsSeen += declarations.length;
      this.syncServerTools(server.id, declarations);
    }
    return { servers: servers.length, toolsSeen };
  }

  // ── Registry 同步 / 冲突 fail-closed ────────────────────────────

  /** 归一化单条 MCP 工具 → 纯声明（cached_tools 存储形态；元数据由 extractCachedTools 读取时附加）。 */
  private toPlainDeclaration(t: McpToolDefinition): RuntimeToolDeclaration {
    const decl: RuntimeToolDeclaration = { name: t.name };
    if (typeof t.description === 'string') decl.description = t.description;
    if (t.inputSchema !== undefined) decl.parameters = t.inputSchema;
    // 8.0（8-3，只标注不门禁）：MCP annotations.readOnlyHint → 声明级只读标注。
    const readOnlyHint = this.readOnlyHintOf(t);
    if (readOnlyHint !== undefined) decl.read_only_hint = readOnlyHint;
    return decl;
  }

  /** 提取 MCP `annotations.readOnlyHint`（仅接受 boolean；非对象 / 非 boolean → undefined）。 */
  private readOnlyHintOf(t: McpToolDefinition): boolean | undefined {
    if (t.annotations === undefined || t.annotations === null || typeof t.annotations !== 'object') {
      return undefined;
    }
    const hint = (t.annotations as { readOnlyHint?: unknown }).readOnlyHint;
    return typeof hint === 'boolean' ? hint : undefined;
  }

  /** 登记某 server 的声明到声称表并重算可调用集（幂等；refresh / 水合共用）。 */
  private syncServerTools(serverId: string, declarations: RuntimeToolDeclaration[]): void {
    const oldNames = this.serverToolNames.get(serverId) ?? [];
    for (const name of oldNames) this.removeClaim(serverId, name);
    const names = declarations.map((d) => d.name);
    this.serverToolNames.set(serverId, names);
    this.serverDeclarations.set(serverId, declarations);
    for (const name of names) this.addClaim(serverId, name);
    this.reconcile();
  }

  /** server 停用/删除：移除其全部声称并重算可调用集。 */
  private unregisterTools(serverId: string): void {
    const oldNames = this.serverToolNames.get(serverId) ?? [];
    for (const name of oldNames) this.removeClaim(serverId, name);
    this.serverToolNames.delete(serverId);
    this.serverDeclarations.delete(serverId);
    this.deps.client.disposeServer(serverId);
    this.reconcile();
  }

  private addClaim(serverId: string, name: string): void {
    if (!this.claimants.has(name)) this.claimants.set(name, new Set());
    this.claimants.get(name)!.add(serverId);
  }

  private removeClaim(serverId: string, name: string): void {
    const set = this.claimants.get(name);
    if (set === undefined) return;
    set.delete(serverId);
    if (set.size === 0) this.claimants.delete(name);
  }

  /**
   * 重算 Registry 可调用集（点 2 fail-closed + 自愈）：
   * - 可调用 = toolName 恰好被 1 个 server 声称，且未被内置工具占用（builtin wins）；
   * - 冲突（≥2 声称）→ 双端排除：registry 注销 + 声明端由 tool-set 同规则排除；
   * - 某 server 移除后若冲突名只剩 1 声称 → 自动恢复可调用（自愈）；
   * - 状态变化记内部 warn。
   */
  private reconcile(): void {
    const next = new Map<string, string>();
    for (const [name, claimants] of this.claimants) {
      if (claimants.size !== 1) continue;
      const sid = claimants.values().next().value;
      if (sid === undefined) continue; // 防御：size=1 必有值（noUncheckedIndexedAccess）
      // 6.5 B1：内置保留名（web_search）——MCP handler 一律不注册，builtin 保留，内部 warn。
      if (isReservedBuiltinName(name)) {
        this.deps.log?.warn?.(
          { toolName: name, serverId: sid },
          'MCP tool 与内置工具重名（保留名），MCP 版本不注册（builtin 保留）',
        );
        continue;
      }
      const existing = this.deps.registry.resolve(name);
      if (existing !== undefined && existing.kind !== 'mcp') continue; // 内置工具名占用 → MCP 同名排除
      next.set(name, sid);
    }

    for (const [name, sid] of this.callable) {
      if (!next.has(name) || next.get(name) !== sid) {
        this.deps.registry.unregister(name);
        this.callable.delete(name);
        this.deps.log?.warn?.(
          { toolName: name, serverId: sid },
          'MCP tool 从可调用集合移除（server 停用/删除/同名冲突）',
        );
      }
    }
    for (const [name, sid] of next) {
      if (this.callable.has(name)) continue;
      const decl = this.serverDeclarations.get(sid)?.find((d) => d.name === name);
      if (decl === undefined) continue;
      this.deps.registry.registerMCP(name, sid, this.createHandler(sid));
      this.callable.set(name, sid);
    }
    for (const [name, claimants] of this.claimants) {
      if (claimants.size > 1 && !this.callable.has(name)) {
        this.deps.log?.warn?.(
          { toolName: name, serverIds: [...claimants] },
          'MCP 跨 Server 同名工具冲突，全部排除（fail-closed）',
        );
      }
    }
  }

  // ── MCP 工具 handler（tools/call 执行） ─────────────────────────

  /**
   * 创建 MCP 工具 handler（注册为 `tool_kind='mcp'` + `mcp_server_id=serverId`）：
   * - **fail-closed（点 7）**：server 已删除 / 已禁用 / token 解密失败 → 工具级 `mcp_error`（不终结 Generation）；
   * - `tools/call` 经 McpClientService（session + 404 重试一次）执行，`ctx.signal` 贯通 abort；
   * - **isError=true（点 4）**→ failed + `mcp_error`，但**保留经脱敏的 MCP error content** 回灌模型
   *   （不返回空泛错误码）；
   * - 网络 / 协议错误 message 经 redactSecretText 脱敏（不泄漏 token）。
   */
  private createHandler(serverId: string): ToolHandler {
    return async (req, ctx): Promise<ToolResult> => {
      const server = await this.deps.serverRepo.findById(serverId);
      if (server === undefined) {
        return { status: 'failed', error: { code: 'mcp_error', message: `MCP server 已删除: ${serverId}` } };
      }
      if (server.enabled !== 1) {
        return { status: 'failed', error: { code: 'mcp_error', message: 'MCP server 已禁用（fail-closed）' } };
      }
      let authToken: string | undefined;
      if (server.authType !== 'none') {
        try {
          authToken = await this.deps.secretService.getDecryptedAuthToken(server);
        } catch {
          return { status: 'failed', error: { code: 'mcp_error', message: 'MCP auth_token 解密失败（fail-closed）' } };
        }
      }
      const endpoint = { id: serverId, url: server.url };
      const supportsElicitation = Boolean(this.deps.elicitationApprovals && ctx.generationId && ctx.interactive !== false);
      try {
        let result: McpCallResult;
        try {
          result = await this.deps.client.callTool(endpoint, authToken, req.toolName, req.arguments, ctx.signal, { supportsElicitation });
        } catch (error) {
          if (server.authType !== 'oauth' || !(error instanceof McpError) || ![401, 403].includes(error.status ?? 0)) {
            throw error;
          }
          this.deps.client.clearSession(serverId);
          authToken = await this.deps.secretService.refreshOAuthAccessToken(server);
          result = await this.deps.client.callTool(endpoint, authToken, req.toolName, req.arguments, ctx.signal, { supportsElicitation });
        }

        const argumentsHash = createHash('sha256')
          .update(JSON.stringify({ serverId, toolName: req.toolName, arguments: req.arguments ?? null }))
          .digest('hex');

        for (let round = 0; round < MAX_ELICITATION_ROUNDS && result.resultType === 'input_required'; round += 1) {
          if (!this.deps.elicitationApprovals || !ctx.generationId || ctx.interactive === false) {
            return {
              status: 'failed',
              error: { code: 'mcp_error', message: '此 MCP 工具需要用户实时确认，当前执行环境不支持交互审批，已安全拒绝' },
            };
          }
          const parsed = parseMcpElicitation(
            result as Record<string, unknown>,
            server.url,
            server.name,
            req.toolName,
            this.deps.client.getServerInfo(serverId),
          );
          if (!parsed.ok) {
            return {
              status: 'failed',
              error: { code: 'mcp_error', message: `MCP 审批表单不受支持或校验失败（${parsed.reason}），已安全拒绝` },
            };
          }
          const pause = ctx.pauseTimeout ?? (<T>(fn: () => Promise<T>): Promise<T> => fn());
          let decision;
          try {
            decision = await pause(() =>
              this.deps.elicitationApprovals!.requestApproval({
                generationId: ctx.generationId!,
                conversationId: ctx.conversationId,
                agentId: ctx.agentId ?? '',
                serverId,
                toolCallId: ctx.toolCallId,
                argumentsHash,
                parsed: parsed.value,
                signal: ctx.signal,
              }),
            );
          } catch (err) {
            // Best-effort cancel to server with bounded 4s timeout (does not block return on failure).
            await this.deps.client.callTool(
              endpoint,
              authToken,
              req.toolName,
              req.arguments,
              AbortSignal.timeout(4000),
              {
                supportsElicitation: true,
                requestState: parsed.value.requestState,
                inputResponses: { [parsed.value.requestKey]: { action: 'cancel' } },
              },
            ).catch(() => undefined);
            const expired = err instanceof ToolApprovalError && err.code === 'approval_expired';
            return {
              status: 'failed',
              error: {
                code: 'mcp_error',
                message: expired ? '用户操作确认已超时，已安全取消本次工具执行' : '用户已取消或中断本次操作确认',
              },
            };
          }

          // Refresh token if needed right before replay (in case user took >50s and token rotated/expired).
          if (server.authType === 'oauth') {
            try { authToken = await this.deps.secretService.getDecryptedAuthToken(server); } catch { /* keep prior */ }
          }
          result = await this.deps.client.callTool(endpoint, authToken, req.toolName, req.arguments, ctx.signal, {
            supportsElicitation: true,
            requestState: parsed.value.requestState,
            inputResponses: { [parsed.value.requestKey]: decision },
          });
        }

        if (result.resultType === 'input_required') {
          return {
            status: 'failed',
            error: { code: 'mcp_error', message: 'MCP 交互确认轮次超过上限，已安全中止（未返回半完成确认给模型）' },
          };
        }

        if (result.isError === true) {
          const content = this.extractTextContent(result);
          return {
            status: 'failed',
            error: {
              code: 'mcp_error',
              message: content !== '' ? content : 'MCP 工具返回错误（无错误内容）',
            },
          };
        }
        return { status: 'completed', result };
      } catch (err) {
        const message = err instanceof McpError ? err.message : 'MCP 工具调用失败';
        return { status: 'failed', error: { code: 'mcp_error', message: redactSecretText(message) } };
      }
    };
  }

  /** 提取 MCP content 数组的文本（isError 错误内容回灌用；无则空串）。 */
  private extractTextContent(result: McpCallResult): string {
    if (!Array.isArray(result.content)) return '';
    return result.content
      .filter((c): c is { text?: unknown } => typeof c === 'object' && c !== null)
      .map((c) => (typeof c.text === 'string' ? c.text : ''))
      .join('\n')
      .trim();
  }
}
