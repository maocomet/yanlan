import type { Readable } from 'node:stream';
import type { TransactionManager } from '../db/db.js';
import { isPgUniqueViolation } from '../db/pg-errors.js';
import { AppError } from '../errors/AppError.js';
import {
  ActorRepository,
  AgentAvatarHistoryRepository,
  AgentAvatarStateRepository,
  AuditLogRepository,
  AvatarAssetRepository,
  type AvatarAssetRow,
  type Page,
  type PageOptions,
  UserAccountRepository,
} from '../repository/index.js';
import type { GlobalEventBus } from '../sse/global-bus.js';
import { ulid } from '../types/ulid.js';
import { detectImageType, isAllowedImageType, parseImageDimensions } from './mime.js';
import { AvatarStorage } from './storage.js';
import type { CurrentAvatarResult, SoftDeleteResult } from './types.js';

/** 上传大小上限候选 2MB（§12 #2 由父进程复核；8-1 正式校验已落地）。 */
export const AVATAR_MAX_UPLOAD_BYTES = 2 * 1024 * 1024;

/** base64（标准 alphabet + padding）。 */
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{4})?$/;

/** avatar_asset.checksum_sha256 唯一约束名（4.5 schema）。 */
const CHECKSUM_UQ = 'avatar_asset_checksum_sha256_uq';

function avatarAuditSnapshot(asset: AvatarAssetRow, status = asset.status): Record<string, unknown> {
  return {
    id: asset.id,
    original_name: asset.originalName,
    mime_type: asset.mimeType,
    size_bytes: asset.sizeBytes,
    width: asset.width,
    height: asset.height,
    checksum_sha256: asset.checksumSha256,
    status,
    created_at: asset.createdAt.toISOString(),
  };
}

export interface AvatarServiceDeps {
  tx: TransactionManager;
  assetRepo: AvatarAssetRepository;
  stateRepo: AgentAvatarStateRepository;
  historyRepo: AgentAvatarHistoryRepository;
  userAccountRepo?: Pick<UserAccountRepository, 'countByAvatarAsset' | 'getPrimary'>;
  storage: AvatarStorage;
  syncNotifier?: Pick<GlobalEventBus, 'bump'>;
  /** Production composition enables an audit row inside the same avatar mutation transaction. */
  auditAgentChanges?: boolean;
  /** 只供真实 PostgreSQL 竞态测试使用；生产组合根不注入。 */
  testHooks?: AvatarMutationTestHooks;
  /** 上传解码后字节上限；缺省 AVATAR_MAX_UPLOAD_BYTES（2MB）。测试可注入小值。 */
  maxBytes?: number;
}

export type AvatarMutationOperation = 'soft_delete' | 'user_set' | 'user_clear' | 'agent_set' | 'agent_clear';

export interface AvatarMutationTestHooks {
  /** 即将请求 avatar_asset FOR UPDATE 时触发；与 afterAssetLock 配对证明阻塞点。 */
  beforeAssetLock?: (operation: AvatarMutationOperation, avatarAssetId: string) => Promise<void>;
  /** avatar_asset FOR UPDATE 已取得、引用方行尚未写入时触发，用 barrier 精确控制交错。 */
  afterAssetLock?: (operation: AvatarMutationOperation, avatarAssetId: string) => Promise<void>;
  /** 数据和审计均已写入、事务尚未 commit 时触发。 */
  beforeCommit?: (operation: AvatarMutationOperation) => Promise<void>;
}

export interface AvatarAuditContext {
  requestId?: string;
  ip?: string;
}

export interface AvatarUploadInput {
  dataBase64: string;
  originalName?: string;
  mimeType: string;
}

export interface AvatarUploadResult {
  created: boolean;
  asset: AvatarAssetRow;
}

/**
 * AvatarService：头像图库数据面（7-6 最小方案；本地磁盘 + DB 元数据）。
 * - 上传（8.0 8-1 加法替换 7.1 最小校验）：base64 解码 → 大小上限（413）→ 声明 mime_type ∈ 白名单 →
 *   魔数与声明一致 → 尺寸解析成功 → 填充 width/height → checksum 去重 → 先写盘 → 插行 → 失败删文件；
 *   base64 JSON 上传 / checksum 去重 / 软删未使用 / 内容读取语义全部不变（7.1 已验收不破坏）；
 * - 列表：active 资源游标分页（元数据，不含文件字节）；
 * - 软删：仅 active 且未被 `agent_avatar_state` / `user_account` 引用（FK restrict 仅挡硬删）；
 * - 当前头像读取 / 内容读取 / setCurrentAvatar（7.2 用，同事务 state+history）。
 */
export class AvatarService {
  private readonly maxBytes: number;

  constructor(private readonly deps: AvatarServiceDeps) {
    this.maxBytes = deps.maxBytes ?? AVATAR_MAX_UPLOAD_BYTES;
  }

  get maxUploadBytes(): number { return this.maxBytes; }

  async upload(input: AvatarUploadInput): Promise<AvatarUploadResult> {
    const dataBase64 = input.dataBase64.trim();
    if (dataBase64 === '') {
      throw new AppError('validation_error', { message: 'data_base64 不能为空' });
    }
    if (!BASE64_RE.test(dataBase64)) {
      throw new AppError('validation_error', { message: 'data_base64 不是合法 base64' });
    }
    const mimeType = input.mimeType.trim().toLowerCase();
    const buffer = Buffer.from(dataBase64, 'base64');
    if (buffer.length === 0) {
      throw new AppError('validation_error', { message: '图片字节不能为空' });
    }
    // 8.0（8-1）：大小上限不变（413）→ 声明白名单 → 魔数与声明一致 → 尺寸解析成功。
    if (buffer.length > this.maxBytes) {
      throw new AppError('payload_too_large', {
        message: `图片超过大小上限（${this.maxBytes} bytes）`,
      });
    }
    if (!isAllowedImageType(mimeType)) {
      throw new AppError('validation_error', {
        message: 'mime_type 不在允许白名单（image/png | image/jpeg | image/gif | image/webp）',
      });
    }
    const detected = detectImageType(buffer);
    if (detected === undefined || detected !== mimeType) {
      throw new AppError('validation_error', {
        message: '图片魔数与声明的 mime_type 不一致',
      });
    }
    const dimensions = parseImageDimensions(buffer, detected);
    const checksum = AvatarStorage.sha256(buffer);
    // checksum 去重（§16 确认 §12 ④）：同 checksum 已有 active 资源 → 返回既有，不重复写盘。
    const existing = await this.deps.assetRepo.findByChecksumActive(checksum);
    if (existing !== undefined) {
      return { created: false, asset: existing };
    }

    const trimmedName = input.originalName?.trim() ?? '';
    const ext = AvatarStorage.inferExtension(trimmedName, mimeType);
    const storageKey = `${ulid()}${ext === '' ? '' : `.${ext}`}`;
    // original_name 缺省用 storage_key 兜底（列 NOT NULL）。
    const originalName = trimmedName === '' ? storageKey : trimmedName;
    // 写盘事务（§16 确认 §13 ③）：先写盘 → 插行 → 失败删文件。
    await this.deps.storage.write(buffer, storageKey);
    try {
      const row = await this.deps.assetRepo.create({
        storageKey,
        originalName,
        mimeType,
        sizeBytes: buffer.length,
        width: dimensions.width,
        height: dimensions.height,
        checksumSha256: checksum,
        status: 'active',
      });
      return { created: true, asset: row };
    } catch (err) {
      // 并发同 checksum 竞争：唯一约束冲突 → 删文件 → 返回既有（不重复写盘）。
      if (isPgUniqueViolation(err, CHECKSUM_UQ)) {
        await this.deps.storage.deleteFile(storageKey);
        const existingRow = await this.deps.assetRepo.findByChecksumActive(checksum);
        if (existingRow !== undefined) {
          return { created: false, asset: existingRow };
        }
      }
      await this.deps.storage.deleteFile(storageKey);
      throw err;
    }
  }

  async listActive(opts: PageOptions = {}): Promise<Page<AvatarAssetRow>> {
    return this.deps.assetRepo.listActive(opts);
  }

  /**
   * 7.2 set_my_avatar 用：按 id 查资源元数据（active 校验由工具 handler 完成；不读磁盘字节）。
   * 不存在 → undefined（handler 映射 tool_error）。
   */
  async findAssetById(id: string): Promise<AvatarAssetRow | undefined> {
    return this.deps.assetRepo.findById(id);
  }

  /**
   * 7-5 软删：仅 active 且未被 agent_avatar_state / user_account 引用（→ 409 avatar_in_use）。
   * 已 deleted → already_deleted（幂等 204，历史保留）；不存在 → not_found。
   */
  async softDelete(id: string, auditContext?: AvatarAuditContext): Promise<SoftDeleteResult> {
    const result = await this.deps.tx.tx(async (client) => {
      const assets = new AvatarAssetRepository(client);
      const states = new AgentAvatarStateRepository(client);
      const accounts = new UserAccountRepository(client);
      await this.deps.testHooks?.beforeAssetLock?.('soft_delete', id);
      const asset = await assets.lockById(id);
      if (asset === undefined) return { status: 'not_found' } as const;
      if (asset.status === 'deleted') return { status: 'already_deleted' } as const;
      await this.deps.testHooks?.afterAssetLock?.('soft_delete', id);
      const [refs, userRefs] = await Promise.all([states.countByAsset(id), accounts.countByAvatarAsset(id)]);
      if (refs > 0 || userRefs > 0) return { status: 'in_use' } as const;
      const updated = await assets.softDelete(id);
      if (updated === undefined) return { status: 'already_deleted' } as const;
      if (auditContext !== undefined) {
        await new AuditLogRepository(client).create({
          actor: 'user',
          action: 'avatar_asset.delete',
          targetType: 'avatar_asset',
          targetId: id,
          before: avatarAuditSnapshot(asset),
          after: avatarAuditSnapshot(asset, 'deleted'),
          requestId: auditContext.requestId,
          ip: auditContext.ip,
        });
      }
      await this.deps.testHooks?.beforeCommit?.('soft_delete');
      return { status: 'deleted', asset: updated } as const;
    });
    if (result.status === 'deleted') this.deps.syncNotifier?.bump();
    return result;
  }

  async setUserAvatar(avatarAssetId: string, auditContext: AvatarAuditContext): Promise<boolean> {
    const changed = await this.deps.tx.tx(async (client) => {
      const assets = new AvatarAssetRepository(client);
      const accounts = new UserAccountRepository(client);
      await this.deps.testHooks?.beforeAssetLock?.('user_set', avatarAssetId);
      const asset = await assets.lockById(avatarAssetId);
      if (asset === undefined || asset.status !== 'active') {
        throw new AppError('not_found', { message: 'avatar asset unavailable', userMessage: '所选头像不存在或已停用' });
      }
      await this.deps.testHooks?.afterAssetLock?.('user_set', avatarAssetId);
      const account = await accounts.getPrimaryForUpdate();
      if (account === undefined) throw new AppError('account_setup_required', { message: 'account not initialized' });
      if (account.avatarAssetId === avatarAssetId) return false;
      await accounts.setAvatar(account.id, avatarAssetId);
      await new AuditLogRepository(client).create({
        actor: 'user', action: 'user.avatar_set', targetType: 'user_account', targetId: account.id,
        before: { avatar_asset_id: account.avatarAssetId }, after: { avatar_asset_id: avatarAssetId },
        requestId: auditContext.requestId, ip: auditContext.ip,
      });
      await this.deps.testHooks?.beforeCommit?.('user_set');
      return true;
    });
    if (changed) this.deps.syncNotifier?.bump();
    return changed;
  }

  async clearUserAvatar(auditContext: AvatarAuditContext): Promise<boolean> {
    const accountRepo = this.deps.userAccountRepo;
    if (accountRepo === undefined) throw new AppError('internal_error', { message: 'user account repository unavailable' });
    for (;;) {
      const current = await accountRepo.getPrimary();
      if (current === undefined) throw new AppError('account_setup_required', { message: 'account not initialized' });
      if (current.avatarAssetId === null) return false;
      const outcome = await this.deps.tx.tx(async (client) => {
        const assets = new AvatarAssetRepository(client);
        const accounts = new UserAccountRepository(client);
        await this.deps.testHooks?.beforeAssetLock?.('user_clear', current.avatarAssetId!);
        await assets.lockById(current.avatarAssetId!);
        await this.deps.testHooks?.afterAssetLock?.('user_clear', current.avatarAssetId!);
        const account = await accounts.getPrimaryForUpdate();
        if (account === undefined) throw new AppError('account_setup_required', { message: 'account not initialized' });
        if (account.avatarAssetId !== current.avatarAssetId) return 'retry' as const;
        await accounts.setAvatar(account.id, null);
        await new AuditLogRepository(client).create({
          actor: 'user', action: 'user.avatar_remove', targetType: 'user_account', targetId: account.id,
          before: { avatar_asset_id: account.avatarAssetId }, after: { avatar_asset_id: null },
          requestId: auditContext.requestId, ip: auditContext.ip,
        });
        await this.deps.testHooks?.beforeCommit?.('user_clear');
        return 'changed' as const;
      });
      if (outcome === 'retry') continue;
      this.deps.syncNotifier?.bump();
      return true;
    }
  }

  /** 当前头像读取（agent_avatar_state + 关联资源元数据）；无状态 → undefined（路由返回 null，§16 §12 ⑦）。 */
  async getCurrentAvatar(agentId: string): Promise<CurrentAvatarResult | undefined> {
    const state = await this.deps.stateRepo.getByAgent(agentId);
    if (state === undefined) return undefined;
    let asset: AvatarAssetRow | undefined;
    if (state.avatarAssetId !== null) {
      asset = await this.deps.assetRepo.findById(state.avatarAssetId);
    }
    return {
      agentId: state.agentId,
      avatarAssetId: state.avatarAssetId,
      changedBy: state.changedBy,
      changedAt: state.changedAt,
      asset,
    };
  }

  /**
   * 图片内容读取（§16 确认 §12 ②：本关提供）：返回资源元数据 + 磁盘读取流，供路由流式返回
   * （Content-Type = mime_type，Cache-Control 短缓存）。active 或 deleted 均可读（历史头像可显示）；
   * 文件缺失 → not_found（404）。
   */
  async readContent(id: string): Promise<{ asset: AvatarAssetRow; stream: Readable } | 'not_found'> {
    const asset = await this.deps.assetRepo.findById(id);
    if (asset === undefined) return 'not_found';
    if (!this.deps.storage.exists(asset.storageKey)) return 'not_found';
    return { asset, stream: this.deps.storage.createReadStream(asset.storageKey) };
  }

  /**
   * 7.2 set_my_avatar 用（本阶段实现服务/仓储方法，**不接工具**）：按 agent 覆盖当前头像 +
   * 写 agent_avatar_history 同事务（changed_by='ai'/'system'）。avatarAssetId 需由调用方先校验
   * 存在且 active；身份边界（只能改 ctx.agentId 自己）归 7.2 工具 handler。
   */
  async setCurrentAvatar(input: {
    agentId: string;
    avatarAssetId: string;
    changedBy: 'ai' | 'system';
    initiatedByUser?: boolean;
    reason?: string;
  }): Promise<void> {
    await this.deps.tx.tx(async (client) => {
      if (await new ActorRepository(client).findById(input.agentId) === undefined) {
        throw new AppError('not_found', {message:'assistant not found'});
      }
      const assetRepo = new AvatarAssetRepository(client);
      const stateRepo = new AgentAvatarStateRepository(client);
      const historyRepo = new AgentAvatarHistoryRepository(client);
      await this.deps.testHooks?.beforeAssetLock?.('agent_set', input.avatarAssetId);
      const asset = await assetRepo.lockById(input.avatarAssetId);
      if (asset === undefined || asset.status !== 'active') {
        throw new AppError('not_found', { message: 'avatar asset unavailable' });
      }
      await this.deps.testHooks?.afterAssetLock?.('agent_set', input.avatarAssetId);
      const ts = new Date();
      await stateRepo.upsertByAgent({
        agentId: input.agentId,
        avatarAssetId: input.avatarAssetId,
        changedBy: input.changedBy,
        changedAt: ts,
      });
      await historyRepo.create({
        agentId: input.agentId,
        avatarAssetId: input.avatarAssetId,
        changedBy: input.changedBy,
        reason: input.reason,
        changedAt: ts,
      });
      if (this.deps.auditAgentChanges === true) {
        await new AuditLogRepository(client).create({
          actor: input.initiatedByUser ? 'user' : input.changedBy,
          actorAgentId: input.changedBy === 'ai' ? input.agentId : undefined,
          action: 'agent.avatar_set',
          targetType: 'agent_avatar_state',
          targetId: input.agentId,
          after: {
            agent_id: input.agentId,
            avatar_asset_id: input.avatarAssetId,
            changed_by: input.changedBy,
            reason: input.reason,
          },
        });
      }
      await this.deps.testHooks?.beforeCommit?.('agent_set');
    });
    this.deps.syncNotifier?.bump();
  }

  /**
   * system 清空助手当前头像。先读当前引用以确定资源，再按 avatar_asset → agent_avatar_state
   * 固定锁序串行；若并发设置已换成别的资源，事务无写入并从新状态重试。
   */
  async clearCurrentAvatar(agentId: string): Promise<boolean> {
    for (;;) {
      const current = await this.deps.stateRepo.getByAgent(agentId);
      if (current === undefined || current.avatarAssetId === null) return false;
      const outcome = await this.deps.tx.tx(async (client) => {
        const assets = new AvatarAssetRepository(client);
        const states = new AgentAvatarStateRepository(client);
        await this.deps.testHooks?.beforeAssetLock?.('agent_clear', current.avatarAssetId!);
        await assets.lockById(current.avatarAssetId!);
        await this.deps.testHooks?.afterAssetLock?.('agent_clear', current.avatarAssetId!);
        const lockedState = await states.getByAgentForUpdate(agentId);
        if (lockedState?.avatarAssetId !== current.avatarAssetId) return 'retry' as const;
        await states.upsertByAgent({ agentId, avatarAssetId: null, changedBy: 'system', changedAt: new Date() });
        await this.deps.testHooks?.beforeCommit?.('agent_clear');
        return 'changed' as const;
      });
      if (outcome === 'retry') continue;
      this.deps.syncNotifier?.bump();
      return true;
    }
  }
}
