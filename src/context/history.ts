import type { GenerationMessageLinkRepository, GenerationRepository } from '../repository/index.js';
import type { HistoryRound } from './types.js';

/**
 * HistoryBuilder：按 completed Generation **轮次**恢复 Historical Context 因果顺序
 * （第三关 §6.8 / 顺序书 5.2；不按 conversation_seq 物理顺序）。
 *
 * 规则（顺序书 5.2）：
 * - 每轮只取该 Generation 的 `is_trigger=true` input links + 全部 output links
 *   （"本轮真正的新消息 + 对应回复"），`seq_in_generation` 保序；
 * - **绝不**把该 Generation 的 `is_trigger=false` input snapshot 再次加入下一轮历史
 *   （那是"本轮实际看到什么"的审计事实，不是新一轮上下文）；
 * - 排除已软删消息（link 带出 message 当前 `deleted_at`）。
 *
 * 全程按 `message_id` 去重、排除本轮 Trigger 属 assembler 职责（有完整视图）。
 */

/** HistoryBuilder 依赖的仓储窄接口（可注入真实仓储或测试 fake）。 */
export interface HistoryBuilderDeps {
  generations: Pick<GenerationRepository, 'listCompletedByConversation'>;
  links: Pick<GenerationMessageLinkRepository, 'listContextLinksByGeneration'>;
}

export class HistoryBuilder {
  constructor(private readonly deps: HistoryBuilderDeps) {}

  /**
   * 恢复该会话过去 **completed** Generation 的因果历史（旧轮在前）。
   * `excludeGenerationId` 防御排除指定 Generation（其 link 不计入历史）。
   */
  async build(conversationId: string, excludeGenerationId?: string): Promise<HistoryRound[]> {
    const gens = await this.deps.generations.listCompletedByConversation(conversationId);
    const rounds: HistoryRound[] = [];
    for (const g of gens) {
      if (excludeGenerationId !== undefined && g.id === excludeGenerationId) continue;
      const links = await this.deps.links.listContextLinksByGeneration(g.id);
      const messages = links
        .filter((l) => l.messageDeletedAt === null)
        .map((l) => ({
          messageId: l.messageId,
          role: l.roleSnapshot === 'assistant' ? ('assistant' as const) : ('user' as const),
          content: l.contentSnapshot,
          isTrigger: l.isTrigger,
          seqInGeneration: l.seqInGeneration,
        }));
      rounds.push({ generationId: g.id, messages });
    }
    return rounds;
  }
}
