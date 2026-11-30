import { randomBytes } from 'node:crypto';
import type { BridgeGenerationRegistry } from '../mcp-bridge/generation-registry.js';
import { ToolApprovalError } from '../mcp-bridge/avatar-approval.js';

export const DEFAULT_MCP_ELICITATION_TTL_MS = 120_000;
const MAX_MESSAGE_CHARS = 16_384;
const MAX_REQUEST_STATE_CHARS = 16_384;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const GOOGLE_HOST_TITLES: Record<string, string> = {
  'gmailmcp.googleapis.com': 'Gmail',
  'calendarmcp.googleapis.com': 'Google Calendar',
  'drivemcp.googleapis.com': 'Google Drive',
  'docsmcp.googleapis.com': 'Google Docs',
  'sheetsmcp.googleapis.com': 'Google Sheets',
  'slidesmcp.googleapis.com': 'Google Slides',
  'chatmcp.googleapis.com': 'Google Chat',
  'people.googleapis.com': 'Google Contacts',
  'tasksmcp.googleapis.com': 'Google Tasks',
  'workspacemcp.googleapis.com': 'Google Workspace',
};

export interface McpElicitationOption {
  value: string;
  label: string;
  kind: 'allow_once' | 'deny' | 'persistent';
}

export interface ParsedMcpElicitation {
  requestKey: string;
  fieldKey: string;
  requestState: string;
  serverTitle: string;
  toolName: string;
  message: string;
  question: string;
  options: McpElicitationOption[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sanitizeText(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '').slice(0, maxLen).trim();
}

function classifyOption(value: string): McpElicitationOption['kind'] {
  if (value === 'DENY_ONCE' || /^(deny|reject|disallow)/i.test(value)) return 'deny';
  if (value === 'ALLOW_ONCE') return 'allow_once';
  if (/always/i.test(value)) return 'persistent';
  return 'allow_once';
}

export function parseMcpElicitation(
  result: Record<string, unknown>,
  serverUrl: string,
  serverName: string,
  toolName: string,
  serverInfo?: { name?: string; version?: string },
): { ok: true; value: ParsedMcpElicitation } | { ok: false; reason: string } {
  if (result.resultType !== 'input_required') {
    return { ok: false, reason: 'not input_required' };
  }
  if (typeof result.requestState !== 'string' || result.requestState.trim() === '' || result.requestState.length > MAX_REQUEST_STATE_CHARS) {
    return { ok: false, reason: 'missing or oversized requestState' };
  }
  if (!isPlainObject(result.inputRequests)) {
    return { ok: false, reason: 'inputRequests must be an object' };
  }
  const reqEntries = Object.entries(result.inputRequests).filter(([k]) => !FORBIDDEN_KEYS.has(k));
  if (reqEntries.length !== 1) {
    return { ok: false, reason: 'unsupported inputRequests count' };
  }
  const [requestKey, rawReq] = reqEntries[0]!;
  if (requestKey.length === 0 || requestKey.length > 64 || !isPlainObject(rawReq)) {
    return { ok: false, reason: 'invalid elicitation request entry' };
  }
  if (rawReq.method !== 'elicitation/create' || !isPlainObject(rawReq.params)) {
    return { ok: false, reason: 'unsupported elicitation method' };
  }
  const params = rawReq.params;
  if (params.mode !== 'form') {
    return { ok: false, reason: 'only form elicitation mode is supported' };
  }
  const schema = params.requestedSchema;
  if (!isPlainObject(schema) || schema.type !== 'object' || !isPlainObject(schema.properties)) {
    return { ok: false, reason: 'requestedSchema must be an object schema' };
  }
  const propEntries = Object.entries(schema.properties).filter(([k]) => !FORBIDDEN_KEYS.has(k));
  if (propEntries.length !== 1) {
    return { ok: false, reason: 'only single-field approval elicitation schemas are supported' };
  }
  const [fieldKey, fieldSchema] = propEntries[0]!;
  if (fieldKey.length === 0 || fieldKey.length > 64 || !isPlainObject(fieldSchema)) {
    return { ok: false, reason: 'invalid field schema' };
  }
  if (fieldSchema.type !== undefined && fieldSchema.type !== 'string') {
    return { ok: false, reason: 'unsupported field type in elicitation schema' };
  }

  const options: McpElicitationOption[] = [];
  if (Array.isArray(fieldSchema.enum)) {
    const enumNames = Array.isArray(fieldSchema.enumNames) ? fieldSchema.enumNames : [];
    for (let i = 0; i < fieldSchema.enum.length; i += 1) {
      const val = fieldSchema.enum[i];
      if (typeof val !== 'string' || val === '' || val.length > 128) {
        return { ok: false, reason: 'invalid enum option value' };
      }
      const label = sanitizeText(enumNames[i], 256) || val;
      options.push({ value: val, label, kind: classifyOption(val) });
    }
  } else if (Array.isArray(fieldSchema.oneOf)) {
    for (const item of fieldSchema.oneOf) {
      if (!isPlainObject(item) || typeof item.const !== 'string' || item.const === '' || item.const.length > 128) {
        return { ok: false, reason: 'invalid oneOf option' };
      }
      const label = sanitizeText(item.title, 256) || item.const;
      options.push({ value: item.const, label, kind: classifyOption(item.const) });
    }
  } else {
    return { ok: false, reason: 'elicitation schema missing enum or oneOf options' };
  }

  if (options.length === 0 || options.length > 10) {
    return { ok: false, reason: 'invalid number of elicitation options' };
  }

  const reqMeta = isPlainObject(params._meta) ? params._meta : {};
  const resultMeta = isPlainObject(result._meta) ? result._meta : {};
  const resultServerInfo = isPlainObject(resultMeta['io.modelcontextprotocol/serverInfo'])
    ? resultMeta['io.modelcontextprotocol/serverInfo']
    : {};
  let hostname = '';
  try { hostname = new URL(serverUrl).hostname.toLowerCase(); } catch { hostname = ''; }

  const serverTitle = sanitizeText(reqMeta.title, 128)
    || sanitizeText(resultMeta.title, 128)
    || sanitizeText(resultServerInfo.title, 128)
    || sanitizeText(resultServerInfo.name, 128)
    || sanitizeText(serverInfo?.name, 128)
    || GOOGLE_HOST_TITLES[hostname]
    || sanitizeText(serverName, 128)
    || hostname
    || 'MCP';

  const message = sanitizeText(params.message, MAX_MESSAGE_CHARS) || '请确认是否允许继续执行此操作。';
  const question = sanitizeText(fieldSchema.title, 512) || `允许执行 ${toolName} 吗？`;

  return {
    ok: true,
    value: {
      requestKey,
      fieldKey,
      requestState: result.requestState,
      serverTitle,
      toolName,
      message,
      question,
      options,
    },
  };
}

export interface McpElicitationApprovalDto {
  id: string;
  kind: 'mcp_elicitation';
  generation_id: string;
  conversation_id?: string;
  agent_id: string;
  server_id: string;
  server_title: string;
  tool_name: string;
  status: 'pending' | 'approved' | 'denied' | 'expired' | 'cancelled';
  message: string;
  question: string;
  options: McpElicitationOption[];
  expires_at: string;
}

export type McpElicitationDecisionInput =
  | { action: 'accept'; choice: string }
  | { action: 'decline' | 'cancel' };

export type McpElicitationInputResponse =
  | { action: 'accept'; content: Record<string, string> }
  | { action: 'decline' | 'cancel' };

export interface McpElicitationAudit {
  action: 'requested' | 'approved' | 'denied' | 'expired' | 'cancelled';
  approvalId: string;
  userId: string;
  generationId: string;
  agentId: string;
  serverId: string;
  toolCallId: string;
  toolName: string;
  argumentsHash: string;
  choice?: string;
  requestId?: string;
  ip?: string;
}

export interface McpElicitationApprovalServiceOptions {
  registry: BridgeGenerationRegistry;
  getPrimaryUserId: () => Promise<string | undefined>;
  audit: (record: McpElicitationAudit) => Promise<void>;
  now?: () => Date;
  ttlMs?: number;
}

interface ElicitationRecord {
  id: string;
  userId: string;
  generationId: string;
  conversationId?: string;
  agentId: string;
  serverId: string;
  serverTitle: string;
  toolCallId: string;
  toolName: string;
  argumentsHash: string;
  fieldKey: string;
  message: string;
  question: string;
  options: McpElicitationOption[];
  allowedValues: Set<string>;
  createdAt: Date;
  expiresAt: Date;
  state: 'pending' | 'deciding' | 'approved' | 'denied' | 'expired' | 'cancelled';
  resolve: (res: McpElicitationInputResponse) => void;
  reject: (err: ToolApprovalError) => void;
  timer?: ReturnType<typeof setTimeout>;
  cleanupTimer?: ReturnType<typeof setTimeout>;
  abort?: () => void;
  contextSignal: AbortSignal;
  requestSignal?: AbortSignal;
}

export class McpElicitationApprovalService {
  private readonly records = new Map<string, ElicitationRecord>();
  private readonly now: () => Date;
  private readonly ttlMs: number;
  private closed = false;

  constructor(private readonly options: McpElicitationApprovalServiceOptions) {
    this.now = options.now ?? (() => new Date());
    this.ttlMs = options.ttlMs ?? DEFAULT_MCP_ELICITATION_TTL_MS;
    if (!Number.isFinite(this.ttlMs) || this.ttlMs < 1_000 || this.ttlMs > 5 * 60_000) {
      throw new Error('mcp elicitation approval ttl must be between 1s and 5m');
    }
  }

  has(id: string): boolean {
    return this.records.has(id);
  }

  async requestApproval(request: {
    generationId: string;
    conversationId?: string;
    agentId: string;
    serverId: string;
    toolCallId: string;
    argumentsHash: string;
    parsed: ParsedMcpElicitation;
    signal?: AbortSignal;
  }): Promise<McpElicitationInputResponse> {
    if (this.closed) {
      throw new ToolApprovalError('approval_unavailable', 'approval service is shutting down', 409);
    }
    const context = this.options.registry.get(request.generationId);
    if (context === undefined || context.agentId !== request.agentId || context.signal.aborted || request.signal?.aborted) {
      throw new ToolApprovalError('approval_unavailable', 'generation is no longer active', 409);
    }
    const userId = await this.options.getPrimaryUserId();
    if (userId === undefined) {
      throw new ToolApprovalError('approval_unavailable', 'approval requires an authenticated account', 403);
    }

    let resolve!: (res: McpElicitationInputResponse) => void;
    let reject!: (err: ToolApprovalError) => void;
    const wait = new Promise<McpElicitationInputResponse>((ok, fail) => { resolve = ok; reject = fail; });
    void wait.catch(() => undefined);

    const createdAt = this.now();
    const record: ElicitationRecord = {
      id: randomBytes(24).toString('base64url'),
      userId,
      generationId: request.generationId,
      conversationId: request.conversationId,
      agentId: request.agentId,
      serverId: request.serverId,
      serverTitle: request.parsed.serverTitle,
      toolCallId: request.toolCallId,
      toolName: request.parsed.toolName,
      argumentsHash: request.argumentsHash,
      fieldKey: request.parsed.fieldKey,
      message: request.parsed.message,
      question: request.parsed.question,
      options: request.parsed.options,
      allowedValues: new Set(request.parsed.options.map((o) => o.value)),
      createdAt,
      expiresAt: new Date(createdAt.getTime() + this.ttlMs),
      state: 'pending',
      resolve,
      reject,
      contextSignal: context.signal,
      requestSignal: request.signal,
    };

    this.records.set(record.id, record);
    const abort = (): void => { void this.cancel(record); };
    record.abort = abort;
    context.signal.addEventListener('abort', abort, { once: true });
    request.signal?.addEventListener('abort', abort, { once: true });

    try {
      await this.options.audit(this.auditRecord(record, 'requested'));
      if (record.state !== 'pending') {
        throw new ToolApprovalError('approval_unavailable', 'approval request was cancelled', 409);
      }
      await context.sink('tool.approval_required', {
        kind: 'mcp_elicitation',
        generation_id: record.generationId,
        ...(record.conversationId ? { conversation_id: record.conversationId } : {}),
        agent_id: record.agentId,
        approval_id: record.id,
        server_id: record.serverId,
        server_title: record.serverTitle,
        tool_name: record.toolName,
        message: record.message,
        question: record.question,
        options: record.options,
        expires_at: record.expiresAt.toISOString(),
      });
      if (record.state !== 'pending') {
        throw new ToolApprovalError('approval_unavailable', 'approval request was cancelled', 409);
      }
      record.timer = setTimeout(() => { void this.expire(record); }, this.ttlMs);
      record.timer.unref?.();
    } catch (error) {
      if (record.state === 'pending') {
        this.settle(record, 'cancelled', undefined, new ToolApprovalError('approval_unavailable', 'approval request could not be created', 500));
      }
      if (error instanceof ToolApprovalError) throw error;
      throw new ToolApprovalError('approval_unavailable', 'approval request could not be created', 500);
    }

    return wait;
  }

  listPending(userId: string, generationId?: string): McpElicitationApprovalDto[] {
    this.expireDue();
    return [...this.records.values()]
      .filter((r) => r.userId === userId && r.state === 'pending' && (generationId === undefined || r.generationId === generationId))
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((r) => this.dto(r));
  }

  get(userId: string, id: string): McpElicitationApprovalDto {
    this.expireDue();
    const record = this.records.get(id);
    if (record === undefined || record.userId !== userId) {
      throw new ToolApprovalError('approval_not_found', 'approval not found', 404);
    }
    return this.dto(record);
  }

  async decide(
    userId: string,
    id: string,
    input: McpElicitationDecisionInput,
    meta: { requestId?: string; ip?: string } = {},
  ): Promise<McpElicitationApprovalDto> {
    this.expireDue();
    const record = this.records.get(id);
    if (record === undefined || record.userId !== userId) {
      throw new ToolApprovalError('approval_not_found', 'approval not found', 404);
    }
    if (record.state === 'expired') throw new ToolApprovalError('approval_expired', 'approval expired', 410);
    if (record.state !== 'pending') throw new ToolApprovalError('approval_conflict', 'approval already decided', 409);

    if (input.action === 'accept' && !record.allowedValues.has(input.choice)) {
      throw new ToolApprovalError('validation_error', 'invalid elicitation choice', 400);
    }

    record.state = 'deciding';
    let response: McpElicitationInputResponse;
    let nextState: 'approved' | 'denied' | 'cancelled';
    let auditAction: McpElicitationAudit['action'];

    if (input.action === 'accept') {
      const opt = record.options.find((o) => o.value === input.choice);
      const isDenyChoice = opt?.kind === 'deny';
      nextState = isDenyChoice ? 'denied' : 'approved';
      auditAction = isDenyChoice ? 'denied' : 'approved';
      response = { action: 'accept', content: { [record.fieldKey]: input.choice } };
    } else if (input.action === 'decline') {
      nextState = 'denied';
      auditAction = 'denied';
      response = { action: 'decline' };
    } else {
      nextState = 'cancelled';
      auditAction = 'cancelled';
      response = { action: 'cancel' };
    }

    try {
      const context = this.options.registry.get(record.generationId);
      if (context === undefined || context.agentId !== record.agentId || context.signal.aborted) {
        throw new ToolApprovalError('approval_unavailable', 'generation is no longer active', 409);
      }
      await this.options.audit({
        ...this.auditRecord(record, auditAction),
        ...(input.action === 'accept' ? { choice: input.choice } : { choice: input.action }),
        ...meta,
      });
      if (record.state !== 'deciding') {
        throw new ToolApprovalError('approval_conflict', 'approval was cancelled while deciding', 409);
      }
      if (this.now().getTime() >= record.expiresAt.getTime()) {
        this.settle(record, 'expired', undefined, new ToolApprovalError('approval_expired', 'tool approval expired', 410));
        void this.options.audit(this.auditRecord(record, 'expired')).catch(() => undefined);
        throw new ToolApprovalError('approval_expired', 'approval expired', 410);
      }
    } catch (error) {
      if (record.state === 'deciding') {
        if (this.now().getTime() >= record.expiresAt.getTime()) {
          this.settle(record, 'expired', undefined, new ToolApprovalError('approval_expired', 'tool approval expired', 410));
          void this.options.audit(this.auditRecord(record, 'expired')).catch(() => undefined);
        } else {
          record.state = 'pending';
        }
      }
      if (error instanceof ToolApprovalError) throw error;
      throw new ToolApprovalError('approval_unavailable', 'approval decision could not be audited', 500);
    }

    this.settle(record, nextState, response);
    return this.dto(record);
  }

  shutdown(): void {
    this.closed = true;
    for (const record of this.records.values()) {
      if (record.state === 'pending' || record.state === 'deciding') {
        this.settle(record, 'cancelled', undefined, new ToolApprovalError('approval_unavailable', 'approval service stopped', 409));
        void this.options.audit(this.auditRecord(record, 'cancelled')).catch(() => undefined);
      }
    }
  }

  expireDue(): void {
    const now = this.now().getTime();
    for (const record of this.records.values()) {
      if (record.state === 'pending' && now >= record.expiresAt.getTime()) {
        void this.expire(record);
      }
    }
  }

  private async expire(record: ElicitationRecord): Promise<void> {
    if (record.state !== 'pending') return;
    this.settle(record, 'expired', undefined, new ToolApprovalError('approval_expired', 'tool approval expired', 410));
    await this.options.audit(this.auditRecord(record, 'expired')).catch(() => undefined);
  }

  private async cancel(record: ElicitationRecord): Promise<void> {
    if (record.state !== 'pending' && record.state !== 'deciding') return;
    this.settle(record, 'cancelled', undefined, new ToolApprovalError('approval_unavailable', 'tool approval cancelled', 409));
    await this.options.audit(this.auditRecord(record, 'cancelled')).catch(() => undefined);
  }

  private settle(
    record: ElicitationRecord,
    state: 'approved' | 'denied' | 'expired' | 'cancelled',
    response?: McpElicitationInputResponse,
    error?: ToolApprovalError,
  ): void {
    if (record.timer !== undefined) clearTimeout(record.timer);
    if (record.abort !== undefined) {
      record.contextSignal.removeEventListener('abort', record.abort);
      record.requestSignal?.removeEventListener('abort', record.abort);
    }
    record.state = state;
    if (response !== undefined) record.resolve(response);
    else record.reject(error ?? new ToolApprovalError('approval_unavailable', 'approval settled without response', 409));
    record.cleanupTimer = setTimeout(() => { this.records.delete(record.id); }, 5 * 60_000);
    record.cleanupTimer.unref?.();
  }

  private auditRecord(record: ElicitationRecord, action: McpElicitationAudit['action']): McpElicitationAudit {
    return {
      action,
      approvalId: record.id,
      userId: record.userId,
      generationId: record.generationId,
      agentId: record.agentId,
      serverId: record.serverId,
      toolCallId: record.toolCallId,
      toolName: record.toolName,
      argumentsHash: record.argumentsHash,
    };
  }

  private dto(record: ElicitationRecord): McpElicitationApprovalDto {
    const status = record.state === 'deciding' ? 'pending' : record.state;
    return {
      id: record.id,
      kind: 'mcp_elicitation',
      generation_id: record.generationId,
      ...(record.conversationId ? { conversation_id: record.conversationId } : {}),
      agent_id: record.agentId,
      server_id: record.serverId,
      server_title: record.serverTitle,
      tool_name: record.toolName,
      status,
      message: record.message,
      question: record.question,
      options: record.options,
      expires_at: record.expiresAt.toISOString(),
    };
  }
}
