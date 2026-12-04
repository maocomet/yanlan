import type { RuntimeToolDeclaration } from '../runtime/types.js';
import type { MemoryRecallSnapshot } from '../memory-recall/index.js';
import type { FrozenCcSessionPlan } from '../cc-worker/index.js';
import type { FrozenKiroSessionPlan } from '../kiro-acp/index.js';
import type {
  ExternalRuntimeConfigRow,
  ProviderConnectionRow,
  RuntimeConfigRow,
} from '../repository/index.js';

/**
 * 5.3 Generation 创建领域类型（Chat Core 层）。
 *
 * 核心语义（第三关 §6.1 / 顺序书 5.3）：
 * - **创建即快照**：`runtime_snapshot` / `system_prompt_snapshot` / 最终 input snapshot
 *   在创建事务内固定，之后 Agent 配置变化不影响历史 Generation。
 * - **runtime_snapshot 真正冻结**（5.3 Review）：除保留 connection/config id 作 provenance 外，
 *   冻结 Runtime 执行所需的**全部非 Secret 配置值**（base_url / model / params / capabilities /
 *   provider）；Secret 不存明文，只冻结创建时的 **secret_ref**（`key_ref` / `auth_token_ref`）。
 *   5.4 执行据此 + SecretStore(ref) 构造请求，**不得**按 snapshot 中的 id 重读 mutable current config
 *   改变本 Generation；5.6 retry 直接复制该 snapshot，不重新解析当前配置。
 */

/** 冻结的 Runtime 快照（5.4 编排据此 + SecretStore(ref) 组装 `NormalizedGenerateRequest`）。 */
export interface RuntimeSnapshot {
  native_context_visibility?: 'compacted-unverified';
  /** Frozen participation only, no model input or native Session configuration change. */
  recall_active?:{pending:boolean;historyRounds?:string[][]};
  recall_shadow?:{protocol:2;config_version:number};
  voice?:import('../tts/provider.js').VoiceConfig;
  call?: {
    callId: string;
    turnId: string;
    turnSeq?: number;
    tone?: { emotion?: string; hint?: string };
  };
  call_events?: Array<{
    id: string;
    kind: 'call_started' | 'call_interrupted' | 'call_ended';
    callId: string;
    turnId?: string;
    content: string;
  }>;
  call_event_prefix?: string;
  call_tone_suffix?: string;
  context_budget_notice?: string;
  readingSummaryIds?:string[];
  reading?:{taskId:string;workId:string;kind:string;eventSeq?:number;sharedConversation?:boolean};
  wakeup?:import('../wakeup/trigger.js').WakeupTrigger;
  /** Last public Claude model-request sample, never aggregate billing usage. */
  native_context_usage?:{source:'claude-message-usage';input_tokens:number;output_tokens:number};
  context_epoch_id?:string;
  maintenance_task_id?:string;
  maintenance_part_id?:string;
  /** Private frozen retry observations, excluded from public DTOs. */
  retry_tool_context?:import('../runtime/types.js').NormalizedToolContextMessage[];
  context_policy?:{nativeHistoryCompleteness?:'database-reconstruction-only';legacyInitialization?:boolean;runtimeContextMode?:'cli-managed-existing-session'|'server-history-replay';budget:import('../context/budget.js').ContextBudget;droppedRounds?:number;retainedRounds?:number;compressedAttachments?:number;truncatedMessageCount:number};
  /** Private, exact ordered runtime input; never returned by public DTOs. */
  context_messages?: import('../runtime/types.js').NormalizedInputMessage[];
  /** Break tool-retry ancestry when the user text/context was rebuilt. */
  last_turn_rebuild?: boolean;
  runtime_type: 'openrouter' | 'glm' | 'external' | 'deepseek' | 'openai-compatible' | 'kiro-cli';
  model: string;
  params: Record<string, unknown>;
  capabilities: Record<string, unknown>;
  /** provenance（追溯用；执行不得据此重读 mutable config） */
  provider_connection_id?: string | null;
  external_runtime_config_id?: string | null;
  /** 冻结：Provider 名（provider-based，如 'openrouter' / 'glm'）。 */
  provider?: string | null;
  /** 冻结：服务 base_url（provider_connection.base_url 或 external_runtime_config.base_url）。 */
  base_url?: string | null;
  /** 冻结：Provider API Key 的 secret_ref（不存明文）。 */
  key_ref?: string | null;
  /** 冻结：外部 Runtime token 的 secret_ref（不存明文）。 */
  auth_token_ref?: string | null;
  /**
   * 5.8 Review D：冻结 conversation_id（**最小稳定执行字段**，snapshot-only）——
   * 供 OpenRouter sticky routing session key 派生；不重读 mutable Conversation 数据。
   * conversation_id 为不可变主键（一个 Generation 永远属于同一会话），冻结进快照即 snapshot-only。
   */
  conversation_id?: string | null;
  /**
   * 6.0：冻结的本代模型可见工具声明（6-2 创建即固定；jsonb 无需 migration；retry 随快照
   * structuredClone 自动复制）。`toRuntimeSnapshot` 在创建时经 resolveAgentTools 解析注入。
   * 声明冻结、实现执行时按 name 解析（ToolRegistry，6.2/6.5 注册）——本代工具配置变化下代生效。
   */
  tools?: RuntimeToolDeclaration[];
  /** Gate 7：生成前后端只读召回的完整冻结快照；retry 原样复制，执行不重读 OB。 */
  memory_recall?: MemoryRecallSnapshot;
  /** Gate 7：官方 session API 输入冻结；session 捕获结果另存 cc_generation_run。 */
  cc?: FrozenCcSessionPlan;
  /** P1：Kiro CLI ACP V3 隔离会话计划，仅用于隔离绑定表，绝不混用 Claude Code。 */
  kiro?: FrozenKiroSessionPlan;
}

/** 创建时解析的 Runtime backend（执行所需非 Secret 配置来源）。 */
export type RuntimeBackendSnapshot =
  | { kind: 'provider'; connection: ProviderConnectionRow }
  | { kind: 'external'; config: ExternalRuntimeConfigRow }
  | { kind: 'kiro-cli' };

/**
 * 从 runtime_config 行 + 已解析 backend 冻结快照（创建即固定；Secret 只存 ref，不入明文）。
 * 覆盖"后续执行所需全部字段"：model / params / capabilities / base_url / secret_ref / provider
 * + 5.8 Review D `conversation_id`（最小稳定执行字段），使 5.4 无需再读 mutable config row。
 */
export function toRuntimeSnapshot(
  row: RuntimeConfigRow,
  backend: RuntimeBackendSnapshot,
  opts: {
    conversationId?: string | null;
    tools?: RuntimeToolDeclaration[];
    memoryRecall?: MemoryRecallSnapshot;
    cc?: FrozenCcSessionPlan;
    kiro?: FrozenKiroSessionPlan;
  } = {},
): RuntimeSnapshot {
  const base: RuntimeSnapshot = {
    runtime_type: row.runtimeType as RuntimeSnapshot['runtime_type'],
    model: row.model,
    params: (row.params ?? {}) as Record<string, unknown>,
    capabilities: (row.capabilities ?? {}) as Record<string, unknown>,
    provider_connection_id: row.providerConnectionId ?? null,
    external_runtime_config_id: row.externalRuntimeConfigId ?? null,
    conversation_id: opts.conversationId ?? null,
  };
  // 6.0：tools 为可选加法（创建时已解析则冻结；缺省不写字段，5.x 既有快照形态不变）。
  if (opts.tools !== undefined) base.tools = opts.tools;
  if (opts.memoryRecall !== undefined) base.memory_recall = opts.memoryRecall;
  if (opts.cc !== undefined) base.cc = opts.cc;
  if (opts.kiro !== undefined) base.kiro = opts.kiro;
  if (backend.kind === 'kiro-cli') {
    return {
      ...base,
      provider: 'kiro-cli',
      base_url: null,
      key_ref: null,
      auth_token_ref: null,
    };
  }
  if (backend.kind === 'provider') {
    return {
      ...base,
      provider: backend.connection.provider,
      base_url: backend.connection.baseUrl ?? null,
      key_ref: backend.connection.keyRef ?? null,
    };
  }
  return {
    ...base,
    base_url: backend.config.baseUrl,
    auth_token_ref: backend.config.authTokenRef,
  };
}

/** 创建后调度执行的编排入口（5.4 提供真实现；本阶段缺省 stub 证明"调度被调用"）。 */
export type GenerationExecutor = (generationId: string) => void | Promise<void>;

/** 创建请求（服务层输入）。 */
export interface GenerationCreateInput {
  /** Trusted reading runner only; HTTP routes never decode these fields. */
  reading?:{taskId:string;workId:string;kind:string;eventSeq:number;leaseToken:string;tools:RuntimeToolDeclaration[];trigger:import('../runtime/types.js').NormalizedInputMessage};
  /** Trusted internal input; never decoded from ordinary generation HTTP bodies. */
  wakeup?:import('../wakeup/trigger.js').WakeupTrigger;
  /** Trusted internal call turn metadata; never decoded from ordinary generation HTTP bodies. */
  call?: {
    callId: string;
    turnId: string;
    turnSeq?: number;
    tone?: { emotion?: string; hint?: string };
  };
  /** Internal provenance for API last-turn rebuilds, never client-controlled. */
  parentGenerationId?:string;
  conversationId: string;
  /** manual 模式的用户显式 query；auto/off 时后端忽略。 */
  manualMemoryQuery?: string;
  /** 仅历史分支创建的新 conversation 可传；普通后续消息不得设置。 */
  forkedFromCcSessionId?: string;
  /**
   * 显式 Trigger message_ids（5.3 Review 语义）：
   * - 缺省（undefined）→ 自动 per-message 未答复判定；
   * - 显式空数组 `[]` → `409 invalid_state`（禁止静默退回自动模式）；
   * - 非空数组 → 显式 Trigger（过滤后为空同样 409）。
   */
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
  timings?: {
    context_assemble_ms?: number;
    memory_recall_ms?: number;
  };
}
