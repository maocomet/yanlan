import type { Readable } from 'node:stream';
import type { TransactionManager } from '../db/db.js';
import { isPgUniqueViolation } from '../db/pg-errors.js';
import { AppError } from '../errors/AppError.js';
import {
  AgentAvatarHistoryRepository,
  AgentAvatarStateRepository,
  AvatarAssetRepository,
  type AvatarAssetRow,
  type Page,
  type PageOptions,
} from '../repository/index.js';
import { ulid } from '../types/ulid.js';
import { AvatarStorage } from './storage.js';
import type { CurrentAvatarResult, SoftDeleteResult } from './types.js';

/** 上传大小上限候选 2MB（§12 #2 由父进程复核；正式校验 → 第八关）。 */
export const AVATAR_MAX_UPLOAD_BYTES = 2 * 1024 * 1024;

/** mime_type 基本格式（7-6；仅格式，不做白名单/魔数）。 */
const MIME_BASIC_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;
/** base64（标准 alphabet + padding）。 */
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{4})?$/;

/** avatar_asset.checksum_sha256 唯一约束名（4.5 schema）。 */
const CHECKSUM_UQ = 'avatar_asset_checksum_sha256_uq';

export interface AvatarServiceDeps {
  tx: TransactionManager;
  assetRepo: AvatarAssetRepository;
  stateRepo: AgentAvatarStateRepository;
  historyRepo: AgentAvatarHistoryRepository;
  storage: AvatarStorage;
  /** 上传解码后字节上限；缺省 AVATAR_MAX_UPLOAD_BYTES（2MB）。测试可注入小值。 */
  maxBytes?: number;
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
 * - 上传：base64 解码 → 存储安全最小校验（非空 / 大小上限 / mime 基本格式）→ checksum 去重 →
 *   先写盘 → 插行 → 失败删文件（§16 §13 ③）；
 * - 列表：active 资源游标分页（元数据，不含文件字节）；
 * - 软删：仅 active 且未被 `agent_avatar_state` 引用（7-5；FK restrict 仅挡硬删，引用显式检查）；
 * - 当前头像读取 / 内容读取 / setCurrentAvatar（7.2 用，同事务 state+history）。
 */
export class AvatarService {
  private readonly maxBytes: number;

  constructor(private readonly deps: AvatarServiceDeps) {
    this.maxBytes = deps.maxBytes ?? AVATAR_MAX_UPLOAD_BYTES;
  }

  async upload(input: AvatarUploadInput): Promise<AvatarUploadResult> {
    const dataBase64 = input.dataBase64.trim();
    if (dataBase64 === '') {
      throw new AppError('validation_error', { message: 'data_base64 不能为空' });
    }
    if (!BASE64_RE.test(dataBase64)) {
      throw new AppError('validation_error', { message: 'data_base64 不是合法 base64' });
    }
    const mimeType = input.mimeType.trim().toLowerCase();
    if (!MIME_BASIC_RE.test(mimeType)) {
      throw new AppError('validation_error', { message: 'mime_type 基本格式非法' });
    }
    const buffer = Buffer.from(dataBase64, 'base64');
    if (buffer.length === 0) {
      throw new AppError('validation_error', { message: '图片字节不能为空' });
    }
    if (buffer.length > this.maxBytes) {
      throw new AppError('payload_too_large', {
        message: `图片超过大小上限（${this.maxBytes} bytes）`,
      });
    }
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
   * 7-5 软删：仅 active 且未被 agent_avatar_state 引用（引用 → in_use → 409 avatar_in_use）。
   * 已 deleted → already_deleted（幂等 204，历史保留）；不存在 → not_found。
   */
  async softDelete(id: string): Promise<SoftDeleteResult> {
    const asset = await this.deps.assetRepo.findById(id);
    if (asset === undefined) return { status: 'not_found' };
    if (asset.status === 'deleted') return { status: 'already_deleted' };
    const refs = await this.deps.stateRepo.countByAsset(id);
    if (refs > 0) return { status: 'in_use' };
    const updated = await this.deps.assetRepo.softDelete(id);
    if (updated === undefined) return { status: 'already_deleted' }; // 并发已删
    return { status: 'deleted', asset: updated };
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
    reason?: string;
  }): Promise<void> {
    await this.deps.tx.tx(async (client) => {
      const stateRepo = new AgentAvatarStateRepository(client);
      const historyRepo = new AgentAvatarHistoryRepository(client);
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
    });
  }
}
