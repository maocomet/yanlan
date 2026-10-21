import type { NormalizedContentPart, NormalizedInputMessage } from '../runtime/types.js';
import { ContextBudgetExceededError } from './errors.js';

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
export const DEFAULT_CONTEXT_TOKEN_BUDGET = 8192;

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
 * 原生附件（image/file/audio）在 heuristic 中记 0（真正的视觉/音频 token 由 Provider usage 计，
 * 不在本地预算启发式内）。
 */
export function estimateContentPartTokens(part: NormalizedContentPart): number {
  return part.type === 'derived_text' ? estimateTokens(part.text) : 0;
}

/** 消息级 token 估算：文字 content + 各 part 派生文本。 */
export function estimateMessageTokens(m: NormalizedInputMessage): number {
  let total = estimateTokens(m.content);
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
 * 4. 特例：最新一轮单独就超预算（极端短预算 / 超长消息）→ 取该轮**最近后缀**兜底，
 *    仍保必保留项，尽量留最近历史。
 */
export function truncateContext(input: TruncateInput): TruncateOutput {
  const spCost = estimateTokens(input.systemPrompt);
  const triggerCost = input.triggers.reduce((s, m) => s + estimateMessageTokens(m), 0);
  const totalHistory = countAll(input.historyRounds);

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
    if (keptRounds.length === 0) {
      // 最新一轮（i === length-1）放不下 → 取该轮最近后缀兜底。
      const round = input.historyRounds[i]!;
      const suffix: NormalizedInputMessage[] = [];
      let s = 0;
      for (let j = round.length - 1; j >= 0; j -= 1) {
        const c = estimateMessageTokens(round[j]!);
        if (s + c <= budget) {
          suffix.unshift(round[j]!);
          s += c;
        }
      }
      dropped = totalHistory - suffix.length;
      keptRounds.push(suffix);
      used = s;
    } else {
      // 第 i 轮（放不下）及更早轮全部丢弃。
      dropped = countAll(input.historyRounds.slice(0, i + 1));
    }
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
