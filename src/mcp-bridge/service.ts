import { createHash } from 'node:crypto';
import { MEMORY_TOOL_NAMES } from '../managed-memory/service.js';
import { redactDeep } from '../secret/redact.js';
import type { NormalizedToolCall, RuntimeToolDeclaration } from '../runtime/types.js';
import { ulid } from '../types/ulid.js';
import { BridgeGenerationRegistry, type BridgeToolCallResult } from './generation-registry.js';
import {
  AvatarToolApprovalService,
  SET_AVATAR_APPROVAL_TOOL,
  ToolApprovalError,
} from './avatar-approval.js';

export interface BridgeAuditRecord {
  generationId: string;
  agentId: string;
  toolCallId: string;
  toolName: string;
  status: 'completed' | 'failed';
  errorCode?: string;
}

export interface PrivateToolRuntimeServiceOptions {
  registry: BridgeGenerationRegistry;
  audit?: (record: BridgeAuditRecord) => Promise<void> | void;
  maxConcurrentCalls?: number;
  /** Narrow one-shot gate for the sole approved builtin write tool. */
  approvals?: AvatarToolApprovalService;
  /** Legacy opt-in only. Default: enabled, generation-bound tools run without per-call prompts. */
  requireWriteApproval?: boolean;
}

export interface BridgeCallRequest {
  generationId: string;
  agentId: string;
  externalToolCallId: string;
  toolName: string;
  arguments?: unknown;
  signal?: AbortSignal;
}

export class PrivateToolRuntimeError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) { super(message); }
}

/** Thin private facade over the existing UnifiedToolExecutor + Generation lifecycle sink. */
export class PrivateToolRuntimeService {
  private activeCalls = 0;
  private readonly maxConcurrentCalls: number;

  constructor(private readonly options: PrivateToolRuntimeServiceOptions) {
    this.maxConcurrentCalls = options.maxConcurrentCalls ?? 4;
  }

  list(generationId: string, agentId: string): RuntimeToolDeclaration[] {
    const context = this.context(generationId, agentId);
    return context.tools.map(sanitizeDeclaration);
  }

  call(request: BridgeCallRequest): Promise<BridgeToolCallResult> {
    const context = this.context(request.generationId, request.agentId);
    const fingerprint = requestFingerprint(request);
    const existing = context.calls.get(request.externalToolCallId);
    if (existing !== undefined) {
      if (existing.fingerprint !== fingerprint) {
        throw new PrivateToolRuntimeError('idempotency_conflict', 'tool call id is already bound to a different request', 409);
      }
      return existing.promise;
    }
    if (this.activeCalls >= this.maxConcurrentCalls) {
      throw new PrivateToolRuntimeError('provider_overloaded', 'tool concurrency limit reached', 429);
    }
    const declaration = context.tools.find((tool) => tool.name === request.toolName);
    if (declaration === undefined) throw new PrivateToolRuntimeError('tool_not_found', 'tool is not bound to this Generation', 404);
    if (context.tools.filter((tool) => tool.name === request.toolName).length !== 1) {
      throw new PrivateToolRuntimeError('tool_conflict', 'tool name is ambiguous', 409);
    }
    if (this.options.requireWriteApproval === true && declaration.read_only_hint !== true && !isManagedMemoryTool(declaration)
      && (request.toolName !== SET_AVATAR_APPROVAL_TOOL
        || (declaration.tool_kind ?? 'builtin') !== 'builtin'
        || this.options.approvals === undefined)) {
      throw new PrivateToolRuntimeError('approval_required', 'write-capable tool requires an approval flow', 403);
    }
    const pending = this.authorizeAndExecute(context, declaration, request).finally(() => { this.activeCalls -= 1; });
    this.activeCalls += 1;
    context.calls.set(request.externalToolCallId, { fingerprint, promise: pending });
    return pending;
  }

  private async authorizeAndExecute(
    context: NonNullable<ReturnType<BridgeGenerationRegistry['get']>>,
    declaration: RuntimeToolDeclaration,
    request: BridgeCallRequest,
  ): Promise<BridgeToolCallResult> {
    let approvalId: string | undefined;
    const originalFingerprint = requestFingerprint(request);
    if (this.options.requireWriteApproval === true && declaration.read_only_hint !== true && !isManagedMemoryTool(declaration)) {
      try {
        approvalId = await this.options.approvals!.authorize({
          generationId: request.generationId,
          agentId: request.agentId,
          externalToolCallId: request.externalToolCallId,
          toolName: request.toolName,
          arguments: request.arguments,
          fingerprint: originalFingerprint,
          declaration,
          signal: request.signal,
        });
      } catch (error) {
        if (error instanceof ToolApprovalError) throw new PrivateToolRuntimeError(error.code, error.message, error.status);
        throw error;
      }
      // Approval is bound to the original active context and frozen declaration. Re-check immediately before execution.
      const current = this.context(request.generationId, request.agentId);
      const currentDeclarations = current.tools.filter((tool) => tool.name === request.toolName);
      if (current !== context || currentDeclarations.length !== 1 || currentDeclarations[0] !== declaration) {
        throw new PrivateToolRuntimeError('approval_conflict', 'approved tool context changed', 409);
      }
      if (requestFingerprint(request) !== originalFingerprint) {
        throw new PrivateToolRuntimeError('idempotency_conflict', 'approved tool arguments changed', 409);
      }
    }
    const result = await this.execute(context, declaration, request);
    if (approvalId !== undefined) await this.options.approvals!.auditExecution(approvalId, result.status).catch(() => undefined);
    return result;
  }

  private async execute(
    context: NonNullable<ReturnType<BridgeGenerationRegistry['get']>>,
    declaration: RuntimeToolDeclaration,
    request: BridgeCallRequest,
  ): Promise<BridgeToolCallResult> {
    const localToolCallId = ulid();
    await context.sink('tool.started', {
      generation_id: context.generationId,
      tool_call_id: localToolCallId,
      tool_name: declaration.name,
      arguments: request.arguments,
      tool_kind: declaration.tool_kind ?? 'builtin',
      ...(declaration.mcp_server_id === undefined ? {} : { mcp_server_id: declaration.mcp_server_id }),
      idempotency_key: request.externalToolCallId,
    });
    const signal = anySignal([context.signal, request.signal].filter((value): value is AbortSignal => value !== undefined));
    const toolCall: NormalizedToolCall = {
      toolCallId: localToolCallId,
      externalToolCallId: request.externalToolCallId,
      toolName: declaration.name,
      arguments: request.arguments,
      idempotencyKey: request.externalToolCallId,
      toolKind: declaration.tool_kind,
      mcpServerId: declaration.mcp_server_id,
    };
    let result: BridgeToolCallResult;
    try {
      const executed = await context.executor.execute(toolCall, {
        signal,
        agentId: context.agentId,
        generationId: context.generationId,
        conversationId: context.conversationId,
        interactive: context.interactive,
      });
      result = executed.status === 'completed'
        ? { status: 'completed', result: redactDeep(executed.result) }
        : { status: 'failed', error: safeError(executed.error) };
    } catch {
      result = { status: 'failed', error: { code: 'tool_error', message: 'tool execution failed' } };
    }
    await context.sink('tool.completed', {
      generation_id: context.generationId,
      tool_call_id: localToolCallId,
      tool_name: declaration.name,
      status: result.status,
      ...(result.status === 'completed' ? { result: result.result } : { error: result.error }),
    });
    await this.options.audit?.({
      generationId: context.generationId, agentId: context.agentId, toolCallId: localToolCallId,
      toolName: declaration.name, status: result.status,
      ...(result.error === undefined ? {} : { errorCode: result.error.code }),
    });
    return result;
  }

  private context(generationId: string, agentId: string): NonNullable<ReturnType<BridgeGenerationRegistry['get']>> {
    const context = this.options.registry.get(generationId);
    if (context === undefined) throw new PrivateToolRuntimeError('generation_not_active', 'Generation is not active', 404);
    if (context.agentId !== agentId) throw new PrivateToolRuntimeError('forbidden', 'Agent does not own this Generation', 403);
    if (context.signal.aborted) throw new PrivateToolRuntimeError('generation_aborted', 'Generation has been aborted', 409);
    return context;
  }
}

function requestFingerprint(request: BridgeCallRequest): string {
  const canonical = canonicalJson({
    generationId: request.generationId,
    agentId: request.agentId,
    toolName: request.toolName,
    arguments: request.arguments ?? null,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
}

function sanitizeDeclaration(tool: RuntimeToolDeclaration): RuntimeToolDeclaration {
  return {
    name: tool.name,
    ...(tool.description === undefined ? {} : { description: tool.description }),
    ...(tool.parameters === undefined ? {} : { parameters: tool.parameters }),
    ...(tool.read_only_hint === undefined ? {} : { read_only_hint: tool.read_only_hint }),
  };
}

function safeError(error: unknown): { code: string; message: string } {
  const record = typeof error === 'object' && error !== null ? error as Record<string, unknown> : {};
  return {
    code: typeof record.code === 'string' ? record.code : 'tool_error',
    message: typeof record.message === 'string' ? String(redactDeep(record.message)) : 'tool execution failed',
  };
}

function anySignal(signals: AbortSignal[]): AbortSignal {
  if (signals.length === 1) return signals[0]!;
  const controller = new AbortController();
  for (const signal of signals) {
    if (signal.aborted) { controller.abort(); break; }
    signal.addEventListener('abort', () => controller.abort(), { once: true });
  }
  return controller.signal;
}

// Managed memory writes have assistant-scoped, live backend grants and audited soft mutations.
// No arbitrary MCP or builtin write gains this exception.
function isManagedMemoryTool(tool: RuntimeToolDeclaration): boolean {
  return tool.tool_kind === 'builtin' && tool.mcp_server_id === undefined && MEMORY_TOOL_NAMES.includes(tool.name);
}
