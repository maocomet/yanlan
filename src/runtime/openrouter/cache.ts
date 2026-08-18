import { createHash } from 'node:crypto';

/**
 * OpenRouter Prompt Cache（5.8 Review D）——**目标 TTL 1 小时，provider-aware，不伪造保证**。
 *
 * 目标产品语义：Prompt Cache = enabled；target TTL = 1 hour。
 *
 * 实现原则（Review D）：
 * 1. **Provider-aware**：只发 OpenRouter 官方 cache_control / session_id 参数；支持显式 1h TTL 的
 *    模型（Anthropic 系等）→ `cache_control: { type: 'ephemeral', ttl: '1h' }`（官方契约）；不支持的
 *    模型 OpenRouter 忽略 / 降级到隐式 prompt caching，不报错；完全不支持则正常生成。
 *    **不伪造"保证缓存一小时"**——ttl 为目标值，实际缓存行为由 Provider 决定，`cached_tokens` 如实报告。
 * 2. **配置位置**：`runtime_config.params.cache`（`{ enabled, target_ttl }`）→ 经 snapshot.params 冻结；
 *    retry 完整复用父代 snapshot（不重读 mutable RuntimeConfig）。
 * 3. **Context prefix 稳定**：不改 ContextAssembler 语义（System Prompt → completed historical →
 *    current trigger 固定顺序；不重排历史追求 cache hit）。
 * 4. **Sticky routing**：同一 Conversation → 稳定 session key；不同 → 不同；**不暴露内部 conversation_id**
 *    （sha256 派生，非 Secret）；用于 OpenRouter 顶层 `session_id`（官方 sticky routing，<256 字符）。
 * 5. **cache usage**：`usage.prompt_tokens_details.cached_tokens` 官方值 → 保存；缺失 → null（不估算）。
 * 6. **禁止 Response Cache**：本实现只发 Prompt Cache 提示，绝无 Response Cache（retry/regenerate 必真实
 *    重新生成）。
 */

/** Prompt Cache 配置（位于 `runtime_config.params.cache`，经 snapshot.params 冻结）。 */
export interface PromptCacheConfig {
  enabled?: boolean;
  /** 目标 TTL（OpenRouter cache_control ttl 语法，如 '1h' / '5m'）；缺省 '1h'（产品目标）。 */
  target_ttl?: string;
}

/**
 * 解析 params.cache → PromptCacheConfig；未启用 / 缺失返回 undefined。
 * enabled=false 或缺失 → undefined（请求行为与未配置完全一致，Review E1）。
 */
export function parseCacheConfig(params: Record<string, unknown> | undefined): PromptCacheConfig | undefined {
  const cache = params?.cache;
  if (typeof cache !== 'object' || cache === null) return undefined;
  const c = cache as Record<string, unknown>;
  const enabled = typeof c.enabled === 'boolean' ? c.enabled : undefined;
  if (enabled !== true) return undefined;
  const targetTtl = typeof c.target_ttl === 'string' && c.target_ttl !== '' ? c.target_ttl : undefined;
  return { enabled: true, target_ttl: targetTtl ?? '1h' };
}

/**
 * OpenRouter 官方 top-level `cache_control`（automatic caching，推荐多轮）。
 * - `{ type: 'ephemeral' }` = 5 分钟默认；`{ type: 'ephemeral', ttl: '1h' }` = 1 小时（官方契约，Review D）。
 * - 不支持显式 TTL 的模型：OpenRouter 忽略 / 降级（不报错）；ttl 为目标值不伪造保证。
 */
export function buildCacheControl(config: PromptCacheConfig): Record<string, unknown> {
  return { type: 'ephemeral', ...(config.target_ttl !== undefined ? { ttl: config.target_ttl } : {}) };
}

/**
 * 稳定 session routing key（Review D sticky routing）：
 * - 同一 Conversation → 相同 key；不同 → 不同；
 * - **不暴露内部 conversation_id**（sha256 派生，非 Secret：opaque 分组键，不作鉴权）；
 * - 输出 64 位 hex（< 256 字符，OpenRouter session_id 上限）。
 */
export function deriveSessionId(conversationId: string): string {
  return createHash('sha256').update(`yanlan:conversation:${conversationId}`).digest('hex');
}
