import type { AttachmentCapabilities, NormalizedContentPart, NormalizedInputMessage } from '../runtime/types.js';

/**
 * ContextAssembler 共享类型（第三关 §6.8 / 顺序书 5.2）。
 *
 * 核心语义：
 * - Trigger Messages ≠ Model Context——Trigger 只代表"本轮要回答的消息"；
 *   Model Context = System Prompt + Historical Context + Trigger（顺序书 0.2 硬约束 3）。
 * - Historical Context 按 completed Generation 轮次重建**因果顺序**（不按 conversation_seq 物理顺序）。
 * - 输出 messages 为 `NormalizedInputMessage[]`，可直接喂 Chat Runtime（5.4 编排）。
 */

/** ContextAssembler 输入。 */
export interface ContextAssembleInput {
  internalTrigger?:NormalizedInputMessage;
  unsupportedAttachments?: "placeholder" | "history-placeholder";
  excludeTriggerRounds?: boolean;
  retainInterruptedTriggerHistory?:boolean;
  /** 目标 Agent（读取 `agent_profile.system_prompt`）。 */
  agentId: string;
  /** 目标会话。 */
  conversationId: string;
  /**
   * 显式 Trigger message_ids；缺省 = 自动 per-message 未答复判定。
   * 显式给出时只回答选中项；未回答且未选中的用户消息**不进上下文**。
   */
  triggerMessageIds?: string[];
  /**
   * 组装时排除的 Generation（防御原语：其 link 不计入历史）。
   * 5.3 创建新 Generation 时通常不传；retry 等复用快照场景由上层决定。
   */
  generationId?: string;
  /** Context token 预算（覆盖默认候选值；缺省用 DEFAULT_CONTEXT_TOKEN_BUDGET）。 */
  tokenBudget?: number;
  /**
   * Gate 4a：所选模型的附件输入能力（首选 provider_model.input_modalities，adapter 保守覆盖）。
   * 缺省 = 全不支持（保守：附件一律本地 422 unsupported_attachment，不向上游发请求）。
   */
  attachmentCapabilities?: AttachmentCapabilities;
  /**
   * Gate 4a：模型标识（unsupported_attachment 等错误 technical_details 与 user_message 用）。
   * 缺省 'unknown'（纯单元测试 / 未接模型场景）。
   */
  model?: string;
  sourceGenerationId?:string;
}

/** ContextAssembler 输出（= NormalizedInputMessage[]，可直接喂 runtime）。 */
export interface ContextAssembled {
  /** System Prompt（`agent_profile.system_prompt`，缺失为 ''）。 */
  systemPrompt: string;
  /** 最终 Model Context：历史（因果序）在前，本轮 Trigger 在后。 */
  messages: NormalizedInputMessage[];
  /** 本轮生效的 Trigger message_ids（自动判定 / 显式过滤后，按 conversation_seq 升序）。 */
  triggerMessageIds: string[];
  /** 因确定性截断丢弃的历史消息数（0 = 未截断）。 */
  truncatedCount: number;
  historyRounds?:NormalizedInputMessage[][];
  contextMetadata?:{droppedRounds:number;retainedRounds:number;compressedAttachments:number};
}

/** 历史单条消息（轮内一条 trigger-input 或 output 的 link 快照）。 */
export interface HistoryMessage {
  recallReferences?: import('./recall-dedup.js').RecallContextEntry[];
  sourceContent?:string;
  timeContext?: import('./message-time.js').FrozenTimeContextV1;
  historyAfter?:import('../runtime/types.js').NormalizedToolContextMessage[];
  messageId: string;
  role: 'user' | 'assistant' | 'system';
  /** link 的 content_snapshot（"模型真正看过"的内容；已快照后不随当前编辑篡改）。 */
  content: string;
  /**
   * Gate 4a：该消息的附件 content parts（从 `generation_attachment_link.snapshot.content_part` 冻结重建，
   * 按 ordinal 序；纯文本历史缺省）。历史快照不被当前消息编辑/附件软删悄悄改写。
   */
  parts?: NormalizedContentPart[];
  isTrigger: boolean;
  /** 轮内提交顺序。 */
  seqInGeneration: number;
}

/** 一个 completed Generation 的"轮"：该轮真正的新消息 + 对应回复（因果序）。 */
export interface HistoryRound {
  readingSummary?:{messageId:string;seq:number};
  sharedReading?:boolean;readingTaskId?:string;
  createdAt?:string;
  wakeup?:boolean;contextEpochId?:string;wakeupAt?:string;
  visibleMessageIds?:string[];
  status?:string;
  generationId: string;
  messages: HistoryMessage[];
}
