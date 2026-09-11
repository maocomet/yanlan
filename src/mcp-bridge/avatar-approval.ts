import { createHash, randomBytes } from 'node:crypto';
import type { RuntimeToolDeclaration } from '../runtime/types.js';
import type { BridgeGenerationRegistry } from './generation-registry.js';

export const SET_AVATAR_APPROVAL_TOOL = 'set_my_avatar';
export const DEFAULT_AVATAR_APPROVAL_TTL_MS = 60_000;

export type AvatarApprovalDecision = 'allow_once' | 'deny';
type ApprovalState = 'pending' | 'deciding' | 'approved' | 'denied' | 'expired' | 'cancelled';

export class ToolApprovalError extends Error {
  constructor(readonly code: string, message: string, readonly status: number) { super(message); }
}

export interface AvatarApprovalAudit {
  action: 'requested' | 'approved' | 'denied' | 'expired' | 'cancelled' | 'executed';
  approvalId: string;
  userId: string;
  generationId: string;
  agentId: string;
  externalToolCallId: string;
  toolName: typeof SET_AVATAR_APPROVAL_TOOL;
  argumentsHash: string;
  avatarAssetId: string;
  status?: string;
  requestId?: string;
  ip?: string;
}

export interface AvatarApprovalDto {
  id: string;
  generation_id: string;
  agent_id: string;
  tool_name: typeof SET_AVATAR_APPROVAL_TOOL;
  status: Exclude<ApprovalState, 'deciding'>;
  expires_at: string;
  avatar: { avatar_asset_id: string; original_name: string; content_url: string };
}

export interface AvatarToolApprovalServiceOptions {
  registry: BridgeGenerationRegistry;
  getPrimaryUserId: () => Promise<string | undefined>;
  findAvatar: (id: string) => Promise<{ id: string; originalName: string; status: string } | undefined>;
  audit: (record: AvatarApprovalAudit) => Promise<void>;
  now?: () => Date;
  ttlMs?: number;
}

export interface AvatarApprovalRequest {
  generationId: string;
  agentId: string;
  externalToolCallId: string;
  toolName: string;
  arguments: unknown;
  fingerprint: string;
  declaration: RuntimeToolDeclaration;
  signal?: AbortSignal;
}

interface ApprovalRecord {
  id: string;
  userId: string;
  generationId: string;
  agentId: string;
  externalToolCallId: string;
  toolName: typeof SET_AVATAR_APPROVAL_TOOL;
  argumentsHash: string;
  avatarAssetId: string;
  avatarOriginalName: string;
  createdAt: Date;
  expiresAt: Date;
  state: ApprovalState;
  resolve: () => void;
  reject: (error: ToolApprovalError) => void;
  timer?: ReturnType<typeof setTimeout>;
  cleanupTimer?: ReturnType<typeof setTimeout>;
  abort?: () => void;
  contextSignal: AbortSignal;
  requestSignal?: AbortSignal;
}

/** In-memory, single-process, one-shot approval owner for the fixed builtin avatar write. */
export class AvatarToolApprovalService {
  private readonly records = new Map<string, ApprovalRecord>();
  private readonly now: () => Date;
  private readonly ttlMs: number;
  private closed = false;

  constructor(private readonly options: AvatarToolApprovalServiceOptions) {
    this.now = options.now ?? (() => new Date());
    this.ttlMs = options.ttlMs ?? DEFAULT_AVATAR_APPROVAL_TTL_MS;
    if (!Number.isFinite(this.ttlMs) || this.ttlMs < 1_000 || this.ttlMs > 5 * 60_000) {
      throw new Error('avatar approval ttl must be between 1s and 5m');
    }
  }

  async authorize(request: AvatarApprovalRequest): Promise<string> {
    if (this.closed) throw new ToolApprovalError('approval_unavailable', 'approval service is shutting down', 409);
    if (request.toolName !== SET_AVATAR_APPROVAL_TOOL || request.declaration.name !== SET_AVATAR_APPROVAL_TOOL
      || (request.declaration.tool_kind ?? 'builtin') !== 'builtin' || request.declaration.read_only_hint === true) {
      throw new ToolApprovalError('approval_required', 'write-capable tool requires an approval flow', 403);
    }
    const avatarAssetId = strictAvatarAssetId(request.arguments);
    const [userId, avatar] = await Promise.all([
      this.options.getPrimaryUserId(),
      this.options.findAvatar(avatarAssetId),
    ]);
    if (userId === undefined) throw new ToolApprovalError('approval_unavailable', 'approval requires an authenticated account', 403);
    if (avatar === undefined || avatar.status !== 'active') {
      throw new ToolApprovalError('approval_target_unavailable', 'avatar asset is unavailable', 409);
    }
    const context = this.options.registry.get(request.generationId);
    if (context === undefined || context.agentId !== request.agentId || context.signal.aborted || request.signal?.aborted) {
      throw new ToolApprovalError('approval_unavailable', 'generation is no longer active', 409);
    }

    let resolve!: () => void;
    let reject!: (error: ToolApprovalError) => void;
    const wait = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
    void wait.catch(() => undefined);
    const createdAt = this.now();
    const record: ApprovalRecord = {
      id: randomBytes(24).toString('base64url'), userId,
      generationId: request.generationId, agentId: request.agentId,
      externalToolCallId: request.externalToolCallId, toolName: SET_AVATAR_APPROVAL_TOOL,
      argumentsHash: createHash('sha256').update(JSON.stringify({ avatar_asset_id: avatarAssetId })).digest('hex'),
      avatarAssetId, avatarOriginalName: avatar.originalName,
      createdAt, expiresAt: new Date(createdAt.getTime() + this.ttlMs), state: 'pending', resolve, reject,
      contextSignal: context.signal, requestSignal: request.signal,
    };
    this.records.set(record.id, record);
    const abort = (): void => { void this.cancel(record, 'cancelled'); };
    record.abort = abort;
    context.signal.addEventListener('abort', abort, { once: true });
    request.signal?.addEventListener('abort', abort, { once: true });
    try {
      await this.options.audit(this.auditRecord(record, 'requested'));
      if (record.state !== 'pending') throw new ToolApprovalError('approval_unavailable', 'approval request was cancelled', 409);
      await context.sink('tool.approval_required', {
        generation_id: record.generationId,
        agent_id: record.agentId,
        approval_id: record.id,
        tool_name: SET_AVATAR_APPROVAL_TOOL,
        expires_at: record.expiresAt.toISOString(),
        avatar: {
          avatar_asset_id: record.avatarAssetId,
          original_name: record.avatarOriginalName,
          content_url: `/api/v1/avatar-assets/${encodeURIComponent(record.avatarAssetId)}/content`,
        },
      });
      if (record.state !== 'pending') throw new ToolApprovalError('approval_unavailable', 'approval request was cancelled', 409);
      record.timer = setTimeout(() => { void this.expire(record); }, this.ttlMs);
      record.timer.unref?.();
    } catch (error) {
      if (record.state === 'pending') this.settle(record, 'cancelled', new ToolApprovalError('approval_unavailable', 'approval request could not be created', 500));
      if (error instanceof ToolApprovalError) throw error;
      throw new ToolApprovalError('approval_unavailable', 'approval request could not be created', 500);
    }
    await wait;
    return record.id;
  }

  listPending(userId: string, generationId?: string): AvatarApprovalDto[] {
    this.expireDue();
    return [...this.records.values()]
      .filter((record) => record.userId === userId && record.state === 'pending'
        && (generationId === undefined || record.generationId === generationId))
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((record) => this.dto(record));
  }

  get(userId: string, id: string): AvatarApprovalDto {
    this.expireDue();
    const record = this.records.get(id);
    if (record === undefined || record.userId !== userId) throw new ToolApprovalError('approval_not_found', 'approval not found', 404);
    return this.dto(record);
  }

  async decide(userId: string, id: string, decision: AvatarApprovalDecision, meta: { requestId?: string; ip?: string } = {}): Promise<AvatarApprovalDto> {
    this.expireDue();
    const record = this.records.get(id);
    if (record === undefined || record.userId !== userId) throw new ToolApprovalError('approval_not_found', 'approval not found', 404);
    if (record.state === 'expired') throw new ToolApprovalError('approval_expired', 'approval expired', 410);
    if (record.state !== 'pending') throw new ToolApprovalError('approval_conflict', 'approval already decided', 409);
    record.state = 'deciding';
    try {
      if (decision === 'allow_once') await this.assertStillValid(record);
      await this.options.audit({ ...this.auditRecord(record, decision === 'allow_once' ? 'approved' : 'denied'), ...meta });
      if (record.state !== 'deciding') throw new ToolApprovalError('approval_conflict', 'approval was cancelled while deciding', 409);
      if (this.now().getTime() >= record.expiresAt.getTime()) {
        this.settle(record, 'expired', new ToolApprovalError('approval_expired', 'tool approval expired', 410));
        void this.options.audit(this.auditRecord(record, 'expired')).catch(() => undefined);
        throw new ToolApprovalError('approval_expired', 'approval expired', 410);
      }
    } catch (error) {
      if (record.state === 'deciding') {
        if (this.now().getTime() >= record.expiresAt.getTime()) {
          this.settle(record, 'expired', new ToolApprovalError('approval_expired', 'tool approval expired', 410));
          void this.options.audit(this.auditRecord(record, 'expired')).catch(() => undefined);
        } else record.state = 'pending';
      }
      if (error instanceof ToolApprovalError) throw error;
      throw new ToolApprovalError('approval_unavailable', 'approval decision could not be audited', 500);
    }
    if (decision === 'allow_once') this.settle(record, 'approved');
    else this.settle(record, 'denied', new ToolApprovalError('approval_denied', 'tool approval denied', 403));
    return this.dto(record);
  }

  async auditExecution(id: string, status: string): Promise<void> {
    const record = this.records.get(id);
    if (record === undefined || record.state !== 'approved') return;
    await this.options.audit({ ...this.auditRecord(record, 'executed'), status });
  }

  shutdown(): void {
    this.closed = true;
    for (const record of this.records.values()) {
      if (record.state === 'pending' || record.state === 'deciding') {
        this.settle(record, 'cancelled', new ToolApprovalError('approval_unavailable', 'approval service stopped', 409));
        void this.options.audit(this.auditRecord(record, 'cancelled')).catch(() => undefined);
      }
    }
  }

  /** Deterministic test/maintenance hook; production timers call the same transition. */
  expireDue(): void {
    const now = this.now().getTime();
    for (const record of this.records.values()) {
      if (record.state === 'pending' && now >= record.expiresAt.getTime()) void this.expire(record);
    }
  }

  private async assertStillValid(record: ApprovalRecord): Promise<void> {
    if (this.now().getTime() >= record.expiresAt.getTime()) throw new ToolApprovalError('approval_expired', 'approval expired', 410);
    const context = this.options.registry.get(record.generationId);
    if (context === undefined || context.agentId !== record.agentId || context.signal.aborted) {
      throw new ToolApprovalError('approval_unavailable', 'generation is no longer active', 409);
    }
    const declarations = context.tools.filter((tool) => tool.name === SET_AVATAR_APPROVAL_TOOL);
    if (declarations.length !== 1 || (declarations[0]!.tool_kind ?? 'builtin') !== 'builtin' || declarations[0]!.read_only_hint === true) {
      throw new ToolApprovalError('approval_conflict', 'frozen tool declaration changed', 409);
    }
    const avatar = await this.options.findAvatar(record.avatarAssetId);
    if (avatar === undefined || avatar.status !== 'active') {
      throw new ToolApprovalError('approval_target_unavailable', 'avatar asset is unavailable', 409);
    }
  }

  private async expire(record: ApprovalRecord): Promise<void> {
    if (record.state !== 'pending') return;
    this.settle(record, 'expired', new ToolApprovalError('approval_expired', 'tool approval expired', 410));
    await this.options.audit(this.auditRecord(record, 'expired')).catch(() => undefined);
  }

  private async cancel(record: ApprovalRecord, state: 'cancelled'): Promise<void> {
    if (record.state !== 'pending' && record.state !== 'deciding') return;
    this.settle(record, state, new ToolApprovalError('approval_unavailable', 'tool approval cancelled', 409));
    await this.options.audit(this.auditRecord(record, 'cancelled')).catch(() => undefined);
  }

  private settle(record: ApprovalRecord, state: Exclude<ApprovalState, 'pending' | 'deciding'>, error?: ToolApprovalError): void {
    if (record.timer !== undefined) clearTimeout(record.timer);
    if (record.abort !== undefined) {
      record.contextSignal.removeEventListener('abort', record.abort);
      record.requestSignal?.removeEventListener('abort', record.abort);
    }
    record.state = state;
    if (error === undefined) record.resolve(); else record.reject(error);
    record.cleanupTimer = setTimeout(() => { this.records.delete(record.id); }, 5 * 60_000);
    record.cleanupTimer.unref?.();
  }

  private auditRecord(record: ApprovalRecord, action: AvatarApprovalAudit['action']): AvatarApprovalAudit {
    return {
      action, approvalId: record.id, userId: record.userId, generationId: record.generationId,
      agentId: record.agentId, externalToolCallId: record.externalToolCallId,
      toolName: record.toolName, argumentsHash: record.argumentsHash, avatarAssetId: record.avatarAssetId,
    };
  }

  private dto(record: ApprovalRecord): AvatarApprovalDto {
    const status = record.state === 'deciding' ? 'pending' : record.state;
    return {
      id: record.id, generation_id: record.generationId, agent_id: record.agentId,
      tool_name: record.toolName, status, expires_at: record.expiresAt.toISOString(),
      avatar: {
        avatar_asset_id: record.avatarAssetId,
        original_name: record.avatarOriginalName,
        content_url: `/api/v1/avatar-assets/${encodeURIComponent(record.avatarAssetId)}/content`,
      },
    };
  }
}

function strictAvatarAssetId(value: unknown): string {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ToolApprovalError('validation_error', 'set_my_avatar arguments must be an object', 400);
  }
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== 1 || typeof record.avatar_asset_id !== 'string') {
    throw new ToolApprovalError('validation_error', 'set_my_avatar requires only avatar_asset_id', 400);
  }
  const id = record.avatar_asset_id.trim();
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(id)) throw new ToolApprovalError('validation_error', 'invalid avatar_asset_id', 400);
  return id;
}
