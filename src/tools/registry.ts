import type { ToolHandler, ToolKind } from './types.js';

/**
 * 6.0 ToolRegistry：`tool_name → ToolHandler` 进程内存注册表（§13 #2 Codex 决策：
 * 内存 Registry + `agent_mcp_link` / 内置工具清单为事实源，不落库）。
 *
 * 语义：
 * - 注册支持 `builtin`（web_search 等）与 `mcp`（含 `mcpServerId` 归属）两类；
 * - 未注册 tool_name → `resolve` 返回 undefined，由统一 ToolExecutor 映射为明确
 *   `tool_not_found` 错误（不在此抛，保持 registry 纯查找）；
 * - 声明与实现分离（§13 #1）：本表只负责**执行时按 name 解析 handler**；
 *   模型看到的**声明**（RuntimeToolDeclaration）来自 Generation 冻结的 `snapshot.tools`
 *   （tool-set.ts 解析），两者不绑定——声明冻结，实现执行时解析。
 * - 同 tool_name 重复注册：后者覆盖前者（MCP 工具名冲突的跨服务器策略留 6.5）。
 */

export interface RegisteredTool {
  toolName: string;
  kind: ToolKind;
  handler: ToolHandler;
  /** MCP 服务器归属（仅 kind='mcp'；执行期注入 ctx.mcpServerId）。 */
  mcpServerId?: string;
}

export interface RegisterOptions {
  mcpServerId?: string;
}

export class ToolRegistry {
  private readonly tools = new Map<string, RegisteredTool>();

  private readonly discovered = new Map<string, Map<string, RegisteredTool>>();

  registerDiscovered(toolName: string, serverId: string, handler: ToolHandler): void {
    const owners = this.discovered.get(toolName) ?? new Map<string, RegisteredTool>();
    owners.set(serverId, { toolName, kind: 'mcp', mcpServerId: serverId, handler });
    this.discovered.set(toolName, owners);
  }

  removeDiscovered(toolName: string, serverId: string): void {
    const owners = this.discovered.get(toolName);
    owners?.delete(serverId);
    if (owners?.size === 0) this.discovered.delete(toolName);
  }

  register(toolName: string, kind: ToolKind, handler: ToolHandler, opts: RegisterOptions = {}): this {
    this.tools.set(toolName, { toolName, kind, handler, mcpServerId: opts.mcpServerId });
    return this;
  }

  /** 内置工具注册便捷入口（kind='builtin'）。 */
  registerBuiltin(toolName: string, handler: ToolHandler): this {
    return this.register(toolName, 'builtin', handler);
  }

  /** MCP 工具注册便捷入口（kind='mcp' + 归属 mcpServerId）。 */
  registerMCP(toolName: string, mcpServerId: string, handler: ToolHandler): this {
    return this.register(toolName, 'mcp', handler, { mcpServerId });
  }

  /** 按 tool_name 解析已注册 handler；未注册 → undefined（executor 映射 tool_not_found）。 */
  resolve(toolName: string, serverId?: string): RegisteredTool | undefined {
    const explicit = this.tools.get(toolName);
    if (explicit) return explicit;
    const owners = this.discovered.get(toolName);
    if (serverId !== undefined) return owners?.get(serverId);
    return owners?.size === 1 ? owners.values().next().value : undefined;
  }

  has(toolName: string): boolean {
    return this.resolve(toolName) !== undefined;
  }

  /** 全部已注册工具（按 tool_name 字典序，稳定输出）。 */
  list(): RegisteredTool[] {
    const names = new Set([...this.tools.keys(), ...this.discovered.keys()]);
    return [...names].map(name => this.resolve(name)).filter((entry): entry is RegisteredTool => entry !== undefined).sort((a, b) => a.toolName.localeCompare(b.toolName));
  }

  /**
   * 6.5 注销（MCP server 停用 / 删除 / 同名冲突 fail-closed 用）。返回是否存在并已删除。
   * 内置工具不注销（web_search 常驻）。
   */
  unregister(toolName: string): boolean {
    const discovered = this.discovered.delete(toolName);
    return this.tools.delete(toolName) || discovered;
  }
}
