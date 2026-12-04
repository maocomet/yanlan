import { AppError } from '../errors/AppError.js';
import { completionDiagnostics } from '../runtime/completion-diagnostics.js';
import type { ChatRuntime, RuntimeStreamDeps } from '../runtime/interface.js';
import type {
  AdapterEventSink,
  NormalizedGenerateRequest,
  NormalizedGenerateResult,
  NormalizedUsage,
  RuntimeHealthStatus,
  RuntimeRunStatus,
  StreamResult,
} from '../runtime/types.js';
import { ulid } from '../types/ulid.js';
import { KIRO_WAKEUP_SILENT } from '../wakeup/trigger.js';
import type { KiroProcessManager } from './process-manager.js';
import { KiroAcpError } from './protocol.js';
import {
  buildKiroPromptText,
  KiroSessionCoordinator,
  type FrozenKiroSessionPlan,
} from './session-coordinator.js';
import { agentWorkspaceDir } from './steering.js';

export interface KiroAcpRuntimeOptions {
  processManager: KiroProcessManager;
  coordinator?: KiroSessionCoordinator;
  checkLiveAuthorization?: (agentId: string, toolName: string, args?: unknown, generationId?: string) => Promise<boolean>;
  onKiroControl?: (event: { type: 'context.compacted'; generationId: string; reason: string }) => Promise<void> | void;
}

function mapKiroStopReasonToFinishReason(stopReason: string | null | undefined): string | null {
  switch (stopReason) {
    case 'end_turn':
      return 'stop';
    case 'max_tokens':
      return 'max_tokens';
    case 'cancelled':
      return 'error';
    case 'refusal':
      return 'content_filter';
    default:
      return null;
  }
}

function buildUsageFromTurn(
  credits: string | null,
  elapsedMs: number | null,
  extra: {
    contextUsagePercent?: number | null;
    summarizationThreshold?: number | null;
    compactionDetected?: boolean;
    compactionReason?: string | null;
    sessionCumulativeCredits?: string | null;
    executionId?: string | null;
    turnId?: string | null;
    turnStatus?: string | null;
    permissionDenials?: number;
    permissionApprovals?: number;
  } = {},
): NormalizedUsage {
  return {
    provider: 'kiro-cli',
    inputTokens: null,
    outputTokens: null,
    totalTokens: null,
    reasoningTokens: null,
    cacheReadTokens: null,
    cacheCreationTokens: null,
    costAmount: null,
    currency: null,
    credits,
    runtimeElapsedMs: elapsedMs,
    contextUsagePercent: extra.contextUsagePercent ?? null,
    usageProvenance: {
      source: 'kiro-acp-v3',
      credits_available: credits !== null,
      execution_id: extra.executionId ?? null,
      turn_id: extra.turnId ?? null,
      turn_status: extra.turnStatus ?? null,
      session_cumulative_credits: extra.sessionCumulativeCredits ?? null,
      summarization_threshold: extra.summarizationThreshold ?? null,
      compaction_detected: extra.compactionDetected ?? false,
      compaction_reason: extra.compactionReason ?? null,
      permission_denials: extra.permissionDenials ?? 0,
      permission_approvals: extra.permissionApprovals ?? 0,
    },
    accuracy: credits !== null ? 'official' : 'unavailable',
  };
}

/**
 * Isolated ChatRuntime implementation for Kiro CLI ACP V3.
 */
export class KiroAcpRuntime implements ChatRuntime {
  readonly runtimeType = 'kiro-cli';

  constructor(private readonly opts: KiroAcpRuntimeOptions) {}

  async stream(req: NormalizedGenerateRequest, deps: RuntimeStreamDeps): Promise<StreamResult> {
    if (!this.opts.processManager.isEnabled()) {
      return {
        status: 'error',
        messageIds: [],
        usage: null,
        error: { code: 'provider_unconfigured', message: 'Kiro CLI 提供商当前未启用' },
      };
    }

    if (req.maintenanceTask && !this.opts.processManager.isRotationEnabled()) {
      return {
        status: 'error',
        messageIds: [],
        usage: null,
        error: { code: 'validation_error', message: 'Kiro CLI 当前版本暂不支持后台记忆整理或自动轮换' },
      };
    }

    const hasTools = Boolean(req.tools && req.tools.length > 0);
    if (hasTools && !this.opts.processManager.isToolsEnabled()) {
      return {
        status: 'error',
        messageIds: [],
        usage: null,
        error: { code: 'validation_error', message: 'Kiro CLI 当前版本暂不支持工具或 MCP 调用' },
      };
    }

    const plan = (req.params?.kiro_session ?? undefined) as FrozenKiroSessionPlan | undefined;
    const toolsEnabled = hasTools && this.opts.processManager.isToolsEnabled();
    const cwd = plan?.cwd ?? agentWorkspaceDir(this.opts.processManager.getWorkspaceRoot(), req.agentId, req.conversationId);

    const mode = plan?.mode ?? 'new';
    const readingSummaryIds = req.params?.kiro_pending_summary_ids as string[] | undefined;
    const promptText = buildKiroPromptText(req.messages, mode, req.toolContext, readingSummaryIds);
    if (!promptText.trim()) {
      return {
        status: 'error',
        messageIds: [],
        usage: null,
        error: { code: 'validation_error', message: '消息内容为空，无法发送给 Kiro CLI' },
      };
    }
    const configuredTimeout = Number(req.params?.generation_timeout_ms);
    const turnTimeoutMs =
      Number.isSafeInteger(configuredTimeout) && configuredTimeout >= 1000 && configuredTimeout <= 1800000
        ? configuredTimeout
        : undefined;
    const messageId = ulid();
    const messageIds: string[] = [];
    let messageStarted = false;
    let accumulated = '';
    let resolvedSessionId: string | null = plan?.requestedSessionId ?? null;
    let promptDispatched = false;
    const startedAtMs = Date.now();

    const ensureMessageStarted = async () => {
      if (messageStarted) return;
      messageStarted = true;
      messageIds.push(messageId);
      await deps.sink('message.started', {
        generation_id: req.generationId,
        message_id: messageId,
        seq_in_generation: 1,
      });
    };

    const emitText = async (delta: string) => {
      await ensureMessageStarted();
      await deps.sink('text.delta', {
        generation_id: req.generationId,
        message_id: messageId,
        delta,
      });
    };

    try {
      await deps.sink('generation.started', {
        generation_id: req.generationId,
        agent_id: req.agentId,
        conversation_id: req.conversationId,
        runtime_type: this.runtimeType,
        provider: 'kiro-cli',
        model: req.model,
        started_at: new Date(startedAtMs).toISOString(),
      });

      const turn = await this.opts.processManager.runTurn({
        generationId: req.generationId,
        agentId: req.agentId,
        conversationId: req.conversationId,
        configHash: plan?.configHash,
        mode,
        requestedSessionId: plan?.requestedSessionId ?? null,
        cwd,
        model: req.model,
        systemPrompt: req.systemPrompt,
        promptText,
        buildPromptText: (effectiveMode) => buildKiroPromptText(req.messages, effectiveMode, req.toolContext, readingSummaryIds),
        tools: toolsEnabled ? req.tools : undefined,
        turnTimeoutMs,
        checkLiveAuthorization:
          toolsEnabled && this.opts.checkLiveAuthorization
            ? (toolName, args, generationId) =>
                this.opts.checkLiveAuthorization!(req.agentId, toolName, args, generationId ?? req.generationId)
            : undefined,
        signal: deps.signal,
        beforePrompt: deps.beforePrompt,
        background: req.backgroundReading || req.backgroundWakeup || req.maintenanceTask,
        onSessionResolved: async ({ sessionId, effectiveMode, pid }) => {
          resolvedSessionId = sessionId;
          await this.opts.coordinator?.capture(req.generationId, sessionId, effectiveMode, pid);
        },
        onPromptDispatched: () => {
          promptDispatched = true;
        },
        onTextDelta: async (text) => {
          accumulated += text;
          // Wakeup replies are published only after the runner accepts the terminal result.
          // Withhold text here so a split control marker never enters the message stream.
          if (!req.backgroundWakeup) await emitText(text);
        },
      });

      const elapsedMs = turn.elapsedMs ?? Date.now() - startedAtMs;

      if (deps.signal?.aborted || turn.stopReason === 'cancelled' || ['aborted', 'cancelled'].includes(turn.turnStatus ?? '')) {
        const abortedUsage = buildUsageFromTurn(null, elapsedMs, {
          contextUsagePercent: turn.contextUsagePercent,
          sessionCumulativeCredits: turn.sessionCumulativeCredits,
          executionId: turn.executionId,
          turnId: turn.turnId,
          turnStatus: turn.turnStatus ?? 'aborted',
          permissionDenials: turn.permissionDenials,
          permissionApprovals: turn.permissionApprovals,
        });
        await this.opts.coordinator?.finish(req.generationId, 'aborted', {
          resolvedSessionId: turn.sessionId,
          invalidateSession: turn.promptDispatched,
        });
        await deps.sink('generation.aborted', {
          generation_id: req.generationId,
          status: 'aborted',
          finished_at: new Date().toISOString(),
          usage: abortedUsage,
        });
        return { status: 'aborted', messageIds, usage: abortedUsage };
      }

      const usage = buildUsageFromTurn(turn.credits, elapsedMs, {
        contextUsagePercent: turn.contextUsagePercent,
        summarizationThreshold: turn.summarizationThreshold,
        compactionDetected: turn.compactionDetected,
        compactionReason: turn.compactionReason,
        sessionCumulativeCredits: turn.sessionCumulativeCredits,
        executionId: turn.executionId,
        turnId: turn.turnId,
        turnStatus: turn.turnStatus ?? 'success',
        permissionDenials: turn.permissionDenials,
        permissionApprovals: turn.permissionApprovals,
      });

      const finishReason = mapKiroStopReasonToFinishReason(turn.stopReason);
      const isSilentWakeup = req.backgroundWakeup &&
        (accumulated.trim() === '' || accumulated.trim() === KIRO_WAKEUP_SILENT);
      const malformedWakeup = req.backgroundWakeup && !isSilentWakeup &&
        accumulated.includes(KIRO_WAKEUP_SILENT);
      if (isSilentWakeup) accumulated = '';
      const diagnostics = completionDiagnostics({}, req.outputTokenReserve, {
        finishReason, content: malformedWakeup ? '' : accumulated,
      }, 1, 0, 0, usage);
      const needsCompleteReply = req.realtimeCall || req.backgroundWakeup || req.backgroundReading;
      if (turn.turnStatus === 'failed' || !finishReason || malformedWakeup || (needsCompleteReply && finishReason !== 'stop')) {
        const error = { code: 'provider_error', message: 'Kiro CLI 未正常完成本轮生成' };
        await this.opts.coordinator?.finish(req.generationId, 'failed', {
          resolvedSessionId: turn.sessionId, errorCode: error.code, invalidateSession: true,
        });
        await deps.sink('generation.error', {
          generation_id: req.generationId, status: 'failed', error, usage,
          completion_diagnostics: diagnostics, finished_at: new Date().toISOString(),
        });
        return { status: 'error', messageIds, usage, error };
      }

      if (req.backgroundWakeup && accumulated) await emitText(accumulated);
      if (messageStarted || !req.backgroundWakeup) {
        await ensureMessageStarted();
        await deps.sink('message.completed', {
          generation_id: req.generationId,
          message_id: messageId,
          role: 'assistant',
          content: accumulated,
          seq: 1,
        });
      }

      if (turn.compactionDetected) {
        await this.opts.onKiroControl?.({
          type: 'context.compacted',
          generationId: req.generationId,
          reason: turn.compactionReason ?? 'native_summarization',
        });
      }

      const maintenanceDiagnostics = req.maintenanceTask
        ? {
            version: 1 as const,
            output_limit: req.outputTokenReserve ?? null,
            rounds: [
              {
                finish_reason: mapKiroStopReasonToFinishReason(turn.stopReason),
                output_tokens: null,
                reasoning_tokens: null,
                body_characters: accumulated.length,
                tool_call_count: turn.permissionApprovals,
              },
            ],
          }
        : undefined;

      await deps.sink('generation.completed', {
        generation_id: req.generationId,
        status: 'completed',
        message_ids: messageIds,
        usage,
        ...(!maintenanceDiagnostics ? { completion_diagnostics: diagnostics } : {}),
        ...(maintenanceDiagnostics ? { maintenance_diagnostics: maintenanceDiagnostics } : {}),
        finished_at: new Date().toISOString(),
      });

      return { status: 'completed', messageIds, usage };
    } catch (err) {
      const elapsedMs = Date.now() - startedAtMs;
      if (deps.signal?.aborted || (err instanceof KiroAcpError && err.kind === 'aborted')) {
        const abortedUsage = buildUsageFromTurn(null, elapsedMs, { turnStatus: 'aborted' });
        await this.opts.coordinator?.finish(req.generationId, 'aborted', {
          resolvedSessionId,
          invalidateSession: promptDispatched,
        });
        await deps.sink('generation.aborted', {
          generation_id: req.generationId,
          status: 'aborted',
          finished_at: new Date().toISOString(),
          usage: abortedUsage,
        });
        return { status: 'aborted', messageIds, usage: abortedUsage };
      }

      const kiroErr =
        err instanceof KiroAcpError
          ? err
          : new KiroAcpError(
              'provider_error',
              err instanceof Error ? err.message : String(err),
              'Kiro CLI 执行失败',
            );
      const code =
        err instanceof AppError ? err.code : kiroErr.kind === 'disabled' || kiroErr.kind === 'auth'
          ? 'provider_unconfigured'
          : kiroErr.kind === 'timeout'
            ? 'timeout'
            : kiroErr.kind === 'invalid_model'
              ? 'validation_error'
              : 'provider_error';
      const failedUsage = buildUsageFromTurn(null, elapsedMs, { turnStatus: 'failed' });

      await this.opts.coordinator?.finish(req.generationId, 'failed', {
        resolvedSessionId,
        errorCode: code,
        invalidateSession: promptDispatched || kiroErr.kind === 'session_not_found',
      });

      await deps.sink('generation.error', {
        generation_id: req.generationId,
        status: 'failed',
        error: { code, message: kiroErr.userMessage },
        usage: failedUsage,
        finished_at: new Date().toISOString(),
      });

      return {
        status: 'error',
        messageIds,
        usage: failedUsage,
        error: { code, message: kiroErr.userMessage },
      };
    }
  }

  async generate(req: NormalizedGenerateRequest, deps?: { sink?: AdapterEventSink }): Promise<NormalizedGenerateResult> {
    let text = '';
    let resultUsage: NormalizedUsage = buildUsageFromTurn(null, null);
    let capturedMsgId = '';
    const sink: AdapterEventSink = async (type, payload) => {
      if (type === 'message.started') {
        capturedMsgId = (payload as { message_id: string }).message_id;
      } else if (type === 'text.delta') {
        text += (payload as { delta: string }).delta;
      } else if (type === 'generation.completed' && (payload as { usage?: NormalizedUsage }).usage) {
        resultUsage = (payload as { usage: NormalizedUsage }).usage;
      }
      await deps?.sink?.(type, payload);
    };
    const res = await this.stream(req, { sink });
    if (res.status !== 'completed') {
      throw new KiroAcpError('provider_error', res.error?.message ?? 'Kiro generation did not complete').toChatRuntimeError();
    }
    return {
      status: 'completed',
      externalMessageId: capturedMsgId,
      messageId: capturedMsgId,
      content: text,
      usage: resultUsage,
    };
  }

  async abort(generationId: string): Promise<RuntimeRunStatus> {
    const cancelled = await this.opts.processManager.cancelTurn(generationId);
    return cancelled ? 'aborted' : 'completed';
  }

  async status(): Promise<RuntimeHealthStatus> {
    const s = await this.opts.processManager.getStatus();
    if (!s.enabled || !s.available) {
      return { status: 'error', service: 'kiro-cli', activeRuns: 0 };
    }
    return {
      status: 'ok',
      service: 'kiro-cli',
      activeRuns: s.process_state === 'running' ? 1 : 0,
    };
  }

  async usage(): Promise<NormalizedUsage> {
    return buildUsageFromTurn(null, null);
  }
}
