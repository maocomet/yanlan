import { createHash } from 'node:crypto';
import { ChatRuntimeError } from '../runtime/errors.js';

export const KIRO_MANAGED_BRIDGE_SERVER_NAME = 'yanlan-mcp-bridge';

/** Deterministic canonical JSON serialization (keys sorted, undefined omitted). */
export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined || typeof value !== 'object') {
    return JSON.stringify(value ?? null) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
}

/** Canonical SHA-256 digest of normalized tool arguments (null/undefined normalized to `{}`). */
export function hashToolArguments(args: unknown): string {
  const normalized =
    args === undefined || args === null
      ? {}
      : typeof args === 'object' && !Array.isArray(args)
        ? args
        : args;
  return createHash('sha256').update(canonicalJson(normalized), 'utf8').digest('hex');
}

export interface ParsedKiroPermissionRequest {
  sessionId: string | null;
  requesterSessionId: string | null;
  toolCallId: string | null;
  askKind: string | null;
  capability: string | null;
  consentResource: string | null;
  mcpServerName: string | null;
  mcpToolName: string | null;
  toolId: string | null;
  allowOnceOptionId: string | null;
  rawInput?: unknown;
  hasRawInput: boolean;
}

export type KiroPermissionDecision =
  | {
      allowed: true;
      optionId: string;
      toolCallId: string;
      toolName: string;
    }
  | {
      allowed: false;
      reason: string;
    };

export interface KiroModelOption {
  id: string;
  displayName: string;
  description: string | null;
  creditMultiplier: string | null;
  available: boolean;
}

export interface KiroConfigOptionEntry {
  value: string;
  name?: string;
  description?: string | null;
}

export interface KiroConfigOption {
  id: string;
  category?: string;
  name?: string;
  currentValue?: string;
  options?: KiroConfigOptionEntry[];
}

export type ParsedKiroSessionUpdate =
  | { kind: 'replay_ignored' }
  | { kind: 'text_delta'; text: string }
  | { kind: 'config_options'; configOptions: KiroConfigOption[] }
  | {
      kind: 'tool_call_pending';
      toolCallId: string;
      serverName: string | null;
      title: string | null;
      rawInput: unknown;
      hasRawInput: boolean;
    }
  | {
      kind: 'turn_completion';
      credits: string | null;
      elapsedMs: number | null;
      status: string | null;
      executionId: string | null;
      turnId: string | null;
      usedTools: string[];
      hasPromptTurnSummaries: boolean;
    }
  | {
      kind: 'context_usage';
      usagePercentage: number | null;
      summarizationThreshold: number | null;
    }
  | { kind: 'summarization_started'; status: string | null }
  | { kind: 'summarization_completed'; status: string | null; truncated: boolean }
  | { kind: 'session_usage'; sessionCumulativeCredits: string | null }
  | { kind: 'ignored' };

/** Extract loaded event count from real kiro-cli 3.8.0 session/load `_meta.kiro.loadTiming.counts.events`. */
export function parseKiroLoadTimingEventCount(result: unknown): number | null {
  if (typeof result !== 'object' || result === null) return null;
  const meta = (result as Record<string, unknown>)._meta;
  if (typeof meta !== 'object' || meta === null) return null;
  const kiro = (meta as Record<string, unknown>).kiro;
  if (typeof kiro !== 'object' || kiro === null) return null;
  const loadTiming = (kiro as Record<string, unknown>).loadTiming;
  if (typeof loadTiming !== 'object' || loadTiming === null) return null;
  const counts = (loadTiming as Record<string, unknown>).counts;
  if (typeof counts !== 'object' || counts === null) return null;
  const events = (counts as Record<string, unknown>).events;
  return typeof events === 'number' && Number.isFinite(events) && events >= 0 ? events : null;
}

export interface KiroSafetyCheckResult {
  ok: boolean;
  autopilot: string | null;
  contentCollection: string | null;
  reason?: string;
}

export interface KiroJsonRpcErrorInfo {
  kind: 'invalid_model' | 'auth' | 'session_not_found' | 'provider_error';
  message: string;
  retryable: boolean;
}

/** Format positive or zero credits into a clean exact decimal string without floating noise. */
export function formatCredits(value: number): string | null {
  if (!Number.isFinite(value) || value < 0) return null;
  // Normalize 0.04000000000000001 -> "0.04" and -0 -> "0"
  const normalized = Number(value.toFixed(6));
  return Object.is(normalized, -0) ? '0' : String(normalized);
}

/** Normalize raw ACP configOptions array into typed entries. */
export function normalizeConfigOptions(raw: unknown): KiroConfigOption[] {
  if (!Array.isArray(raw)) return [];
  const out: KiroConfigOption[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.id !== 'string' || obj.id === '') continue;
    const options: KiroConfigOptionEntry[] = [];
    if (Array.isArray(obj.options)) {
      for (const opt of obj.options) {
        if (typeof opt !== 'object' || opt === null) continue;
        const o = opt as Record<string, unknown>;
        if (typeof o.value === 'string' && o.value !== '') {
          options.push({
            value: o.value,
            name: typeof o.name === 'string' ? o.name : o.value,
            description: typeof o.description === 'string' ? o.description : null,
          });
        }
      }
    }
    out.push({
      id: obj.id,
      category: typeof obj.category === 'string' ? obj.category : undefined,
      name: typeof obj.name === 'string' ? obj.name : undefined,
      currentValue: typeof obj.currentValue === 'string' ? obj.currentValue : undefined,
      options,
    });
  }
  return out;
}

export function readConfigOptionValue(configOptions: KiroConfigOption[], id: string): string | null {
  const found = configOptions.find((opt) => opt.id === id);
  return found?.currentValue ?? null;
}

/**
 * Hard safety check required before every session/prompt:
 * Kiro CLI 3.8.0 ACP V3 defaults to autopilot="on" and contentCollection="enabled".
 */
export function verifySafetyConfigOptions(configOptions: KiroConfigOption[]): KiroSafetyCheckResult {
  const autopilot = readConfigOptionValue(configOptions, 'autopilot');
  const contentCollection = readConfigOptionValue(configOptions, 'contentCollection');
  if (autopilot !== 'off') {
    return {
      ok: false,
      autopilot,
      contentCollection,
      reason: `autopilot must be "off" (got ${JSON.stringify(autopilot)})`,
    };
  }
  if (contentCollection !== 'disabled') {
    return {
      ok: false,
      autopilot,
      contentCollection,
      reason: `contentCollection must be "disabled" (got ${JSON.stringify(contentCollection)})`,
    };
  }
  return { ok: true, autopilot, contentCollection };
}

/** Parse advertised models from ACP V3 configOptions[id="model"]. */
export function parseModelOptionsFromConfigOptions(configOptions: KiroConfigOption[]): KiroModelOption[] {
  const modelOpt = configOptions.find((opt) => opt.id === 'model' || opt.category === 'model');
  if (!modelOpt || !Array.isArray(modelOpt.options)) return [];
  const seen = new Set<string>();
  const models: KiroModelOption[] = [];
  for (const entry of modelOpt.options) {
    if (seen.has(entry.value)) continue;
    seen.add(entry.value);
    const desc = entry.description ?? null;
    const multMatch = desc?.match(/Credit multiplier:\s*([0-9]+(?:\.[0-9]+)?x)/i);
    models.push({
      id: entry.value,
      displayName: entry.name?.trim() || entry.value,
      description: desc,
      creditMultiplier: multMatch ? multMatch[1]! : null,
      available: true,
    });
  }
  return models;
}

function sumCreditSummaries(rawSummaries: unknown): {
  credits: string | null;
  usedTools: string[];
  hasSummaries: boolean;
} {
  if (!Array.isArray(rawSummaries) || rawSummaries.length === 0) {
    return { credits: null, usedTools: [], hasSummaries: false };
  }
  let total = 0;
  let counted = 0;
  const usedTools: string[] = [];
  for (const entry of rawSummaries) {
    if (typeof entry !== 'object' || entry === null) continue;
    const rec = entry as Record<string, unknown>;
    if (Array.isArray(rec.usedTools)) {
      for (const tool of rec.usedTools) {
        if (typeof tool === 'string' && !usedTools.includes(tool)) usedTools.push(tool);
      }
    }
    const unit = typeof rec.unit === 'string' ? rec.unit.toLowerCase() : '';
    const unitPlural = typeof rec.unitPlural === 'string' ? rec.unitPlural.toLowerCase() : '';
    const isCredit = unit === 'credit' || unitPlural === 'credits';
    if (isCredit && typeof rec.usage === 'number' && Number.isFinite(rec.usage) && rec.usage >= 0) {
      total += rec.usage;
      counted += 1;
    }
  }
  return {
    credits: counted > 0 ? formatCredits(total) : null,
    usedTools,
    hasSummaries: true,
  };
}

/**
 * Parse real Kiro CLI 3.8.0 ACP V3 session/update payloads.
 * - Drops any frame where params.update._meta.kiro.replay === true.
 * - Reads turn_completion.promptTurnSummaries[].usage and elapsedTime.
 * - Keeps session_usage strictly for provenance reconciliation, never turn footer.
 */
export function parseKiroSessionUpdate(params: unknown): ParsedKiroSessionUpdate {
  if (typeof params !== 'object' || params === null) return { kind: 'ignored' };
  const update = (params as Record<string, unknown>).update;
  if (typeof update !== 'object' || update === null) return { kind: 'ignored' };
  const u = update as Record<string, unknown>;

  const meta = typeof u._meta === 'object' && u._meta !== null ? (u._meta as Record<string, unknown>) : undefined;
  const kiroMeta =
    meta && typeof meta.kiro === 'object' && meta.kiro !== null ? (meta.kiro as Record<string, unknown>) : undefined;

  if (kiroMeta?.replay === true) {
    return { kind: 'replay_ignored' };
  }

  const updateKind = typeof u.sessionUpdate === 'string' ? u.sessionUpdate : '';

  if (updateKind === 'agent_message_chunk') {
    const content = typeof u.content === 'object' && u.content !== null ? (u.content as Record<string, unknown>) : undefined;
    if (content?.type === 'text' && typeof content.text === 'string' && content.text.length > 0) {
      return { kind: 'text_delta', text: content.text };
    }
    return { kind: 'ignored' };
  }

  if (updateKind === 'config_option_update') {
    return {
      kind: 'config_options',
      configOptions: normalizeConfigOptions(u.configOptions),
    };
  }

  if (updateKind === 'tool_call' && u.status === 'pending' && typeof u.toolCallId === 'string' && u.toolCallId !== '') {
    const hasRawInput = Object.prototype.hasOwnProperty.call(u, 'rawInput') && u.rawInput !== undefined;
    return {
      kind: 'tool_call_pending',
      toolCallId: u.toolCallId,
      serverName: typeof kiroMeta?.serverName === 'string' && kiroMeta.serverName !== '' ? kiroMeta.serverName : null,
      title: typeof u.title === 'string' && u.title !== '' ? u.title : null,
      rawInput: hasRawInput ? u.rawInput : undefined,
      hasRawInput,
    };
  }

  if (updateKind === 'session_info_update' && kiroMeta) {
    const kiroKind = typeof kiroMeta.kind === 'string' ? kiroMeta.kind : '';
    if (kiroKind === 'turn_completion') {
      const status = typeof kiroMeta.status === 'string' ? kiroMeta.status : null;
      const elapsedRaw = kiroMeta.elapsedTime;
      const elapsedMs =
        typeof elapsedRaw === 'number' && Number.isFinite(elapsedRaw) && elapsedRaw >= 0
          ? Math.round(elapsedRaw)
          : null;
      const parsedSummaries = sumCreditSummaries(kiroMeta.promptTurnSummaries);
      const isCancelledOrFailed = status === 'aborted' || status === 'cancelled' || status === 'failed';
      return {
        kind: 'turn_completion',
        credits: !isCancelledOrFailed && parsedSummaries.hasSummaries ? parsedSummaries.credits : null,
        elapsedMs,
        status,
        executionId: typeof kiroMeta.executionId === 'string' ? kiroMeta.executionId : null,
        turnId: typeof kiroMeta.turnId === 'string' ? kiroMeta.turnId : null,
        usedTools: parsedSummaries.usedTools,
        hasPromptTurnSummaries: parsedSummaries.hasSummaries,
      };
    }
    if (kiroKind === 'context_usage') {
      const nested =
        typeof kiroMeta.contextUsage === 'object' && kiroMeta.contextUsage !== null
          ? (kiroMeta.contextUsage as Record<string, unknown>)
          : undefined;
      const pct = kiroMeta.usagePercentage ?? nested?.usagePercentage;
      const thresh = kiroMeta.summarizationThreshold ?? nested?.summarizationThreshold;
      return {
        kind: 'context_usage',
        usagePercentage: typeof pct === 'number' && Number.isFinite(pct) && pct >= 0 ? pct : null,
        summarizationThreshold: typeof thresh === 'number' && Number.isFinite(thresh) && thresh > 0 ? thresh : null,
      };
    }
    if (kiroKind === 'summarization_started') {
      const sum =
        typeof kiroMeta.summarization === 'object' && kiroMeta.summarization !== null
          ? (kiroMeta.summarization as Record<string, unknown>)
          : undefined;
      return {
        kind: 'summarization_started',
        status: typeof sum?.status === 'string' ? sum.status : null,
      };
    }
    if (kiroKind === 'summarization_completed') {
      const sum =
        typeof kiroMeta.summarization === 'object' && kiroMeta.summarization !== null
          ? (kiroMeta.summarization as Record<string, unknown>)
          : undefined;
      const summaryObj =
        sum && typeof sum.summary === 'object' && sum.summary !== null
          ? (sum.summary as Record<string, unknown>)
          : undefined;
      return {
        kind: 'summarization_completed',
        status: typeof sum?.status === 'string' ? sum.status : null,
        truncated: summaryObj?.truncated === true,
      };
    }
    if (kiroKind === 'session_usage') {
      const parsed = sumCreditSummaries(kiroMeta.credits);
      return {
        kind: 'session_usage',
        sessionCumulativeCredits: parsed.credits,
      };
    }
  }

  return { kind: 'ignored' };
}

/** Parse raw ACP V3 session/request_permission params into structured identity fields. */
export function parseKiroPermissionRequest(params: unknown): ParsedKiroPermissionRequest {
  const rec = typeof params === 'object' && params !== null ? (params as Record<string, unknown>) : {};
  const toolCall =
    typeof rec.toolCall === 'object' && rec.toolCall !== null ? (rec.toolCall as Record<string, unknown>) : undefined;
  const meta = typeof rec._meta === 'object' && rec._meta !== null ? (rec._meta as Record<string, unknown>) : undefined;
  const kiroMeta =
    meta && typeof meta.kiro === 'object' && meta.kiro !== null ? (meta.kiro as Record<string, unknown>) : undefined;
  const consent =
    kiroMeta && typeof kiroMeta.consent === 'object' && kiroMeta.consent !== null
      ? (kiroMeta.consent as Record<string, unknown>)
      : undefined;
  const mcpTool =
    kiroMeta && typeof kiroMeta.mcpTool === 'object' && kiroMeta.mcpTool !== null
      ? (kiroMeta.mcpTool as Record<string, unknown>)
      : undefined;
  const identity =
    mcpTool && typeof mcpTool.identity === 'object' && mcpTool.identity !== null
      ? (mcpTool.identity as Record<string, unknown>)
      : undefined;
  const requester =
    kiroMeta && typeof kiroMeta.requester === 'object' && kiroMeta.requester !== null
      ? (kiroMeta.requester as Record<string, unknown>)
      : undefined;

  let allowOnceOptionId: string | null = null;
  if (Array.isArray(rec.options)) {
    for (const opt of rec.options) {
      if (typeof opt !== 'object' || opt === null) continue;
      const o = opt as Record<string, unknown>;
      // Strictly accept single-use allow_once; never select allow_always.
      if (o.kind === 'allow_once' && typeof o.optionId === 'string' && o.optionId !== '') {
        allowOnceOptionId = o.optionId;
        break;
      }
    }
  }

  const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
  const hasRawInput =
    toolCall !== undefined && Object.prototype.hasOwnProperty.call(toolCall, 'rawInput') && toolCall.rawInput !== undefined;

  return {
    sessionId: strOrNull(rec.sessionId),
    requesterSessionId: strOrNull(requester?.sessionId),
    toolCallId: strOrNull(toolCall?.toolCallId),
    askKind: strOrNull(kiroMeta?.askKind),
    capability: strOrNull(consent?.capability),
    consentResource: strOrNull(consent?.resource),
    mcpServerName: strOrNull(identity?.serverName),
    mcpToolName: strOrNull(identity?.toolName),
    toolId: strOrNull(kiroMeta?.toolId),
    allowOnceOptionId,
    ...(hasRawInput ? { rawInput: toolCall.rawInput } : {}),
    hasRawInput,
  };
}

/**
 * Strict fail-closed evaluator for Kiro ACP V3 session/request_permission.
 * Never trusts display title, model text, or fuzzy tool-name matches.
 */
export function evaluateKiroPermissionRequest(
  parsed: ParsedKiroPermissionRequest,
  context: {
    activeSessionId: string | null;
    toolsEnabled: boolean;
    cancelRequested: boolean;
    bridgeServerName: string;
    allowedToolNames: ReadonlySet<string>;
    seenToolCallIds: ReadonlySet<string>;
  },
): KiroPermissionDecision {
  if (!context.toolsEnabled) {
    return { allowed: false, reason: 'tools_disabled' };
  }
  if (context.cancelRequested) {
    return { allowed: false, reason: 'turn_cancelled' };
  }
  if (!context.activeSessionId || parsed.sessionId !== context.activeSessionId) {
    return { allowed: false, reason: 'session_mismatch' };
  }
  if (parsed.requesterSessionId !== null && parsed.requesterSessionId !== context.activeSessionId) {
    return { allowed: false, reason: 'requester_session_mismatch' };
  }
  if (parsed.askKind !== null && parsed.askKind !== 'tool_call_approval') {
    return { allowed: false, reason: 'unexpected_ask_kind' };
  }
  if (parsed.capability !== 'mcp') {
    return { allowed: false, reason: `non_mcp_capability:${parsed.capability ?? 'none'}` };
  }
  if (parsed.mcpServerName !== context.bridgeServerName) {
    return { allowed: false, reason: `untrusted_mcp_server:${parsed.mcpServerName ?? 'none'}` };
  }
  if (!parsed.mcpToolName || !context.allowedToolNames.has(parsed.mcpToolName)) {
    return { allowed: false, reason: `unauthorized_tool:${parsed.mcpToolName ?? 'none'}` };
  }
  const expectedResource = `${context.bridgeServerName}/${parsed.mcpToolName}`;
  if (parsed.consentResource !== expectedResource) {
    return { allowed: false, reason: 'consent_resource_mismatch' };
  }
  if (!parsed.toolCallId) {
    return { allowed: false, reason: 'missing_tool_call_id' };
  }
  if (context.seenToolCallIds.has(parsed.toolCallId)) {
    return { allowed: false, reason: 'duplicate_tool_call_id' };
  }
  if (!parsed.allowOnceOptionId) {
    return { allowed: false, reason: 'missing_allow_once_option' };
  }
  return {
    allowed: true,
    optionId: parsed.allowOnceOptionId,
    toolCallId: parsed.toolCallId,
    toolName: parsed.mcpToolName,
  };
}

/** Classify ACP JSON-RPC error responses into explicit non-silent failure modes. */
export function classifyKiroJsonRpcError(errorPayload: unknown): KiroJsonRpcErrorInfo {
  if (typeof errorPayload !== 'object' || errorPayload === null) {
    return { kind: 'provider_error', message: 'Kiro ACP returned an unknown error', retryable: false };
  }
  const err = errorPayload as Record<string, unknown>;
  const code = typeof err.code === 'number' ? err.code : undefined;
  const rawMessage = typeof err.message === 'string' ? err.message : 'Kiro ACP request failed';
  const data = typeof err.data === 'object' && err.data !== null ? (err.data as Record<string, unknown>) : undefined;
  const errorType = typeof data?.errorType === 'string' ? data.errorType : undefined;

  if (code === -32000 && errorType === 'InvalidModelError') {
    return {
      kind: 'invalid_model',
      message: '所选模型在当前 Kiro 账号下不可用，请切换其他可用模型',
      retryable: false,
    };
  }
  const lower = rawMessage.toLowerCase();
  if (
    lower.includes('not logged in') ||
    lower.includes('unauthorized') ||
    lower.includes('unauthenticated') ||
    lower.includes('login required') ||
    lower.includes('token expired')
  ) {
    return {
      kind: 'auth',
      message: 'Kiro CLI 未登录或登录态已过期，请重新完成官方登录',
      retryable: false,
    };
  }
  if (
    lower.includes('session not found') ||
    lower.includes('unknown session') ||
    errorType === 'SessionNotFoundError'
  ) {
    return {
      kind: 'session_not_found',
      message: 'Kiro 原生会话不存在或已过期',
      retryable: false,
    };
  }
  return {
    kind: 'provider_error',
    message: rawMessage.slice(0, 300),
    retryable: false,
  };
}

export class KiroAcpError extends Error {
  readonly kind: 'disabled' | 'invalid_model' | 'auth' | 'session_not_found' | 'safety_violation' | 'provider_error' | 'timeout' | 'aborted';
  readonly userMessage: string;

  constructor(
    kind: KiroAcpError['kind'],
    message: string,
    userMessage?: string,
  ) {
    super(message);
    this.name = 'KiroAcpError';
    this.kind = kind;
    this.userMessage = userMessage ?? message;
  }

  toChatRuntimeError(): ChatRuntimeError {
    switch (this.kind) {
      case 'disabled':
      case 'auth':
        return new ChatRuntimeError('runtime_unavailable', this.userMessage);
      case 'timeout':
        return new ChatRuntimeError('timeout', this.userMessage);
      case 'invalid_model':
      case 'safety_violation':
      case 'session_not_found':
      case 'aborted':
      case 'provider_error':
      default:
        return new ChatRuntimeError('provider_error', this.userMessage);
    }
  }
}
