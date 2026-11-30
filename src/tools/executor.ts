import { redactSecretText } from '../secret/redact.js';
import type {
  NormalizedToolCall,
  NormalizedToolResult,
  ToolExecContext,
  ToolExecutor,
} from '../runtime/types.js';
import { ToolRegistry, type RegisteredTool } from './registry.js';
import {
  TOOL_TIMEOUT_DEFAULT_MS,
  type ToolHandlerContext,
  type ToolRequest,
  type ToolResult,
} from './types.js';

/**
 * 6.0 统一 ToolExecutor 实现（装配进 `RuntimeStreamDeps.toolExecutor`，6.2 接线）。
 *
 * 职责（6.0 骨架：**纯执行**，不写 tool_call 行 / 事件——持久化归 6.1 lifecycle sink，
 * §15 施工前确认 ②：ToolExecutor 纯执行、工具跨网络期间不持 DB 锁）：
 * - 接收 `NormalizedToolCall` → 解析本地 canonical tool_call_id / tool_name / arguments
 *   → 查 ToolRegistry → 执行 handler → 返回 `NormalizedToolResult`；
 * - 未注册 tool_name → 明确 `tool_not_found`；
 * - handler 抛错 → `tool_error`（消息经 redactSecretText 脱敏，Secret 不入错误体）；
 * - 超时（默认 TOOL_TIMEOUT_DEFAULT_MS）→ `tool_error`；
 * - `ctx.signal`（generation-scoped 取消，5.5 贯通）abort → `tool_error`（不挂起）；
 *   进入时已 aborted → 不调用 handler 直接返回。
 *
 * 取消语义边界：abort 期间的 tool_call 行终态 `cancelled` 归 6.1 lifecycle sink
 * （`cancelled` 与 `generation.aborted` 同事务，§13 #7）；executor 只把"未完成/被取消"
 * 归一化为 failed + `tool_error`，不做行状态决策。
 */
export interface UnifiedToolExecutorOptions {
  registry: ToolRegistry;
  /** 每工具默认超时（ms）；缺省 TOOL_TIMEOUT_DEFAULT_MS（30s）。 */
  defaultTimeoutMs?: number;
  /** 错误文本脱敏函数（缺省 redactSecretText）。 */
  redact?: (text: string) => string;
}

function toMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  return 'tool execution failed';
}

export class UnifiedToolExecutor implements ToolExecutor {
  private readonly registry: ToolRegistry;
  private readonly defaultTimeoutMs: number;
  private readonly redact: (text: string) => string;

  constructor(options: UnifiedToolExecutorOptions) {
    this.registry = options.registry;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? TOOL_TIMEOUT_DEFAULT_MS;
    this.redact = options.redact ?? redactSecretText;
  }

  async execute(toolCall: NormalizedToolCall, ctx?: ToolExecContext): Promise<NormalizedToolResult> {
    const entry = this.registry.resolve(toolCall.toolName, toolCall.mcpServerId);
    if (entry === undefined) {
      // 6.5（确认 7）：MCP 工具未注册（server 已删除 / 未水合 / 同名冲突 fail-closed / 停用后未保留）
      // → mcp_error（6-5 工具级错误），不得暴露为普通 tool_not_found。内置/未知工具保持 tool_not_found。
      if (toolCall.toolKind === 'mcp') {
        return {
          status: 'failed',
          error: {
            code: 'mcp_error',
            message: `MCP tool 不可用: ${toolCall.toolName}（server 已删除 / 未发现 / 同名冲突）`,
          },
        };
      }
      return { status: 'failed', error: { code: 'tool_not_found', message: `tool not found: ${toolCall.toolName}` } };
    }
    // 6.5：声明冻结归属（snapshot 中 mcp_server_id）与 registry 实现归属不一致（快照来自已停用/删除
    // 的 server，而该名当前由另一 server 注册）→ mcp_error，绝不执行到错误的 server（确认 7）。
    if (toolCall.mcpServerId !== undefined && entry.mcpServerId !== undefined && toolCall.mcpServerId !== entry.mcpServerId) {
      return {
        status: 'failed',
        error: { code: 'mcp_error', message: `MCP tool ${toolCall.toolName} 不再由声明所属的 server 提供` },
      };
    }
    // 声明为 MCP 但注册实现非 mcp（内置名被占用等防御）→ mcp_error。
    if (toolCall.toolKind === 'mcp' && entry.kind !== 'mcp') {
      return {
        status: 'failed',
        error: { code: 'mcp_error', message: `MCP tool ${toolCall.toolName} 与注册实现类型不符` },
      };
    }

    const externalSignal = ctx?.signal;
    if (externalSignal !== undefined && externalSignal.aborted) {
      // 进入时已 aborted（abort CAS 赢于 outbound 之前）→ 不调用 handler。
      return { status: 'failed', error: { code: 'tool_error', message: 'tool execution aborted before start' } };
    }

    // 每工具独立 AbortController：外部 signal 联动 + 超时联动（fetch 类 handler 可经 signal 中断）。
    const controller = new AbortController();
    const onExternalAbort = (): void => controller.abort();
    if (externalSignal !== undefined) externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    let remainingMs = this.defaultTimeoutMs;
    let startedAt = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const armTimer = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      if (controller.signal.aborted) return;
      startedAt = Date.now();
      timer = setTimeout(() => controller.abort(), Math.max(1, remainingMs));
    };
    armTimer();

    let pauseDepth = 0;
    const pauseTimeout = async <T>(fn: () => Promise<T>): Promise<T> => {
      pauseDepth += 1;
      if (pauseDepth === 1 && timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
        remainingMs = Math.max(1, remainingMs - (Date.now() - startedAt));
      }
      try {
        return await fn();
      } finally {
        pauseDepth -= 1;
        if (pauseDepth === 0 && !controller.signal.aborted) {
          armTimer();
        }
      }
    };

    const handlerCtx: ToolHandlerContext = {
      signal: controller.signal,
      toolCallId: toolCall.toolCallId,
      agentId: ctx?.agentId,
      mcpServerId: entry.mcpServerId,
      timeoutMs: this.defaultTimeoutMs,
      generationId: ctx?.generationId,
      conversationId: ctx?.conversationId,
      interactive: ctx?.interactive,
      pauseTimeout,
    };

    try {
      return await this.raceWithAbort(this.invoke(entry, toolCall, handlerCtx), controller.signal, () => {
        // controller 被 abort：区分外部 signal 取消 vs 超时（均归一化为 tool_error，6-5）。
        const abortedByExternal = externalSignal?.aborted ?? false;
        return abortedByExternal
          ? { status: 'failed', error: { code: 'tool_error', message: 'tool execution aborted' } }
          : { status: 'failed', error: { code: 'tool_error', message: `tool timed out after ${this.defaultTimeoutMs}ms` } };
      });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (externalSignal !== undefined) externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }

  /** 调用 handler（异常 → 归一化 failed + tool_error，invoke 永不 reject）。 */
  private async invoke(entry: RegisteredTool, toolCall: NormalizedToolCall, ctx: ToolHandlerContext): Promise<ToolResult> {
    const req: ToolRequest = { toolName: toolCall.toolName, arguments: toolCall.arguments };
    try {
      return await entry.handler(req, ctx);
    } catch (err) {
      return { status: 'failed', error: { code: 'tool_error', message: this.redact(toMessage(err)) } };
    }
  }

  /**
   * 在 handler promise 与 controller.signal abort 之间竞速：handler 先 settle → 返回其结果；
   * signal abort 先到 → 返回 `makeAbortedResult`（不等待 handler 结束，超时即释放调用方）。
   * handler 仍在后台运行（fetch 类 handler 经 signal 中断；非中断型 handler 结果被丢弃，不产生未处理 rejection）。
   */
  private async raceWithAbort(
    promise: Promise<ToolResult>,
    signal: AbortSignal,
    makeAbortedResult: () => ToolResult,
  ): Promise<ToolResult> {
    if (signal.aborted) return makeAbortedResult();
    return new Promise<ToolResult>((resolve) => {
      const onAbort = (): void => {
        signal.removeEventListener('abort', onAbort);
        resolve(makeAbortedResult());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (v) => {
          signal.removeEventListener('abort', onAbort);
          resolve(v);
        },
        () => {
          // invoke 已捕获 handler 异常，此分支为防御；按 tool_error 归一化，不泄漏原始错误。
          signal.removeEventListener('abort', onAbort);
          resolve({ status: 'failed', error: { code: 'tool_error', message: 'tool execution failed' } });
        },
      );
    });
  }
}
