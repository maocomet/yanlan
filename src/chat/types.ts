import type { RuntimeConfigRow } from '../repository/index.js';

/**
 * 5.3 Generation 创建领域类型（Chat Core 层）。
 *
 * 核心语义（第三关 §6.1 / 顺序书 5.3）：
 * - **创建即快照**：`runtime_snapshot` / `system_prompt_snapshot` / 最终 input snapshot
 *   在创建事务内固定，之后 Agent 配置变化不影响历史 Generation。
 * - `runtime_snapshot` 冻结 runtime_config 字段；Provider 凭证只存 `secret_ref`
 *   （`provider_connection_id` / `external_runtime_config_id`），**绝不明文**。
 * - 创建后调度执行经 `GenerationExecutor`（5.4 编排入口；本阶段缺省 stub）。
 */

/** 冻结的 Runtime 快照（5.4 编排据此组装 `NormalizedGenerateRequest`）。 */
export interface RuntimeSnapshot {
  runtime_type: 'openrouter' | 'glm' | 'external';
  model: string;
  params: Record<string, unknown>;
  capabilities: Record<string, unknown>;
  provider_connection_id?: string | null;
  external_runtime_config_id?: string | null;
}

/** 从 runtime_config 行冻结快照（创建即固定；Secret 只存 ref，不入明文）。 */
export function toRuntimeSnapshot(row: RuntimeConfigRow): RuntimeSnapshot {
  return {
    runtime_type: row.runtimeType as RuntimeSnapshot['runtime_type'],
    model: row.model,
    params: (row.params ?? {}) as Record<string, unknown>,
    capabilities: (row.capabilities ?? {}) as Record<string, unknown>,
    provider_connection_id: row.providerConnectionId ?? null,
    external_runtime_config_id: row.externalRuntimeConfigId ?? null,
  };
}

/** 创建后调度执行的编排入口（5.4 提供真实现；本阶段缺省 stub 证明"调度被调用"）。 */
export type GenerationExecutor = (generationId: string) => void | Promise<void>;

/** 创建请求（服务层输入）。 */
export interface GenerationCreateInput {
  conversationId: string;
  /** 显式 Trigger message_ids；缺省 = 自动 per-message 未答复判定（空数组亦走自动）。 */
  triggerMessageIds?: string[];
}

/** Trigger 摘要（202 响应 `trigger_messages`）。 */
export interface GenerationTriggerDto {
  messageId: string;
  conversationSeq: number;
  content: string;
}

/** 创建结果（服务层输出；路由层转 snake_case DTO）。 */
export interface GenerationCreateResult {
  generationId: string;
  status: 'pending';
  triggerMessages: GenerationTriggerDto[];
  runtimeSnapshot: RuntimeSnapshot;
  systemPromptSnapshot: string;
  context: {
    systemPrompt: string;
    messageCount: number;
    assembledBy: 'ContextAssembler';
  };
}
