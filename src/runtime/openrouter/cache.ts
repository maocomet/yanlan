import { createHash } from 'node:crypto';

/**
 * OpenRouter Prompt Cache（5.8 Cache Review D）——**provider/model-aware，不伪造保证**。
 *
 * 目标产品语义（Yanlan 侧）：Prompt Cache = enabled；**target TTL = 1 hour**（Yanlan 目标，非 Provider 保证）。
 *
 * **Cache Review 关键修正**：不得默认把 `target_ttl='1h'` 直接映射成 `cache_control.ttl='1h'`
 * （除非该模型/接口的官方文档明确支持显式 1h TTL 参数）。改为 **capability mode 门禁**：
 *
 * | mode | 语义（capability tier） | wire 行为 |
 * |---|---|---|
 * | `explicit` | 官方文档证明支持显式 1h TTL（如 Anthropic 系 cache_control ttl） | `cache_control: { type:'ephemeral', ttl: target_ttl }` |
 * | `prompt-cache` | 支持 prompt caching 但无显式 1h TTL | `cache_control: { type:'ephemeral' }`（官方提示，**不伪造 ttl**） |
 * | `implicit`（缺省） | 仅 implicit prompt caching | **不发送 cache_control**（隐式缓存自动生效）；仍发 `session_id`（sticky routing 帮助缓存保持 warm） |
 * | `unsupported` | 不支持 prompt caching | 正常生成，**无任何缓存参数**（无 cache_control、无 session_id） |
 *
 * **cache_control 顶层自动缓存**按 OpenRouter 当前官方契约仅在其支持范围（Anthropic / Google Vertex AI /
 * Azure / Amazon Bedrock / Claude Platform）使用，**不泛化到所有模型**——由 `mode` 显式声明该模型能力，
 * 缺省 `implicit` 从不发送 cache_control / ttl。
 *
 * **Yanlan target TTL ≠ Provider guarantee**：`target_ttl` 是 Yanlan 的目标语义（记录进 snapshot）；
 * 仅 `mode='explicit'` 时按官方契约传输；其余模式 `ttl` 不传输，实际缓存行为由 Provider 决定，
 * `cached_tokens` 如实报告，不把"1h"声明为保证。
 *
 * Sticky routing：同一 Conversation → 稳定 `session_id`（sha256 派生，不暴露内部 id，非 Secret）。
 * Response Cache：**明确禁用**（retry/regenerate 必真实重新生成）。
 */

/** Prompt Cache capability mode（provider/model-aware 门禁）。 */
export type PromptCacheMode = 'explicit' | 'prompt-cache' | 'implicit' | 'unsupported';

/** Prompt Cache 配置（位于 `runtime_config.params.cache`，经 snapshot.params 冻结）。 */
export interface PromptCacheConfig {
  enabled?: boolean;
  /** Yanlan 目标 TTL（如 '1h'）；仅 mode='explicit' 时按官方契约传输；缺省 '1h'。 */
  target_ttl?: string;
  /** 模型 cache capability；缺省 'implicit'（从不伪造 ttl / 不发送 cache_control）。 */
  mode?: PromptCacheMode;
}

const CACHE_MODES: readonly PromptCacheMode[] = ['explicit', 'prompt-cache', 'implicit', 'unsupported'];

/**
 * 解析 params.cache → PromptCacheConfig；未启用返回 undefined（请求与未配置完全一致）。
 * - enabled 缺失或非 true → undefined；
 * - mode 缺失 / 非法 → 'implicit'（保守缺省，不伪造任何 cache 参数）。
 */
export function parseCacheConfig(params: Record<string, unknown> | undefined): PromptCacheConfig | undefined {
  const cache = params?.cache;
  if (typeof cache !== 'object' || cache === null) return undefined;
  const c = cache as Record<string, unknown>;
  const enabled = typeof c.enabled === 'boolean' ? c.enabled : undefined;
  if (enabled !== true) return undefined;
  const targetTtl = typeof c.target_ttl === 'string' && c.target_ttl !== '' ? c.target_ttl : undefined;
  const mode = CACHE_MODES.includes(c.mode as PromptCacheMode) ? (c.mode as PromptCacheMode) : 'implicit';
  return { enabled: true, target_ttl: targetTtl ?? '1h', mode };
}

/**
 * mode → 官方 top-level `cache_control`（automatic caching）：
 * - `explicit`：官方显式 TTL 参数（如 Anthropic `cache_control.ttl`）；**仅当该模型官方支持时**由调用方声明；
 * - `prompt-cache`：官方提示（`{ type:'ephemeral' }`），Provider 自行决定 TTL，**不伪造 ttl**；
 * - `implicit` / `unsupported`：不发送 cache_control（返回 undefined）。
 */
export function buildCacheControl(config: PromptCacheConfig): Record<string, unknown> | undefined {
  const mode = config.mode ?? 'implicit';
  if (mode === 'explicit') {
    return { type: 'ephemeral', ...(config.target_ttl !== undefined ? { ttl: config.target_ttl } : {}) };
  }
  if (mode === 'prompt-cache') {
    return { type: 'ephemeral' };
  }
  return undefined; // implicit / unsupported
}

/** 是否发送 `session_id`（sticky routing）：仅 unsupported 不发送（无缓存可保持 warm）。 */
export function shouldSendSessionId(config: PromptCacheConfig): boolean {
  return (config.mode ?? 'implicit') !== 'unsupported';
}

/**
 * 稳定 session routing key（sticky routing）：
 * - 同一 Conversation → 相同 key；不同 → 不同；
 * - **不暴露内部 conversation_id**（sha256 派生，非 Secret：opaque 分组键，不作鉴权）；
 * - 输出 64 位 hex（< 256 字符，OpenRouter session_id 上限）。
 */
export function deriveSessionId(conversationId: string): string {
  return createHash('sha256').update(`yanlan:conversation:${conversationId}`).digest('hex');
}
