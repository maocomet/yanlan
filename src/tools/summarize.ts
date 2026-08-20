import { TOOL_RESULT_MAX_BYTES } from './types.js';

/**
 * 6.0 大 tool result 摘要原语（6-8 / §13 #6：字段裁剪 + 长度截断）。
 *
 * 职责：把工具返回的完整原始结果归一化为**可安全 JSON 序列化、≤ maxBytes 的摘要**
 * （人工确认 8KB），供 6.1 持久化进 `normalized_result`、SSE 事件 / Generation 快照只带摘要、
 * 模型回灌（大 result 不撑爆上下文）。完整原始结果仍存 `tool_call.result`（不截断），
 * 经 GET /tool-calls/:id 全量取。
 *
 * 策略（确定性，可测试）：
 * 1. 原始 JSON 序列化 ≤ 阈值 → 原样返回（`truncated: false`）；
 * 2. 超阈值 → 字段级裁剪：单字符串按 `maxStringBytes` 截断（字节安全）、数组按 `maxItems`
 *    截尾、深度超 `MAX_DEPTH` 的嵌套替换为占位；
 * 3. 裁剪后仍超 → 摘要退化为序列化字符串整体按字节截断（多字节字符不被切断）。
 */

/** 摘要嵌套最大深度（超深结构裁剪为占位符）。 */
const MAX_DEPTH = 4;
/** 数组截尾后追加的占位元素。 */
const ITEMS_TRUNCATED_MARKER = '[TRUNCATED_ITEMS]';
/** 深层结构占位元素。 */
const DEPTH_TRUNCATED_MARKER = '[TRUNCATED]';

export interface ToolResultSummary {
  /** 归一化后、可安全 JSON 序列化的结果。 */
  value: unknown;
  /** 是否发生了字段裁剪 / 长度截断。 */
  truncated: boolean;
  /** 原始结果 JSON 序列化字节数。 */
  originalBytes: number;
  /** 归一化结果 JSON 序列化字节数。 */
  normalizedBytes: number;
}

export interface SummarizeToolResultOptions {
  /** 摘要上限（字节）；缺省 TOOL_RESULT_MAX_BYTES（8KB，人工确认）。 */
  maxBytes?: number;
  /** 单字符串字段截断上限（字节）；缺省 1000。 */
  maxStringBytes?: number;
  /** 数组保留元素上限；缺省 20。 */
  maxItems?: number;
}

export function summarizeToolResult(
  result: unknown,
  opts: SummarizeToolResultOptions = {},
): ToolResultSummary {
  const maxBytes = opts.maxBytes ?? TOOL_RESULT_MAX_BYTES;
  const maxStringBytes = opts.maxStringBytes ?? 1000;
  const maxItems = opts.maxItems ?? 20;

  // 不可 JSON 序列化（undefined / function / symbol / bigint）→ 归一化为 null（截断标记）。
  let encoded: string;
  try {
    encoded = JSON.stringify(result) as string | undefined ?? '';
    if (encoded === '') return { value: null, truncated: true, originalBytes: 0, normalizedBytes: 2 };
  } catch {
    return { value: null, truncated: true, originalBytes: 0, normalizedBytes: 2 };
  }

  const originalBytes = byteLength(encoded);
  if (originalBytes <= maxBytes) {
    return { value: result, truncated: false, originalBytes, normalizedBytes: originalBytes };
  }

  // 字段级裁剪后复测。
  const pruned = pruneValue(result, { maxStringBytes, maxItems }, 0);
  const prunedStr = JSON.stringify(pruned);
  if (prunedStr !== undefined) {
    const prunedBytes = byteLength(prunedStr);
    if (prunedBytes <= maxBytes) {
      return { value: pruned, truncated: true, originalBytes, normalizedBytes: prunedBytes };
    }
  }

  // 字段裁剪仍超限 → 序列化字符串整体字节截断（摘要退化为字符串）。
  const cut = truncateStringToBytes(encoded, maxBytes);
  return { value: cut, truncated: true, originalBytes, normalizedBytes: byteLength(cut) };
}

/** UTF-8 字节数。 */
function byteLength(str: string): number {
  return Buffer.byteLength(str, 'utf8');
}

/** 字符串按字节预算截断（二分查找最大安全字符前缀；不切断多字节字符）。 */
function truncateStringToBytes(str: string, maxBytes: number): string {
  if (byteLength(str) <= maxBytes) return str;
  let low = 0;
  let high = str.length;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (byteLength(str.slice(0, mid)) <= maxBytes) low = mid;
    else high = mid - 1;
  }
  return str.slice(0, low);
}

/** 递归字段裁剪：字符串截断 / 数组截尾 / 超深嵌套占位 / 原始标量保留。 */
function pruneValue(
  value: unknown,
  opts: { maxStringBytes: number; maxItems: number },
  depth: number,
): unknown {
  if (depth > MAX_DEPTH) return DEPTH_TRUNCATED_MARKER;
  if (typeof value === 'string') {
    return byteLength(value) <= opts.maxStringBytes ? value : truncateStringToBytes(value, opts.maxStringBytes);
  }
  if (Array.isArray(value)) {
    const sliced = value.slice(0, opts.maxItems);
    const pruned = sliced.map((v) => pruneValue(v, opts, depth + 1));
    return value.length > opts.maxItems ? [...pruned, ITEMS_TRUNCATED_MARKER] : pruned;
  }
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = pruneValue(v, opts, depth + 1);
    }
    return out;
  }
  return value; // number / boolean / null
}
