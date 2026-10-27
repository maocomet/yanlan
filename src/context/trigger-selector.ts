import { isCancelledSend } from '../chat/pending-send.js';
import type { MessageRepository, MessageRow } from '../repository/index.js';

/**
 * TriggerSelector：per-message 未答复判定（第三关 §6.1 / 顺序书 5.2）。
 *
 * 判定规则（硬约束 2 / 顺序书 5.2）：`user` 消息且未删，且**不存在**
 * `generation_message_link`（`direction='input'`、`is_trigger=true`）关联到 `status='completed'`
 * Generation——`failed` / `aborted` 不标已回答（水位仅作优化非业务真相）。
 *
 * 显式 `message_ids`（`triggerMessageIds`）只回答选中项：过滤为属于该会话的 user 未删消息；
 * 未回答且未选中的用户消息由 ContextAssembler 排除出上下文。
 */

/** TriggerSelector 依赖的仓储窄接口（可注入真实仓储或测试 fake）。 */
export interface TriggerSelectorDeps {
  messages: Pick<MessageRepository, 'listUnansweredUserMessages' | 'listByIds'>;
}

export class TriggerSelector {
  constructor(private readonly deps: TriggerSelectorDeps) {}

  /**
   * 选出本轮 Trigger：
   * - `explicitMessageIds` 缺省 / 空数组 → 自动 per-message 未答复判定（conversation_seq 升序）。
   * - 显式给出 → 只保留属于该会话的 `user` 未删消息（去重由仓储 `listByIds` 天然完成）。
   */
  async select(conversationId: string, explicitMessageIds?: string[]): Promise<MessageRow[]> {
    if (explicitMessageIds !== undefined && explicitMessageIds.length > 0) {
      const rows = await this.deps.messages.listByIds(explicitMessageIds);
      return rows
        .filter((r) => r.conversationId === conversationId && r.authorKind === 'user' && r.deletedAt === null && !isCancelledSend(r.sourceEvent))
        .sort((a, b) => a.conversationSeq - b.conversationSeq);
    }
    return (await this.deps.messages.listUnansweredUserMessages(conversationId)).filter(r => !isCancelledSend(r.sourceEvent));
  }
}
