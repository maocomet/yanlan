/**
 * 6.5 MCP 工具发现领域类型（发现/刷新/水合结果 + 冲突信息）。
 * 工具声明本身（RuntimeToolDeclaration）在 runtime 层定义；cached_tools 缓存形态
 * `{ tools: RuntimeToolDeclaration[], fetched_at: string, version: string }` 在 discovery 落地。
 */

/** 发现/刷新结果（点 6：刷新失败保留上一版缓存，返回 error 状态 + detail）。 */
export interface McpDiscoveryResult {
  status: 'connected' | 'error';
  /** 发现的工具数；失败时 -1。 */
  toolCount: number;
  fetchedAt?: string;
  version?: string;
  detail?: string;
}

/** 启动水合结果（点 8：从 enabled server cached_tools 恢复 handler，无真实出站）。 */
export interface McpHydrationResult {
  /** 处理的 enabled server 数（含无 cached_tools 的）。 */
  servers: number;
  /** 从 cached_tools 恢复的工具声明总数（冲突排除前）。 */
  toolsSeen: number;
}
