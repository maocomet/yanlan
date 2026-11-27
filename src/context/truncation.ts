import type { NormalizedContentPart, NormalizedInputMessage } from '../runtime/types.js';
import { ContextBudgetExceededError } from './errors.js';
import { renderTimedModelContent } from './message-time.js';

/**
 * 确定性截断（第三关 §6.8 / 顺序书 5.2）：System Prompt 必保留 + 优先最近有效因果历史 +
 * 本轮 Trigger 必保留；被截断的不记录为"模型看过"（`generation_message_link` 只记最终实际输入）。
 *
 * v0.1 明确不做：RAG / 自动摘要 / memory ranking / vector / context pruning / context branch（§11）。
 * token 估算为确定性启发式（非精确 tokenizer），保证同一输入永远得到同一输出。
 *
 * 5.2 Review：**protected context（System Prompt + 本轮全部 Trigger）超过 tokenBudget 时必须 fail-closed**——
 * 不截断 System Prompt / Trigger、不返回超预算的成功 Context，抛 `ContextBudgetExceededError`。
 */

/** 默认 Context token 预算（第三关 §12.8"实现期定"，顺序书 §12.1 建议候选；可配，待人工/Codex 定）。 */
export const DEFAULT_CONTEXT_TOKEN_BUDGET = 32768;

/** CJK 字符范围（中文主集 + 扩展A + 兼容 + 假名 + 谚文）。 */
const CJK_RE = /[㐀-䶿一-鿿豈-﫿぀-ヿ가-힯]/g;

/**
 * 确定性 token 估算：CJK ≈ 1 token/字符，其他 ≈ 4 字符/token（保守启发式）。
 * 仅用于**预算内取舍**，不作为精确用量真相（usage 落库由 Provider/估算另走 generation_usage）。
 */
export function estimateTokens(text: string): number {
  if (text === '') return 0;
  const cjk = (text.match(CJK_RE) ?? []).length;
  const other = text.length - cjk;
  return Math.ceil(cjk + other / 4);
}

/**
 * Gate 4a：content part 的确定性 token 估算。derived_text 的提取文本计入预算
 * （PDF 提取文本进入现有裁剪策略，**不绕过 ContextAssembler 窗口限制**，任务书 §5.3）；
 * 原生附件使用保守的尺寸/字节估算；实际 token 数仍由 Provider 决定，并非本地精确分词。
 */
export function estimateContentPartTokens(part: NormalizedContentPart): number {
  if(part.type==='derived_text')return estimateTokens(part.text);
  if(part.type==='image')return 256+512*Math.ceil(Number(part.metadata?.width??1024)/512)*Math.ceil(Number(part.metadata?.height??1024)/512);
  if(part.type==='file'||part.type==='audio')return Math.max(512,Math.ceil((part.sizeBytes??2048)/2));
  return 0;
}

/** 消息级 token 估算：文字 content（含冻结时间前缀）+ 各 part 派生文本。 */
export function estimateMessageTokens(m: NormalizedInputMessage): number {
  let total = estimateTokens(renderTimedModelContent(m.content, m.timeContext));
  if(m.historyAfter)total+=estimateTokens(JSON.stringify(m.historyAfter));
  if (m.parts !== undefined) {
    for (const p of m.parts) total += estimateContentPartTokens(p);
  }
  return total;
}

export interface TruncateInput {
  /** System Prompt（必保留，不计入 history 截断预算）。 */
  systemPrompt: string;
  /** 每轮 = 一个 completed Generation 的 trigger+output links（因果序），旧轮在前。 */
  historyRounds: NormalizedInputMessage[][];
  /** 本轮 Trigger（必保留）。 */
  triggers: NormalizedInputMessage[];
  /** Gate 7：可选的不可信记忆 reference；不是 protected context，可截断/丢弃。 */
  reference?: NormalizedInputMessage;
  tokenBudget: number;
}

export interface TruncateOutput {
  /** 最终 Model Context messages：保留的历史（因果序）+ 本轮 Trigger。 */
  messages: NormalizedInputMessage[];
  /** 因确定性截断丢弃的历史消息数（0 = 未截断）。 */
  droppedHistoryCount: number;
  /** 实际纳入 runtime context 的 reference（可能被进一步截断）；undefined = 无空间/未提供。 */
  reference?: NormalizedInputMessage;
  referenceTruncated: boolean;
}

function countAll(rounds: NormalizedInputMessage[][]): number {
  return rounds.reduce((s, r) => s + r.length, 0);
}

function roundCost(round: NormalizedInputMessage[]): number {
  return round.reduce((s, m) => s + estimateMessageTokens(m), 0);
}

/**
 * 确定性截断算法（v0.1）：
 * 1. **protected context（System Prompt + Trigger）必保留**；若其已 **> 预算** → 抛
 *    `ContextBudgetExceededError`（fail-closed，不返回超预算的成功 Context）。
 * 2. 否则在剩余预算内，从**最近一轮往前整轮保留**（优先最近有效因果历史，保持轮内因果配对）。
 * 3. 第一个放不下的轮及其更早轮全部丢弃（不再尝试跨轮拆半，保轮内因果完整）。
 * 4. 最新一轮也放不下时，不拆出孤立回复或工具结果；省略历史整轮并保留受保护输入。
 */
export function truncateContext(input: TruncateInput): TruncateOutput {
  const spCost = estimateTokens(input.systemPrompt);
  const triggerCost = input.triggers.reduce((s, m) => s + estimateMessageTokens(m), 0);

  // 5.2 Review：protected context 超预算 → fail-closed（不截断必保留项、不返回部分 Context）。
  if (spCost + triggerCost > input.tokenBudget) {
    throw new ContextBudgetExceededError({
      tokenBudget: input.tokenBudget,
      systemPromptTokens: spCost,
      triggerTokens: triggerCost,
    });
  }

  const budget = input.tokenBudget - spCost - triggerCost;
  let reference: NormalizedInputMessage | undefined;
  let referenceTruncated = false;

  // 从最新轮往前，整轮保留。
  const keptRounds: NormalizedInputMessage[][] = [];
  let used = 0;
  let i = input.historyRounds.length - 1;
  for (; i >= 0; i -= 1) {
    const cost = roundCost(input.historyRounds[i]!);
    if (used + cost <= budget) {
      keptRounds.push(input.historyRounds[i]!);
      used += cost;
    } else {
      break;
    }
  }

  let dropped = 0;
  if (i >= 0) {
    // Drop entire causal units. Never keep an answer after omitting its user/file/tool cause.
    dropped = countAll(input.historyRounds.slice(0, i + 1));
  }

  keptRounds.reverse(); // 回到旧 → 新
  // Gate 7 R1: real conversation history wins over untrusted memory. Reference receives only
  // the budget left after the newest causal history has been selected.
  const referenceBudget = Math.max(0, budget - used);
  if (input.reference !== undefined && referenceBudget > 0) {
    const cost = estimateMessageTokens(input.reference);
    if (cost <= referenceBudget) {
      reference = input.reference;
    } else {
      const content = truncateTextToTokenBudget(input.reference.content, referenceBudget);
      if (content !== '') reference = { ...input.reference, content };
      referenceTruncated = true;
    }
  } else if (input.reference !== undefined) {
    referenceTruncated = true;
  }
  return {
    messages: [...keptRounds.flat(), ...(reference === undefined ? [] : [reference]), ...input.triggers],
    droppedHistoryCount: dropped,
    reference,
    referenceTruncated,
  };
}

/** Unicode code-point safe deterministic truncation under the same heuristic token budget. */
export function truncateTextToTokenBudget(text: string, tokenBudget: number): string {
  if (tokenBudget <= 0 || text === '') return '';
  const points = Array.from(text);
  let low = 0;
  let high = points.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateTokens(points.slice(0, mid).join('')) <= tokenBudget) low = mid;
    else high = mid - 1;
  }
  return points.slice(0, low).join('');
}
