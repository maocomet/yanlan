import type { NormalizedUsage } from '../types.js';

/**
 * OpenRouter Usage 解析（5.8 · 顺序书 §5.8 "Usage 解析"）。
 *
 * OpenRouter 响应为 OpenAI 兼容结构：`usage` 含 prompt/completion/total + reasoning/cache
 * （OpenRouter 扩展）；非流响应顶层还有 OpenRouter 扩展字段 `cost`（USD）。
 * - 缺值置 null（**不伪造成 0**）；
 * - usage 缺失（未返回）→ accuracy='unavailable'；
 * - OpenRouter token 均为官方计数 → accuracy='official'；
 * - 不做字符级估算（v0.1 策略：不伪造）。
 */

/** OpenRouter usage 对象（OpenAI 兼容 + OpenRouter 扩展）。 */
export interface OpenRouterUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  /** OpenRouter/推理模型扩展。 */
  reasoning_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  prompt_tokens_details?: unknown;
  completion_tokens_details?: unknown;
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
  /** OpenRouter 扩展：本次调用成本（USD）。 */
  cost?: number;
  [k: string]: unknown;
}

/** 流式 chunk（choices[].delta 携带增量文本；usage-only chunk 的 choices 为空数组）。 */
export interface OpenRouterChatCompletionChunk {
  id?: string;
  choices?: Array<{
    index?: number;
    delta?: { role?: string; content?: string | null };
    finish_reason?: string | null;
  }>;
  usage?: OpenRouterUsage;
  cost?: number;
  [k: string]: unknown;
}

/**
 * 归一化 OpenRouter usage → NormalizedUsage。
 * usage 缺失 → accuracy='unavailable'（null 字段，不伪造成 0）；cost 缺失 → costAmount null。
 */
export function normalizeOpenRouterUsage(
  usage: OpenRouterUsage | undefined,
  cost: number | null | undefined,
): NormalizedUsage {
  if (usage === undefined) {
    return {
      inputTokens: null,
      outputTokens: null,
      totalTokens: null,
      reasoningTokens: null,
      cacheReadTokens: null,
      cacheCreationTokens: null,
      accuracy: 'unavailable',
      costAmount: cost ?? null,
      currency: 'USD',
    };
  }
  return {
    inputTokens: usage.prompt_tokens ?? null,
    outputTokens: usage.completion_tokens ?? null,
    totalTokens: usage.total_tokens ?? null,
    reasoningTokens: usage.reasoning_tokens ?? null,
    cacheReadTokens: usage.cache_read_input_tokens ?? null,
    cacheCreationTokens: usage.cache_creation_input_tokens ?? null,
    accuracy: 'official',
    derivedFields: [],
    estimatedFields: [],
    costAmount: cost ?? null,
    currency: 'USD',
  };
}
