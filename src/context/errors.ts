/**
 * ContextAssembler 域错误（5.2 Review：protected context 超预算 fail-closed）。
 *
 * protected context = System Prompt + 本轮全部 Trigger。若其本身已超过 tokenBudget：
 * - 不截断 System Prompt；
 * - 不截断任何 Trigger；
 * - 不返回超预算的"成功" Context；
 * - ContextAssembler 明确失败。
 *
 * 本错误为**内部 domain error**，不属公共 HTTP error contract（不新增错误码）；
 * 到 5.3 由 Generation 创建层映射为 HTTP 错误。
 */

export class ContextBudgetExceededError extends Error {
  readonly code = 'context_budget_exceeded';

  constructor(
    readonly details: {
      tokenBudget: number;
      systemPromptTokens: number;
      triggerTokens: number;
    },
  ) {
    super(
      `Context token 预算超限：protected context（System Prompt ${details.systemPromptTokens} + Trigger ${details.triggerTokens} = ${details.systemPromptTokens + details.triggerTokens}）> budget ${details.tokenBudget}；不可截断，拒绝组装`,
    );
    this.name = 'ContextBudgetExceededError';
  }
}
