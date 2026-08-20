import type { NormalizedUsage } from '../types.js';

/**
 * OpenRouter Usage 解析（5.8 Review A：对齐 OpenRouter 官方 Usage Accounting shape）。
 *
 * 官方 shape（usage 位于 response / chunk 顶层 `usage`，5.8 Review A 列明）：
 * - `prompt_tokens` / `completion_tokens` / `total_tokens`（usage 顶层）
 * - `completion_tokens_details.reasoning_tokens`（推理 token，**非顶层**）
 * - `prompt_tokens_details.cached_tokens`（缓存命中，**非顶层**）
 * - `usage.cost`（OpenRouter 成本，**位于 usage 内，非响应顶层**）
 *
 * 语义诚实（Review A）：
 * - 缺值置 null（**不伪造成 0**）；usage 缺失 → accuracy='unavailable'；不做字符级估算；
 * - OpenRouter 不返回 currency 字段 → **不伪造 USD**：costAmount 保存 Provider 返回的原始值，
 *   currency=null（unit/currency 语义由外部契约如实定义，本阶段不在运行时硬编码货币）。
 */

/** OpenRouter usage 对象（官方 shape）。 */
export interface OpenRouterUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  /** 推理 token 位于 completion_tokens_details 内（官方 shape）。 */
  completion_tokens_details?: { reasoning_tokens?: number; [k: string]: unknown };
  /** 缓存命中 token 位于 prompt_tokens_details 内（官方 shape）。 */
  prompt_tokens_details?: { cached_tokens?: number; [k: string]: unknown };
  /** OpenRouter 扩展：本次调用成本（位于 usage 内）。 */
  cost?: number;
  [k: string]: unknown;
}

/** OpenRouter chat completions 响应（非流；顶层字段子集）。 */
export interface OpenRouterChatResponse {
  id?: string;
  model?: string;
  choices?: Array<{
    index?: number;
    message?: { role?: string; content?: string | null };
    finish_reason?: string | null;
  }>;
  usage?: OpenRouterUsage;
  [k: string]: unknown;
}

/**
 * 流式 chunk：choices[].delta 携带增量文本；usage-only chunk 的 choices 为空数组；
 * **mid-stream Provider 错误以普通 data: JSON 返回，chunk.error 显式存在**（Review B）。
 * 6.2 加法：`delta.tool_calls`（OpenAI 兼容，流式工具调用分片）——字段加法不改既有解析。
 */
export interface OpenRouterChatCompletionChunk {
  id?: string;
  choices?: Array<{
    index?: number;
    delta?: {
      role?: string;
      content?: string | null;
      /** 6.2：流式 tool_calls 分片（按 `index` 累积；`function.arguments` 为 JSON 片段）。 */
      tool_calls?: Array<{
        index?: number;
        id?: string;
        type?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: OpenRouterUsage;
  /** mid-stream Provider error 对象（`{ code?, message?, metadata?: { error_type? } }`）。 */
  error?: { code?: unknown; message?: unknown; metadata?: { error_type?: unknown } } | null;
  [k: string]: unknown;
}

/**
 * 归一化 OpenRouter usage → NormalizedUsage。
 * usage 缺失 → accuracy='unavailable'（null 字段，不伪造成 0）；cost/currency 缺失 → null（不伪造 USD）。
 */
export function normalizeOpenRouterUsage(usage: OpenRouterUsage | undefined): NormalizedUsage {
  if (usage === undefined) {
    return {
      inputTokens: null,
      outputTokens: null,
      totalTokens: null,
      reasoningTokens: null,
      cacheReadTokens: null,
      cacheCreationTokens: null,
      accuracy: 'unavailable',
      costAmount: null,
      currency: null,
    };
  }
  return {
    inputTokens: usage.prompt_tokens ?? null,
    outputTokens: usage.completion_tokens ?? null,
    totalTokens: usage.total_tokens ?? null,
    reasoningTokens: usage.completion_tokens_details?.reasoning_tokens ?? null,
    cacheReadTokens: usage.prompt_tokens_details?.cached_tokens ?? null,
    cacheCreationTokens: null,
    accuracy: 'official',
    derivedFields: [],
    estimatedFields: [],
    costAmount: usage.cost ?? null,
    currency: null, // OpenRouter 不返回 currency；如实不声明（DB cost_currency 存 NULL）
  };
}
