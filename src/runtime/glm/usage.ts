import type { NormalizedUsage } from '../types.js';

/**
 * GLM（智谱 BigModel v4）Usage 解析（5.9 · 顺序书 §5.9 "Usage 解析"）。
 *
 * 官方 shape（OpenAI 兼容，usage 位于响应 / 流式末 chunk 顶层 `usage`）：
 * - `prompt_tokens` / `completion_tokens` / `total_tokens`（usage 顶层）
 * - `completion_tokens_details.reasoning_tokens`（推理 token，GLM 推理模型返回，**非顶层**）
 * - `prompt_tokens_details.cached_tokens`（缓存命中，OpenAI 兼容命名；GLM 若返回亦在该嵌套对象）
 *
 * 语义诚实（顺序书 §5.9 "cost 一般不返 → estimated / unavailable（不伪造）"）：
 * - 缺值置 null（**不伪造成 0**）；usage 缺失 → accuracy='unavailable'；不做字符级估算；
 * - GLM **不返回 cost / currency** → `costAmount=null` / `currency=null`（**不伪造成本，不声明 USD**）；
 * - token 计数为平台官方值 → accuracy='official'（仅当 usage 存在）。
 */

/** GLM usage 对象（OpenAI 兼容 shape）。 */
export interface GlmUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  /** 推理 token 位于 completion_tokens_details 内（GLM 推理模型返回）。 */
  completion_tokens_details?: { reasoning_tokens?: number; [k: string]: unknown };
  /** 缓存命中 token 位于 prompt_tokens_details 内（OpenAI 兼容命名）。 */
  prompt_tokens_details?: { cached_tokens?: number; [k: string]: unknown };
  [k: string]: unknown;
}

/** GLM chat completions 响应（非流；顶层字段子集）。 */
export interface GlmChatResponse {
  id?: string;
  model?: string;
  choices?: Array<{
    index?: number;
    message?: { role?: string; content?: string | null };
    finish_reason?: string | null;
  }>;
  usage?: GlmUsage;
  [k: string]: unknown;
}

/**
 * 流式 chunk：choices[].delta 携带增量文本（`content` 可见答复 / `reasoning_content` 推理过程，
 * **推理过程不泄漏给客户端，只消费 `content`**）；usage 在末 chunk（可能 choices 为空数组）。
 * 6.2 加法：`delta.tool_calls`（OpenAI 兼容，流式工具调用分片）——字段加法不改既有解析。
 */
export interface GlmChatCompletionChunk {
  id?: string;
  choices?: Array<{
    index?: number;
    delta?: {
      role?: string;
      content?: string | null;
      reasoning_content?: string | null;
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
  usage?: GlmUsage;
  /** mid-stream Provider error 对象（防御性检测；GLM 一般以 finish_reason 返回异常）。 */
  error?: { code?: unknown; message?: unknown; metadata?: { error_type?: unknown } } | null;
  [k: string]: unknown;
}

/**
 * 归一化 GLM usage → NormalizedUsage。
 * usage 缺失 → accuracy='unavailable'（null 字段，不伪造成 0）；cost/currency 缺失 → null（不伪造）。
 */
export function normalizeGlmUsage(usage: GlmUsage | undefined): NormalizedUsage {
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
    // GLM 不返回 cost / currency → 如实不声明（不伪造成本 / USD）
    costAmount: null,
    currency: null,
  };
}
