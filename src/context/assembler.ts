import type { AgentProfileRepository } from '../repository/index.js';
import type { NormalizedInputMessage } from '../runtime/types.js';
import { HistoryBuilder } from './history.js';
import { DEFAULT_CONTEXT_TOKEN_BUDGET, truncateContext } from './truncation.js';
import { TriggerSelector } from './trigger-selector.js';
import type { ContextAssembled, ContextAssembleInput } from './types.js';

/**
 * ContextAssembler（第三关 §6.8 / 顺序书 5.2）：输入 `{ agent_id, conversation_id, trigger_message_ids?, generation_id? }`
 * → 输出 `{ system_prompt, messages: NormalizedInputMessage[] }`（可直接喂 Chat Runtime）。
 *
 * 属 Chat Backend（硬约束 4）：Provider / External Runtime 不查库、不自行拼历史，
 * 只消费本组件的最终 Model Context。
 *
 * 流程：
 * 1. System Prompt ← `agent_profile.system_prompt`；
 * 2. Trigger（本轮要回答的消息）← TriggerSelector（自动 per-message 未答复判定 / 显式 message_ids）；
 * 3. 历史 ← HistoryBuilder（completed Generation 轮次因果重建）；
 * 4. 历史过滤：排除本轮 Trigger；全程按 `message_id` 去重（取因果最早的有效出现，消除
 *    "A → 旧 assistant → A → 旧 assistant" 式跨代重复）；
 * 5. 确定性截断（System Prompt / Trigger 必保留 + 最近有效因果历史）；
 *    **protected context（System Prompt + 全部 Trigger）超预算 → 抛 `ContextBudgetExceededError`**；
 * 6. 输出 = 历史（因果序） + Trigger（`is_trigger=true`）。
 *
 * @throws {ContextBudgetExceededError} 当 protected context 本身超过 tokenBudget（5.2 Review fail-closed）。
 */

/** ContextAssembler 依赖（窄接口，可注入真实仓储或测试 fake）。 */
export interface ContextAssemblerDeps {
  agentProfile: Pick<AgentProfileRepository, 'getByAgent'>;
  triggerSelector: TriggerSelector;
  historyBuilder: HistoryBuilder;
}

export class ContextAssembler {
  constructor(private readonly deps: ContextAssemblerDeps) {}

  async assemble(input: ContextAssembleInput): Promise<ContextAssembled> {
    const profile = await this.deps.agentProfile.getByAgent(input.agentId);
    const systemPrompt = profile?.systemPrompt ?? '';

    const triggers = await this.deps.triggerSelector.select(input.conversationId, input.triggerMessageIds);
    const triggerIds = new Set(triggers.map((t) => t.id));

    const rounds = await this.deps.historyBuilder.build(input.conversationId, input.generationId);

    // 历史重建：按轮次因果序 + 排除本轮 Trigger + 按 message_id 去重（取因果最早）。
    const seen = new Set<string>();
    const historyRounds: NormalizedInputMessage[][] = [];
    for (const round of rounds) {
      const msgs: NormalizedInputMessage[] = [];
      for (const h of round.messages) {
        if (triggerIds.has(h.messageId)) continue;
        if (seen.has(h.messageId)) continue;
        seen.add(h.messageId);
        msgs.push({ messageId: h.messageId, role: h.role, content: h.content, isTrigger: false });
      }
      if (msgs.length > 0) historyRounds.push(msgs);
    }

    const triggerMessages: NormalizedInputMessage[] = triggers.map((t) => ({
      messageId: t.id,
      role: 'user',
      content: t.content,
      isTrigger: true,
    }));

    const budget = input.tokenBudget ?? DEFAULT_CONTEXT_TOKEN_BUDGET;
    const { messages, droppedHistoryCount } = truncateContext({
      systemPrompt,
      historyRounds,
      triggers: triggerMessages,
      tokenBudget: budget,
    });

    return {
      systemPrompt,
      messages,
      triggerMessageIds: triggers.map((t) => t.id),
      truncatedCount: droppedHistoryCount,
    };
  }
}
