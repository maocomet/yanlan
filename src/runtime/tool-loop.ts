import{modelToolResult}from'../context/tool-transcript.js';
import { ulid } from '../types/ulid.js';
import type {
  AdapterEventSink,
  NormalizedToolCall,
  NormalizedToolContextMessage,
  NormalizedToolResult,
  RuntimeToolDeclaration,
  ToolExecutor,
} from './types.js';

/**
 * 6.2 工具循环共享 helper（OpenRouter / GLM 共用；§6.2 顺序书「可提取 src/runtime/tool-loop.ts」）。
 *
 * 职责：
 * - `ToolCallAccumulator`：流式 `delta.tool_calls[i]` 分片按 `index` 累积（OpenAI 兼容，两 Provider 同构），
 *   累积完成后按 index 升序产出完整工具调用（`function.arguments` 为 JSON 分片拼接后解析；
 *   解析失败保留原始字符串，防御）；
 * - `runToolRound`：对一批完整工具调用执行「`tool.started` → `deps.toolExecutor.execute` →
 *   `tool.completed` → 构造 assistant+tool 消息对」；结果按冻结预算完整回放，
 *   完整原始结果经 GET /tool-calls/:id 取；
 * - `toolContextToWireMessages`：把 6.1 retry 通道的 `NormalizedToolContextMessage[]`
 *   （父代 completed 工具结果，D3）转换为 OpenAI 兼容 wire 消息，供 `buildMessages` 追加。
 *
 * 边界（遵循既有硬约束）：
 * - **纯执行/消息构造，无 DB、无事件语义新增**；`tool.started / tool.completed` 事件经 sink 落库
 *   与 tool_call 行生命周期归 6.1 lifecycle sink（§15 ②）；
 * - `tool_kind / mcp_server_id` 本阶段不处理（6.2 确认：缺省 builtin；MCP 来源留 6.5）；
 * - `signal` 贯通（§15 ③）：工具执行期 abort → executor 归一化 failed + `tool_error`，
 *   本层返回 `aborted: true` 供调用方**不 re-POST**（唯一 `generation.aborted` 由调用方 emit）。
 *
 * 依赖方向：本文件属 Chat Runtime 核心层，import `../tools/`（constants + summarize，纯无环）；
 * 不 import External / Provider 协议。
 */
export { MAX_TOOL_ROUNDS } from '../tools/types.js';

/** 单条 `delta.tool_calls[i]` 分片（OpenAI 兼容；字段可选，按实际增量）。 */
export interface ToolCallDeltaFragment {
  id?: string | null;
  type?: string | null;
  /** `function.name` 流式片段。 */
  name?: string | null;
  /** `function.arguments` 流式 JSON 片段。 */
  arguments?: string | null;
}

/** 累积完成的工具调用（`arguments` 已解析；`rawArguments` 为原始 JSON 串，round-trip 用）。 */
export interface AccumulatedToolCall {
  index: number;
  /** Provider 外部 tool_call_id（round 消息引用同一 id）。 */
  id: string;
  /** 累积后完整 tool_name。 */
  name: string;
  /** 累积后 `function.arguments` 原文（JSON 字符串）。 */
  rawArguments: string;
  /** JSON.parse 结果；解析失败 → 原始字符串（防御）；空 → undefined。 */
  arguments: unknown;
  type?: string;
}

/** 解析累积 arguments：空 → undefined；JSON 解析成功 → 对象；失败 → 保留原始字符串（防御）。 */
function parseAccumulatedArguments(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === '') return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

/**
 * 流式 `delta.tool_calls` 分片累积器（纯函数，无 IO）。
 * 按 `index` 聚合：`id` / `type` 取首段（通常首段携带），`name` / `arguments` 逐段拼接。
 */
export class ToolCallAccumulator {
  private readonly byIndex = new Map<
    number,
    { id: string; name: string; rawArguments: string; type?: string }
  >();

  push(index: number, fragment: ToolCallDeltaFragment): void {
    const cur = this.byIndex.get(index) ?? { id: '', name: '', rawArguments: '', type: undefined };
    if (typeof fragment.id === 'string' && fragment.id !== '') cur.id = fragment.id;
    if (typeof fragment.name === 'string') cur.name += fragment.name;
    if (typeof fragment.arguments === 'string') cur.rawArguments += fragment.arguments;
    if (typeof fragment.type === 'string' && fragment.type !== '') cur.type = fragment.type;
    this.byIndex.set(index, cur);
  }

  hasAny(): boolean {
    return this.byIndex.size > 0;
  }

  /** 全部已完成工具调用，按 index 升序（并行多工具顺序执行语义，6.1 D2）。 */
  complete(): AccumulatedToolCall[] {
    return [...this.byIndex.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([index, c]) => ({
        index,
        id: c.id,
        name: c.name,
        rawArguments: c.rawArguments,
        arguments: parseAccumulatedArguments(c.rawArguments),
        type: c.type,
      }));
  }
}

/** 工具轮执行依赖（与 `RuntimeStreamDeps` 子集对齐；`signal` 贯通 abort）。 */
export interface ToolRoundDeps {
  generationId: string;
  agentId: string;
  sink: AdapterEventSink;
  toolExecutor?: ToolExecutor;
  signal?: AbortSignal;
  /**
   * 6.5 冻结工具声明（runtime 把 `req.tools` 传入；即 `snapshot.tools` 冻结值）：
   * 按 tool_name 解析 `tool_kind` / `mcp_server_id` 内部元数据，填充 `tool.started` 事件
   * 与传给 executor 的 `NormalizedToolCall`（供归属校验 / mcp 感知 not-found）。
   * 缺省 / 声明无元数据（内置 web_search）→ 事件不带 tool_kind（sink 缺省 builtin），
   * 5.x / 6.2 既有路径零行为变化。
   */
  tools?: RuntimeToolDeclaration[];
  /** Only persisted built-in maintenance completion may end the internal loop. */
  maintenanceTask?: boolean;
}

/** 工具轮执行结果。 */
export interface ToolRoundOutcome {
  /** 追加到下一轮 messages 的 OpenAI 兼容 wire 消息（assistant tool_calls + tool 结果对）。 */
  messages: Array<Record<string, unknown>>;
  /** 执行期间是否被 generation-scoped signal 取消（调用方据此**不 re-POST**）。 */
  aborted: boolean;
  maintenanceFinished?: boolean;
}

/**
 * 执行一批工具调用（index 升序，顺序执行，6.1 D2）：
 * 每个工具：`tool.started` → execute → `tool.completed`（带摘要结果 / tool_error）→
 * 构造 assistant（tool_calls，wire 用 external id + 原始 arguments 串）+ tool（摘要结果）消息对。
 * `tool_kind / mcp_server_id` 不随事件携带（6.2 确认：sink 缺省 builtin；MCP 来源留 6.5）。
 * 未装配 toolExecutor → `tool_error`（fail-closed 回灌模型，模型决定继续 / 收尾，6-5）。
 */
export async function runToolRound(calls: AccumulatedToolCall[], deps: ToolRoundDeps): Promise<ToolRoundOutcome> {
  const messages: Array<Record<string, unknown>> = [];
  let maintenanceFinished = false;
  const abortedAtStart = deps.signal?.aborted === true;
  // 6.5：从冻结声明构建 tool_name → {tool_kind, mcp_server_id} 内部元数据映射（仅携带元数据的声明入表）。
  const metaByName = new Map<string, { toolKind?: string; mcpServerId?: string }>();
  if (deps.tools !== undefined) {
    for (const t of deps.tools) {
      if (t.tool_kind !== undefined || t.mcp_server_id !== undefined) {
        metaByName.set(t.name, { toolKind: t.tool_kind, mcpServerId: t.mcp_server_id });
      }
    }
  }
  for (const call of calls) {
    // abort 已发生 → 不再执行 / 不产生新事件（调用方随后 emit generation.aborted）。
    if (abortedAtStart || deps.signal?.aborted === true) break;
    const localToolCallId = ulid();
    const meta = metaByName.get(call.name);
    const toolKind = meta?.toolKind;
    const mcpServerId = meta?.mcpServerId;
    await deps.sink('tool.started', {
      generation_id: deps.generationId,
      tool_call_id: localToolCallId,
      tool_name: call.name,
      arguments: call.arguments,
      ...(toolKind !== undefined ? { tool_kind: toolKind } : {}),
      ...(mcpServerId !== undefined ? { mcp_server_id: mcpServerId } : {}),
    });
    let result: NormalizedToolResult;
    if (deps.toolExecutor !== undefined) {
      try {
        const toolCall: NormalizedToolCall = {
          toolCallId: localToolCallId,
          externalToolCallId: call.id,
          idempotencyKey: call.id || localToolCallId,
          toolName: call.name,
          arguments: call.arguments,
          ...(toolKind !== undefined ? { toolKind } : {}),
          ...(mcpServerId !== undefined ? { mcpServerId } : {}),
        };
        result = await deps.toolExecutor.execute(toolCall, {
          signal: deps.signal,
          agentId: deps.agentId,
          generationId: deps.generationId,
          interactive: !deps.maintenanceTask,
        });
      } catch {
        result = { status: 'failed', error: { code: 'tool_error', message: 'tool executor threw' } };
      }
    } else {
      result = { status: 'failed', error: { code: 'tool_error', message: 'no tool executor configured' } };
    }
    const modelResult=modelToolResult(result.result??result.error??null,localToolCallId,result.status);
    await deps.sink('tool.completed', {
      model_result:modelResult,
      generation_id: deps.generationId,
      tool_call_id: localToolCallId,
      tool_name: call.name,
      status: result.status,
      ...(result.status === 'completed' ? { result: result.result } : { error: result.error }),
    });
    if(deps.maintenanceTask && call.name==='maintenance_finish' && toolKind==='builtin' && result.status==='completed' && result.result && typeof result.result==='object' && (result.result as Record<string,unknown>).saved===true)maintenanceFinished=true;
    // assistant + tool 消息对（OpenAI 兼容 wire）：assistant 用 external id + 原始 arguments 串
    // round-trip；tool 结果完整回放，由请求预算检查控制。
    messages.push({
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: call.rawArguments },
        },
      ],
    });
    messages.push({
      role: 'tool',
      tool_call_id: call.id,
      content:modelResult,
    });
  }
  return { messages, aborted: deps.signal?.aborted === true, ...(maintenanceFinished?{maintenanceFinished:true}:{}) };
}

/** `NormalizedToolContextMessage.arguments` → OpenAI wire `function.arguments` JSON 串。 */
function serializeToolCallArguments(args: unknown): string {
  if (typeof args === 'string') return args;
  try {
    return JSON.stringify(args ?? {});
  } catch {
    return '{}';
  }
}

/**
 * 把 6.1 retry 通道的 `NormalizedToolContextMessage[]`（父代 completed 工具结果，D3）转换为
 * OpenAI 兼容 wire 消息（assistant tool_calls + tool 结果对），供 `buildMessages` 追加到
 * messages 末尾。无 toolContext → 返回空数组（调用方零影响，5.x 回归安全）。
 */
export function toolContextToWireMessages(context: NormalizedToolContextMessage[]): Array<Record<string, unknown>> {
 return context.map(m=>m.role==='tool'?{role:'tool',tool_call_id:m.toolCallId,content:m.content}:{role:'assistant',content:m.content??null,...(m.toolCalls.length?{tool_calls:m.toolCalls.map(tc=>({id:tc.toolCallId,type:'function',function:{name:tc.toolName,arguments:serializeToolCallArguments(tc.arguments)}}))}:{})});
}
