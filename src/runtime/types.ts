import type { ChatEventType, ChatEventPayloadMap } from '../events/types.js';

/**
 * 5.0 Chat Runtime canonical types（Chat Core 层统一契约）。
 *
 * Chat Runtime 是核心层；External 是 adapter（src/external/types.ts 依赖本文件并 re-export 保 4.9 兼容）。
 * Chat Core（ContextAssembler / Generation 编排 / 生命周期）只依赖本文件，不得反向依赖 External。
 * 与 wire 协议（src/external/protocol.ts）分离：Runtime 只见本地 canonical ID，不见 Provider/External
 * 原始协议细节。5.8 / 5.9 的 OpenRouter / GLM Runtime 直接消费/产出本文件类型。
 */

/** 稳定内部运行状态（施工提示词 §十三 五态）。 */
export type RuntimeRunStatus = 'pending' | 'running' | 'completed' | 'aborted' | 'error';

/**
 * Runtime 归一化事件输出目标：既有 9 个业务 ChatEvent（src/events/types.ts 单一事件结构）。
 * ping 属 transport，不由 Runtime 生成（施工提示词 §十）。
 * 5.4 编排将其接到 StreamEventWriter.write（appendNext）；本阶段用测试 capture sink 证明映射。
 */
export type AdapterEventSink = <T extends ChatEventType>(
  type: T,
  payload: ChatEventPayloadMap[T],
) => void | Promise<void>;

/**
 * Gate 4a §5.2：所选模型的附件输入能力（归一化，Chat Core 层消费）。
 * 首选 `provider_model.input_modalities`；Provider adapter 可保守覆盖（只缩不扩）；未知按不支持。
 */
export interface AttachmentCapabilities {
  /** 是否接受原生 image 输入。 */
  image: boolean;
  /** 是否接受原生 file 输入（PDF/文档）。 */
  file: boolean;
  /** 是否接受原生 audio 输入。 */
  audio: boolean;
}

/**
 * Gate 4a 归一化内容 part（§5.1 统一消息内容结构）。有序 content parts 的载体：
 * - 纯文本消息继续用 `NormalizedInputMessage.content: string`（向后兼容，旧 messages 仍当纯 text）；
 * - 附件消息在 `content`（文字部分，可为 ''）之外，以 `parts` 承载**有序非文本 content parts**；
 * - **Chat Core 层定义**，不含 Provider 私有 wire 形态（image_url / input_audio / base64 等
 *   出站映射归 Gate 4b）；`attachmentId` 为本地 canonical 附件 ID，字节永远经受鉴权 content 端点读取。
 */
export type NormalizedContentPart =
  | { type: 'text'; text: string }
  | {
      type: 'image';
      attachmentId: string;
      mimeType: string;
      filename?: string;
      /** 完整性校验和（快照冻结用；Gate 4b 执行期校验「历史快照与磁盘一致」）。 */
      sha256?: string;
      metadata?: Record<string, unknown>;
      /**
       * Gate 4b：附件字节数（`attachment_asset.size_bytes`）。SSE 附件元数据
       * `size_bytes` 用（`generation.started.input_attachments`）；冻结进快照（加法字段）。
       */
      sizeBytes?: number;
      /**
       * Gate 4b：出站 wire 内容（data URL，如 `data:image/png;base64,...`）。
       * **仅生命周期执行期瞬态填充**（image/file/audio 需要真实字节时从附件存储临时编码）；
       * 绝不落库 / 日志 / SSE——`generation_attachment_link.snapshot.content_part` 冻结时缺省。
       */
      dataUrl?: string;
    }
  | {
      type: 'file';
      attachmentId: string;
      mimeType: string;
      filename: string;
      sha256?: string;
      metadata?: Record<string, unknown>;
      sizeBytes?: number;
      dataUrl?: string;
    }
  | {
      type: 'audio';
      attachmentId: string;
      mimeType: string;
      filename?: string;
      sha256?: string;
      metadata?: Record<string, unknown>;
      sizeBytes?: number;
      dataUrl?: string;
    }
  | {
      type: 'derived_text';
      attachmentId: string;
      source: 'pdf' | 'audio' | 'placeholder' | 'text_file';
      /** Private immutable extracted source when wire text is an explicit reference. */
      sourceText?:string;
      text: string;
      sha256?: string;
      /** 展示名（original_name，已清洗；SSE 附件元数据用）。 */
      filename?: string;
      /** 附件字节数（`attachment_asset.size_bytes`；SSE 附件元数据用）。 */
      sizeBytes?: number;
      /** 所用派生文本版本（快照冻结：`attachment_derivative.id`；retry 不重读最新派生结果）。 */
      derivativeId?: string;
      /**
       * §5.2：采用派生文本降级时的显式标记（响应/消息元数据可据此提示用户）——**不静默、不冒充原生能力**。
       * 冻结进 `generation_attachment_link.snapshot.content_part`，retry 后仍可审计。
       */
      processing_mode: 'derived_text';
      metadata?: Record<string, unknown>;
    };

/** 是否附件引用类 content part（text 除外——text part 不进 `parts`，见 NormalizedInputMessage 注释）。 */
export function isAttachmentContentPart(
  part: NormalizedContentPart,
): part is Exclude<NormalizedContentPart, { type: 'text'; text: string }> {
  return part.type !== 'text';
}

/**
 * Gate 4a 文本化兜底：把有序 content parts 序列化为纯文本（**不是 Provider wire 映射**——那归 Gate 4b）。
 * 用途：
 * - 各 Runtime `buildMessages` 对**不消费 parts 的旧路径**保证「附件不被静默丢弃、内容不为空」：
 *   derived_text → 提取文本原样进文字；image/file/audio → 稳定占位标记（不伪造原生能力）；
 * - Gate 4b 将用真正的多模态 wire content parts 替换本函数在 runtime 中的使用。
 * 返回 undefined（纯文本消息 → 调用方用 `m.content`）。
 */
export function contentPartsToText(m: NormalizedInputMessage): string | undefined {
  if (m.parts === undefined || m.parts.length === 0) return undefined;
  const lines: string[] = [];
  if (m.content !== '') lines.push(m.content);
  for (const p of m.parts) {
    switch (p.type) {
      case 'derived_text':
        if (p.text !== '') lines.push(p.text);
        break;
      case 'image':
        lines.push(`[image:${p.filename ?? p.attachmentId}]`);
        break;
      case 'file':
        lines.push(`[file:${p.filename}]`);
        break;
      case 'audio':
        lines.push(`[audio:${p.filename ?? p.attachmentId}]`);
        break;
      case 'text':
        lines.push(p.text);
        break;
    }
  }
  return lines.join('\n');
}

/** 消息有效文本（Gate 4a runtime 兜底：parts 存在 → 文本化；否则原 content）。 */
export function messageTextContent(m: NormalizedInputMessage): string {
  return contentPartsToText(m) ?? m.content;
}

/** 输入：ContextAssembler 产出的完整 Model Context（因果顺序）。 */
export interface NormalizedInputMessage {
  /** Private provenance for already-rendered recall; wire adapters do not transmit this metadata. */
  recallReferences?: import('../context/recall-dedup.js').RecallContextEntry[];
  /** Private authored prose prior to system prefixes, recall references, or notices; never transmitted on wire. */
  sourceContent?: string;
  /** Private frozen time context rendered onto model copy only; never transmitted as wire field. */
  timeContext?: import('../context/message-time.js').FrozenTimeContextV1;
  /** Frozen chronological output/tool frames belonging to this historical user turn. */
  historyAfter?: NormalizedToolContextMessage[];
  /** 本地 canonical message_id（Backend 所有；透传至 wire `message_id`）。 */
  messageId: string;
  role: 'user' | 'assistant' | 'system';
  /** 纯文本内容（纯文本消息的唯一内容；附件消息为文字部分，可为 ''）。向后兼容。 */
  content: string;
  /** Gate 4a：有序内容 parts（非文本附件）。纯文本消息缺省（undefined = 旧行为）。 */
  parts?: NormalizedContentPart[];
  isTrigger?: boolean;
}

/**
 * retry 工具结果重用上下文（6-6）：由父代 completed `tool_call` 行重建的助手工具上下文，
 * 注入子代模型请求（D3 确认通道：独立字段，**不扩展** `NormalizedInputMessage.role`）。
 * 按 call_seq 序展开为 `assistant tool_calls → tool 结果` 对；仅 completed 结果进入
 * （failed / cancelled 不入上下文，6.2 允许重新执行）。
 */
export type NormalizedToolContextMessage =
  | {
      role: 'assistant';
      /** 中间轮 assistant 文本（重建时通常无——中间 assistant tool_calls 消息不落 conversation message，§13 #9）。 */
      content?: string | null;
      toolCalls: Array<{
        /** 本地 canonical tool_call_id（Backend 所有）。 */
        toolCallId: string;
        toolName: string;
        arguments?: unknown;
      }>;
    }
  | {
      role: 'tool';
      /** 对应 assistant.toolCalls[i].toolCallId。 */
      toolCallId: string;
      /** 结果摘要（≤8KB，6-8）JSON 字符串；完整结果经 GET /tool-calls/:id 取。 */
      content: string;
    };

/** Tool 声明（仅声明；执行归 Chat Backend Tool Runtime，第六关）。与 wire ExternalToolDeclaration 同构。 */
export interface RuntimeToolDeclaration {
  /** Private explicit file-creation grant revision, excluded from provider/MCP schemas. */
  artifact_grant_version?: number;
  /** Private frozen toolbox grants; never expose in Provider/CLI/public declarations. */
  toolbox_catalog?: RuntimeToolDeclaration[];
  /** Internal immutable per-Generation Skill grants; never sent as Provider schema or CLI files. */
  skill_catalog?: import('../skills/service.js').SkillGrant[];
  name: string;
  description?: string;
  parameters?: unknown;
  /**
   * 6.5 内部元数据（**不进 Provider wire**——buildToolsField 只取 name/description/parameters，
   * 见 openrouter/glm runtime）：工具实现类别。MCP 工具为 'mcp'；内置（web_search）缺省（sink 按 builtin）。
   * 由 tool-set 从 `mcp_server.cached_tools` 归一化时附加，冻结进 `runtime_snapshot.tools`；
   * runToolRound 据此填充 `tool.started` 的 tool_kind / mcp_server_id，并传给 executor 做归属校验。
   */
  tool_kind?: 'builtin' | 'mcp';
  /** 6.5 内部元数据（不进 Provider wire）：MCP server 归属（仅 tool_kind='mcp'）。 */
  mcp_server_id?: string;
  /**
   * 8.0（8-3，只标注不门禁）：声明级只读标注——来自 MCP `annotations.readOnlyHint`（tools/list
   * 原样归一化）。**仅作声明**，执行器不据此门禁（8-3：Agent 工具集即权限边界 + ctx.agentId 贯通，
   * 不做 per-agent 权限矩阵）；与 tool_kind / mcp_server_id 同为内部元数据，不进 Provider wire。
   */
  read_only_hint?: boolean;
}

export interface NormalizedGenerateRequest {
  realtimeCall?: boolean;
  /** Trusted isolated reading context may deliberately finish silently with a reliable stop. */
  backgroundReading?:boolean;
  /** Internal wakeup keeps its existing response quota; never a model permission. */
  backgroundWakeup?:boolean;
  maintenanceTask?:boolean;
  requestId?: string;
  contextTokenBudget?:number;
  /** Local input-planning reserve; not a default wire output ceiling for normal API chat. */
  outputTokenReserve?:number;
  /** 本地 canonical generation_id（Backend 所有）。 */
  generationId: string;
  conversationId: string;
  agentId: string;
  model: string;
  systemPrompt: string;
  messages: NormalizedInputMessage[];
  tools?: RuntimeToolDeclaration[];
  /**
   * 6.1：retry 工具结果重用上下文（6-6）——子代 Generation 由父代 completed `tool_call` 行重建，
   * 沿 parent 链按 call_seq 序展开。仅 retry child 且祖先有 completed 工具时存在。
   * 与 `tools`（工具**声明**，6.2 从 `snapshot.tools` 组装）不同——本字段是工具**执行结果上下文**（数据）。
   */
  toolContext?: NormalizedToolContextMessage[];
  /** runtime 参数（透传至 wire `params`；Mock 可读 mock_scenario / mock_fault，4.9 测试开关）。 */
  params?: Record<string, unknown>;
  stream?: boolean;
}

/** 归一化 Usage（§十四）：accuracy 标记 source/confidence；unavailable 不伪造成 0。 */
export interface NormalizedUsage {
  inputTokens?: number | null;
  outputTokens?: number | null;
  totalTokens?: number | null;
  accuracy: 'official' | 'estimated' | 'unavailable';
  derivedFields?: string[];
  estimatedFields?: string[];
  costAmount?: number | null;
  currency?: string | null;
  provider?: string | null;
  credits?: string | null;
  runtimeElapsedMs?: number | null;
  contextUsagePercent?: number | null;
  usageProvenance?: Record<string, unknown> | null;
  [k: string]: unknown;
}

/** 归一化 Quota（§十五）：supported 或明确 unsupported；unsupported 不得判 Runtime 失败。 */
export interface NormalizedQuota {
  supported: boolean;
  available?: boolean;
  remaining?: number | null;
  limit?: number | null;
  resetAt?: string | null;
  /** Gate 7 generic quota windows; opaque additive vendor fields are preserved. */
  windows?: Array<Record<string, unknown>>;
  stale?: boolean;
  observedAt?: string;
  source?: string;
  reason?: string;
}

/** `stream:false` generate 的归一化结果。 */
export interface NormalizedGenerateResult {
  status: 'completed';
  /** Provider/External 原始 id（仅作 mapping / 外部追踪）。 */
  externalMessageId: string;
  /** 本地 canonical message_id（Runtime/Adapter 代表 Backend 分配；Provider/External 只拥有 external id）。 */
  messageId: string;
  content: string;
  /** Public provider reasoning/summary, separate from the final answer. */
  reasoning?: string;
  usage: NormalizedUsage;
}

/** Tool 调用（Runtime/Adapter 分配给本地 canonical tool_call_id，映射 external id）。 */
export interface NormalizedToolCall {
  toolCallId: string;
  externalToolCallId: string;
  toolName: string;
  arguments?: unknown;
  /** 6.1：同代幂等键（应用层去重，D2；缺省不去重）。tool-loop 决定是否提供。 */
  idempotencyKey?: string;
  /**
   * 6.5 内部元数据（声明来源，runToolRound 从冻结 `req.tools` 解析后填充；executor 消费做归属校验）：
   * 工具实现类别。MCP 工具为 'mcp'——用于"声明了但 registry 未注册（server 删除/未水合/冲突）→ mcp_error
   * 而非 tool_not_found"（6-5 / 确认 7）。
   */
  toolKind?: string;
  /** 6.5 内部元数据：声明冻结的 MCP server 归属（仅 MCP 工具）；executor 校验与 handler 归属一致，不一致 → mcp_error。 */
  mcpServerId?: string;
}

export interface NormalizedToolResult {
  status: 'completed' | 'failed';
  result?: unknown;
  error?: { code?: string; message?: string };
}

/**
 * Tool 执行上下文（6.0 · §15 施工前确认 ③：`execute` 加法扩展的第二可选参）。
 * Runtime 传 `deps.signal` 为 `ctx.signal` 实现 abort 贯通（5.5 契约延伸到工具执行）；
 * 5.0 既有单参调用（如 External adapter 的 tool 闭环）向后兼容，无需改动。
 */
export interface ToolExecContext {
  /** generation-scoped 本地取消信号（已在工具开始前 aborted → executor 不调用 handler）。 */
  signal?: AbortSignal;
  /** 执行归属 Agent（Agent 工具集即权限边界 6-2；追溯用）。 */
  agentId?: string;
  generationId?: string;
  conversationId?: string;
  interactive?: boolean;
}

/** Tool 执行桥接（§七）：Backend 侧 Tool Runtime / Mock Executor。 */
export interface ToolExecutor {
  execute(toolCall: NormalizedToolCall, ctx?: ToolExecContext): Promise<NormalizedToolResult> | NormalizedToolResult;
}

/** `stream()` 返回的归一化运行结果。 */
export interface StreamResult {
  status: 'completed' | 'aborted' | 'error';
  /** 本地 message_ids（全部气泡）。 */
  messageIds: string[];
  usage?: NormalizedUsage | null;
  error?: { code: string; message: string } | null;
}

/** 运行级健康状态（canonical；External status 经 adapter 归一化为 camelCase）。 */
export interface RuntimeHealthStatus {
  status: 'ok' | 'degraded' | 'error';
  service: string;
  version?: string;
  activeRuns?: number;
}
