import type { Readable } from 'node:stream';
import type { TransactionManager } from '../db/db.js';
import { AppError } from '../errors/AppError.js';
import { hashRequestBody, IdempotencyService } from '../idempotency/index.js';
import {
  AuditLogRepository,
  type AttachmentAssetRow,
  AttachmentAssetRepository,
  type AttachmentDerivativeRow,
  AttachmentDerivativeRepository,
  GenerationAttachmentLinkRepository,
  IdempotencyRecordRepository,
  MessageAttachmentRepository,
  UserAccountRepository,
} from '../repository/index.js';
import { ulid } from '../types/ulid.js';
import {probeRecordedAudio} from '../voice-input/probe.js';
import { detectAttachmentType } from './mime.js';
import { probeAudioDuration, probeUploadedImageDimensions, probePdfPages } from './probe.js';
import { AttachmentStorage } from './storage.js';
import type {
  AttachmentKind,
  AttachmentLimits,
  DerivativeKind,
  DerivativeStatus,
} from './types.js';

/** 派生探测默认超时（ms）与扫描上限（bytes）。 */
const PROBE_TIMEOUT_MS = 3000;
const PROBE_SCAN_LIMIT_BYTES = 16 * 1024 * 1024;

export interface AttachmentServiceDeps {
  tx: TransactionManager;
  assetRepo: AttachmentAssetRepository;
  messageAttachmentRepo: MessageAttachmentRepository;
  derivativeRepo: AttachmentDerivativeRepository;
  generationAttachmentLinkRepo: GenerationAttachmentLinkRepository;
  storage: AttachmentStorage;
  limits: AttachmentLimits;
  /** 派生探测超时（ms），缺省 3000。 */
  probeTimeoutMs?: number;
  /** 派生探测扫描上限（bytes），缺省 16MB。 */
  probeScanLimitBytes?: number;
  idempotencyRetentionHours?: number;
  syncNotifier?: { bump: () => void };
  testHooks?: AttachmentMutationTestHooks;
}

export interface AttachmentMutationTestHooks {
  beforeUserLock?: (operation: 'upload', ownerUserId: string) => Promise<void>;
  afterUserLock?: (operation: 'upload', ownerUserId: string) => Promise<void>;
  beforeAssetLock?: (operation: 'publish' | 'delete', attachmentId: string) => Promise<void>;
  afterAssetLock?: (operation: 'publish' | 'delete', attachmentId: string) => Promise<void>;
  beforeCommit?: (operation: 'upload' | 'publish' | 'delete' | 'delete_complete') => Promise<void>;
  beforePublish?: (attachmentId: string) => Promise<void>;
  beforeDeleteFile?: (attachmentId: string) => Promise<void>;
}

export interface AttachmentUploadInput {
  /** 原始文件名（仅展示；清洗控制字符，绝不用于磁盘路径） */
  filename?: string;
  /** 浏览器 Content-Type（**不可信**；仅未知类型兜底展示，存储以魔数探测为准） */
  declaredMime?: string;
  /** multipart 文件流（流式写临时文件，不整文件读入内存） */
  stream: Readable;
  ownerUserId: string;
  scope: string;
  idempotencyKey?: string;
  requestId?: string;
  ip?: string;
  serializeResponse: (asset: AttachmentAssetRow, derivatives: AttachmentDerivativeRow[]) => unknown;
  /** Route-level bounded multipart validation after the first stream is fully consumed, before any DB write. */
  beforePersist?: () => Promise<void>;
}

export interface AttachmentUploadResult {
  created: boolean;
  replayed: boolean;
  asset: AttachmentAssetRow;
  derivatives: AttachmentDerivativeRow[];
  responseSnapshot: unknown;
}

export type AttachmentDeleteResult =
  | { status: 'not_found' }
  | { status: 'already_deleted' }
  | { status: 'in_use' }
  | { status: 'delete_pending'; asset: AttachmentAssetRow }
  | { status: 'deleted' };

export interface AttachmentDeleteContext {
  ownerUserId: string;
  requestId?: string;
  ip?: string;
}

interface DerivativeDraft {
  kind: DerivativeKind;
  status: DerivativeStatus;
  metadata: Record<string, unknown>;
  errorCode?: string;
}

/** 清洗控制字符（C0 + C1），仅展示用；截断 255。不清理 `..`/`/`——绝不用于路径。 */
export function sanitizeFilename(raw: string | undefined): string {
  if (raw === undefined) return '';
  let out = '';
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) continue;
    out += ch;
  }
  return out.trim().slice(0, 255);
}

/**
 * AttachmentService：附件数据面（v0.2 Gate 3 §4.1/§4.2，不含 API 路由——路由归 Gate 3b）。
 * - multipart 流式上传：受限流写 staging → 校验（大小 / 魔数 MIME / kind 限额）→ 用户锁内配额、
 *   资产/派生/幂等/审计同事务 → commit 后原子 publish；失败可由 reconciler 幂等恢复；
 * - MIME 以魔数探测为准，不信任扩展名与浏览器 Content-Type；unknown → 通用下载文件；
 * - 删除：被 message/generation 引用 → fail-closed；未引用 → delete_pending 后隔离字节并完成 tombstone；
 * - 派生探测失败不影响原文件可下载：`attachment_derivative.status='failed'` + error_code。
 */
export class AttachmentService {
  private readonly limits: AttachmentLimits;
  private readonly probeTimeoutMs: number;
  private readonly probeScanLimitBytes: number;

  constructor(private readonly deps: AttachmentServiceDeps) {
    this.limits = deps.limits;
    this.probeTimeoutMs = deps.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
    this.probeScanLimitBytes = deps.probeScanLimitBytes ?? PROBE_SCAN_LIMIT_BYTES;
  }

  async storageOverview(ownerUserId: string, cursor?: string) {
    const rows = await this.deps.assetRepo.listStorage(ownerUserId,cursor);
    const usedBytes = await this.deps.assetRepo.sumQuotaSizeBytes(ownerUserId);
    return {usedBytes,totalBytes:this.limits.totalStorageBytes,maxFileBytes:this.limits.maxFileBytes,files:rows.slice(0,50),nextCursor:rows.length>50 ? rows[49]?.asset.id : null};
  }

  async uploadStream(input: AttachmentUploadInput): Promise<AttachmentUploadResult> {
    const id = ulid();
    const storageKey = AttachmentStorage.generateStorageKey();

    // 1. 流式写临时文件（超限立即 413；失败/取消自动清理临时文件）。
    const stats = await this.deps.storage.writeTempFromStream(
      storageKey,
      input.stream,
      this.limits.maxFileBytes,
    );

    if (stats.bytes === 0) {
      await this.deps.storage.removeTemp(storageKey);
      throw new AppError('validation_error', { message: '附件不能为空（0 字节）' });
    }

    // 2. 魔数 MIME 探测（不信任扩展名与浏览器 Content-Type）。
    const detected = detectAttachmentType(stats.header);
    let mimeType = detected?.mimeType ?? 'application/octet-stream';
    let kind: AttachmentKind = detected?.kind ?? 'other';
    // Browser MediaRecorder WebM / Safari BMFF: promote only after real audio-only decoding.
    const container = stats.header.subarray(0,4).equals(Buffer.from([0x1a,0x45,0xdf,0xa3])) || stats.header.toString('latin1',4,8)==='ftyp';
    const recordingProbe = container && stats.bytes <= 8*1024*1024
      ? await probeRecordedAudio(this.deps.storage.tempPathFor(storageKey)) : undefined;
    if(recordingProbe){mimeType=recordingProbe.mime;kind='audio';}
    const originalName = sanitizeFilename(input.filename);

    // 3. kind 限额 + 元数据 + 派生行；探测失败 → 原文件仍可保存（派生行标 failed）。
    const metadata: Record<string, unknown> = {};
    const derivatives: DerivativeDraft[] = [];
    try {
      if (kind === 'image') {
        const dims = await probeUploadedImageDimensions(
          this.deps.storage.tempPathFor(storageKey),
          stats.header,
          mimeType as 'image/png' | 'image/jpeg' | 'image/webp',
          { timeoutMs: this.probeTimeoutMs, scanLimitBytes: this.probeScanLimitBytes },
        );
        const pixels = dims.width * dims.height;
        if (pixels > this.limits.maxImagePixels) {
          await this.deps.storage.removeTemp(storageKey);
          throw new AppError('payload_too_large', {
            message: `图片像素超限（${pixels} > ${this.limits.maxImagePixels}）`,
            userMessage: `图片像素超过上限 ${Math.round(this.limits.maxImagePixels / 1000000)} MP，请缩小图片后上传`,
          });
        }
        metadata.width = dims.width;
        metadata.height = dims.height;
        metadata.pixels = pixels;
        derivatives.push({
          kind: 'image_meta',
          status: 'ready',
          metadata: { width: dims.width, height: dims.height, pixels },
        });
      } else if (kind === 'pdf') {
        // 探测在 commitTemp 之前执行，此时文件仍在临时路径（<key>.tmp），须读 tempPathFor。
        const probe = await probePdfPages(this.deps.storage.tempPathFor(storageKey), {
          timeoutMs: this.probeTimeoutMs,
          scanLimitBytes: this.probeScanLimitBytes,
        });
        if (probe !== undefined) {
          if (probe.pages > this.limits.maxPdfPages) {
            await this.deps.storage.removeTemp(storageKey);
            throw new AppError('payload_too_large', {
              message: `PDF 页数超限（${probe.pages} > ${this.limits.maxPdfPages}）`,
            });
          }
          metadata.pages = probe.pages;
        }
        // PDF 文本提取完整解析属 Gate 4；此处只建表 + 基本页数探测。
        derivatives.push({
          kind: 'pdf_text',
          status: 'pending',
          metadata: probe !== undefined ? { pages: probe.pages } : {},
        });
      } else if (kind === 'audio') {
        // 同 PDF：探测读临时文件路径（commitTemp 之前）。
        const probe = recordingProbe ? {durationSeconds:recordingProbe.seconds} : await probeAudioDuration(this.deps.storage.tempPathFor(storageKey), mimeType, {
          timeoutMs: this.probeTimeoutMs,
          scanLimitBytes: this.probeScanLimitBytes,
        });
        if (probe !== undefined) {
          if (probe.durationSeconds > this.limits.maxAudioSeconds) {
            await this.deps.storage.removeTemp(storageKey);
            throw new AppError('payload_too_large', {
              message: `音频时长超限（${probe.durationSeconds}s > ${this.limits.maxAudioSeconds}s）`,
            });
          }
          metadata.duration_seconds = probe.durationSeconds;
          derivatives.push({
            kind: 'audio_meta',
            status: 'ready',
            metadata: { duration_seconds: probe.durationSeconds },
          });
        } else {
          derivatives.push({
            kind: 'audio_meta',
            status: 'failed',
            errorCode: 'audio_probe_failed',
            metadata: {},
          });
        }
        // 音频转写完整解析属 Gate 4；此处只建表 + 基本时长探测。
        derivatives.push({ kind: 'audio_transcript', status: 'pending', metadata: {} });
      }
    } catch (err) {
      await this.deps.storage.removeTemp(storageKey).catch(() => undefined);
      throw err;
    }

    // 4. 字节级幂等指纹：只使用服务端实际观测/规范化后的字段，不信任声明 MIME/长度。
    const requestHash = hashRequestBody({
      owner_user_id: input.ownerUserId,
      scope: input.scope,
      sha256: stats.sha256,
      size_bytes: stats.bytes,
      mime_type: mimeType,
      original_name: originalName,
    });

    try {
      await input.beforePersist?.();
    } catch (err) {
      await this.deps.storage.removeTemp(storageKey).catch(() => undefined);
      throw err;
    }

    // 5. 用户级行锁串行化配额与幂等；资产、派生、幂等结果、upload audit 同一事务。
    let staged:
      | { kind: 'new'; asset: AttachmentAssetRow; derivatives: AttachmentDerivativeRow[]; snapshot: unknown }
      | { kind: 'replay'; asset: AttachmentAssetRow; derivatives: AttachmentDerivativeRow[]; snapshot: unknown };
    try {
      staged = await this.deps.tx.tx(async (client) => {
        const accounts = new UserAccountRepository(client);
        const assets = new AttachmentAssetRepository(client);
        const derivativeRepo = new AttachmentDerivativeRepository(client);
        const audits = new AuditLogRepository(client);
        await this.deps.testHooks?.beforeUserLock?.('upload', input.ownerUserId);
        const account = await accounts.lockById(input.ownerUserId);
        if (account === undefined) throw new AppError('forbidden', { message: 'attachment owner unavailable' });
        await this.deps.testHooks?.afterUserLock?.('upload', input.ownerUserId);

        if (input.idempotencyKey !== undefined) {
          const idem = new IdempotencyService(
            new IdempotencyRecordRepository(client),
            this.deps.idempotencyRetentionHours,
          );
          const decision = await idem.evaluate(input.scope, input.idempotencyKey, requestHash);
          if (decision.kind === 'conflict') {
            throw new AppError('conflict', {
              message: 'Idempotency-Key 已用于不同附件字节或元数据',
              userMessage: '幂等键冲突：这次上传与之前的文件不一致',
            });
          }
          if (decision.kind === 'replay') {
            const record = await new IdempotencyRecordRepository(client).findByScopeAndKey(
              input.scope,
              input.idempotencyKey,
            );
            const asset = record === undefined ? undefined : await assets.lockById(record.resourceId);
            if (asset === undefined || asset.ownerUserId !== input.ownerUserId) {
              throw new AppError('conflict', { message: 'idempotency resource unavailable' });
            }
            return {
              kind: 'replay' as const,
              asset,
              derivatives: await derivativeRepo.listByAttachment(asset.id),
              snapshot: decision.snapshot,
            };
          }
        }

        const used = await assets.sumQuotaSizeBytes(input.ownerUserId);
        if (used + stats.bytes > this.limits.totalStorageBytes) {
          throw new AppError('payload_too_large', {
            message: `附件总存储超限（${used + stats.bytes} > ${this.limits.totalStorageBytes}）`,
            userMessage: `附件存储空间不足，已用 ${(used / 1024 / 1024).toFixed(1)} MiB，总配额 ${(this.limits.totalStorageBytes / 1024 / 1024).toFixed(1)} MiB，请到文件存储清理`,
          });
        }
        const asset = await assets.create({
          id,
          ownerUserId: input.ownerUserId,
          storageKey,
          originalName: originalName === '' ? storageKey : originalName,
          mimeType,
          sizeBytes: stats.bytes,
          sha256: stats.sha256,
          kind,
          status: 'pending_publish',
          metadata,
        });
        const createdDerivatives: AttachmentDerivativeRow[] = [];
        for (const d of derivatives) {
          createdDerivatives.push(await derivativeRepo.create({
            attachmentId: id,
            kind: d.kind,
            status: d.status,
            metadata: d.metadata,
            errorCode: d.errorCode,
          }));
        }
        const readyAsset = { ...asset, status: 'ready' };
        const snapshot = input.serializeResponse(readyAsset, createdDerivatives);
        await audits.create({
          actor: 'user',
          action: 'attachment.upload_staged',
          targetType: 'attachment_asset',
          targetId: asset.id,
          after: attachmentAuditSnapshot(asset),
          requestId: input.requestId,
          ip: input.ip,
        });
        if (input.idempotencyKey !== undefined) {
          await new IdempotencyService(
            new IdempotencyRecordRepository(client),
            this.deps.idempotencyRetentionHours,
          ).record({
            scope: input.scope,
            key: input.idempotencyKey,
            requestHash,
            resourceType: 'attachment',
            resourceId: asset.id,
            status: 201,
            snapshot,
          });
        }
        await this.deps.testHooks?.beforeCommit?.('upload');
        return { kind: 'new' as const, asset, derivatives: createdDerivatives, snapshot };
      });
    } catch (err) {
      await this.deps.storage.removeTemp(storageKey).catch(() => undefined);
      throw err;
    }

    if (staged.kind === 'replay') {
      if (staged.asset.status === 'pending_publish') {
        if (!this.deps.storage.hasUploadTemp(staged.asset.storageKey)) {
          await this.deps.storage.adoptUploadTemp(storageKey, staged.asset.storageKey);
        } else {
          await this.deps.storage.removeTemp(storageKey);
        }
        const published = await this.publishPending(staged.asset.id, input.ownerUserId, input.requestId, input.ip);
        return { created: false, replayed: true, asset: published.asset, derivatives: staged.derivatives, responseSnapshot: staged.snapshot };
      }
      await this.deps.storage.removeTemp(storageKey);
      if (staged.asset.status !== 'ready') throw new AppError('conflict', { message: 'idempotent attachment is unavailable' });
      return { created: false, replayed: true, asset: staged.asset, derivatives: staged.derivatives, responseSnapshot: staged.snapshot };
    }

    const published = await this.publishPending(staged.asset.id, input.ownerUserId, input.requestId, input.ip);
    return { created: true, replayed: false, asset: published.asset, derivatives: staged.derivatives, responseSnapshot: staged.snapshot };
  }

  private async publishPending(
    attachmentId: string,
    ownerUserId: string,
    requestId?: string,
    ip?: string,
  ): Promise<{ asset: AttachmentAssetRow; changed: boolean }> {
    const current = await this.deps.assetRepo.findById(attachmentId);
    if (current === undefined || current.ownerUserId !== ownerUserId) throw new AppError('attachment_not_found', { message: 'attachment unavailable' });
    if (current.status === 'ready') return { asset: current, changed: false };
    if (current.status !== 'pending_publish') throw new AppError('invalid_state', { message: 'attachment is not publishable' });
    await this.deps.testHooks?.beforePublish?.(attachmentId);
    try {
      if (this.deps.storage.hasUploadTemp(current.storageKey)) await this.deps.storage.commitTemp(current.storageKey);
      if (!this.deps.storage.hasFinal(current.storageKey)) throw new Error('staged attachment bytes missing');
      const actual = await this.deps.storage.hashFinal(current.storageKey);
      if (actual.bytes !== current.sizeBytes || actual.sha256 !== current.sha256) throw new Error('published attachment integrity mismatch');
    } catch (err) {
      throw new AppError('internal_error', { message: `attachment publish pending: ${err instanceof Error ? err.message : 'unknown'}` });
    }
    const published = await this.deps.tx.tx(async (client) => {
      const assets = new AttachmentAssetRepository(client);
      await this.deps.testHooks?.beforeAssetLock?.('publish', attachmentId);
      const locked = await assets.lockById(attachmentId);
      if (locked === undefined || locked.ownerUserId !== ownerUserId) throw new AppError('attachment_not_found', { message: 'attachment unavailable' });
      await this.deps.testHooks?.afterAssetLock?.('publish', attachmentId);
      if (locked.status === 'ready') return { asset: locked, changed: false };
      if (locked.status !== 'pending_publish') throw new AppError('invalid_state', { message: 'attachment publish state changed' });
      const updated = await assets.updateStatus(attachmentId, 'pending_publish', 'ready');
      if (updated === undefined) throw new AppError('conflict', { message: 'attachment publish lost update' });
      await new AuditLogRepository(client).create({
        actor: 'system', action: 'attachment.publish', targetType: 'attachment_asset', targetId: attachmentId,
        before: attachmentAuditSnapshot(locked), after: attachmentAuditSnapshot(updated), requestId, ip,
      });
      await this.deps.testHooks?.beforeCommit?.('publish');
      return { asset: updated, changed: true };
    });
    if (published.changed) this.deps.syncNotifier?.bump();
    return published;
  }

  async findById(id: string, ownerUserId: string): Promise<AttachmentAssetRow | undefined> {
    return this.deps.assetRepo.findReadyByIdAndOwner(id, ownerUserId);
  }

  /** 字节读取：只有 owner 匹配且 status=ready 可读；文件缺失 → 'not_found'。 */
  async readContent(id: string, ownerUserId: string): Promise<{ asset: AttachmentAssetRow; stream: Readable } | 'not_found'> {
    const asset = await this.deps.assetRepo.findReadyByIdAndOwner(id, ownerUserId);
    if (asset === undefined) return 'not_found';
    if (!this.deps.storage.exists(asset.storageKey)) return 'not_found';
    return { asset, stream: this.deps.storage.createReadStream(asset.storageKey) };
  }

  /** 内容端点元信息（资源 + 文件总大小；Range 判定 / Content-Length 用）；文件缺失 → 'not_found'。 */
  async stat(id: string, ownerUserId: string): Promise<{ asset: AttachmentAssetRow; size: number } | 'not_found'> {
    const asset = await this.deps.assetRepo.findReadyByIdAndOwner(id, ownerUserId);
    if (asset === undefined) return 'not_found';
    const st = this.deps.storage.stat(asset.storageKey);
    if (st === undefined) return 'not_found';
    return { asset, size: st.size };
  }

  /**
   * Range 感知字节读取（Gate 3b content 端点）：
   * 返回资源元数据 + 文件总大小 + `[start, end]` 字节读取流（仅 ready）；
   * 资源不存在 / 磁盘文件缺失 → 'not_found'。调用方负责 Range 边界校验（start/end 已落在 size 内）。
   */
  async openContent(
    id: string,
    ownerUserId: string,
    range: { start: number; end: number },
  ): Promise<{ asset: AttachmentAssetRow; size: number; stream: Readable } | 'not_found'> {
    const asset = await this.deps.assetRepo.findReadyByIdAndOwner(id, ownerUserId);
    if (asset === undefined) return 'not_found';
    const st = this.deps.storage.stat(asset.storageKey);
    if (st === undefined) return 'not_found';
    return { asset, size: st.size, stream: this.deps.storage.createReadStream(asset.storageKey, range) };
  }

  /** attachment 行锁是 attach/delete 的共同串行点；有引用时拒绝删除。 */
  async delete(id: string, context: AttachmentDeleteContext): Promise<AttachmentDeleteResult> {
    const marked = await this.deps.tx.tx(async (client) => {
      const assets = new AttachmentAssetRepository(client);
      await this.deps.testHooks?.beforeAssetLock?.('delete', id);
      const locked = await assets.lockById(id);
      if (locked === undefined || locked.ownerUserId !== context.ownerUserId) return { status: 'not_found' } as const;
      await this.deps.testHooks?.afterAssetLock?.('delete', id);
      if (locked.status === 'deleted') return { status: 'already_deleted' } as const;
      if (locked.status === 'delete_pending') return { status: 'delete_pending' as const, asset: locked, changed: false };
      if (locked.status !== 'ready') return { status: 'not_found' } as const;
      const msgRefs = await new MessageAttachmentRepository(client).countByAttachment(id);
      const genRefs = await new GenerationAttachmentLinkRepository(client).countByAttachment(id);
      if (msgRefs > 0 || genRefs > 0) return { status: 'in_use' } as const;
      const updated = await assets.updateStatus(id, 'ready', 'delete_pending');
      if (updated === undefined) throw new AppError('conflict', { message: 'attachment delete lost update' });
      await new AuditLogRepository(client).create({
        actor: 'user', action: 'attachment.delete_pending', targetType: 'attachment_asset', targetId: id,
        before: attachmentAuditSnapshot(locked), after: attachmentAuditSnapshot(updated),
        requestId: context.requestId, ip: context.ip,
      });
      await this.deps.testHooks?.beforeCommit?.('delete');
      return { status: 'delete_pending' as const, asset: updated, changed: true };
    });
    if (marked.status !== 'delete_pending') return marked;
    // 只有将 ready 推进为 delete_pending 的调用负责本轮文件清理；并发/重放调用稳定返回 pending，
    // 避免两个请求同时 rename/unlink。同状态可由启动 reconciler 幂等续作。
    if (!marked.changed) return { status: 'delete_pending', asset: marked.asset };
    if (marked.changed) this.deps.syncNotifier?.bump();
    const completed = await this.completeDelete(marked.asset, context);
    return completed ? { status: 'deleted' } : { status: 'delete_pending', asset: marked.asset };
  }

  async openDerivative(
    id: string,
    ownerUserId: string,
    kind: DerivativeKind,
  ): Promise<{ derivative: AttachmentDerivativeRow; size: number; stream: Readable } | 'not_found'> {
    const asset = await this.deps.assetRepo.findReadyByIdAndOwner(id, ownerUserId);
    if (asset === undefined) return 'not_found';
    const derivative = (await this.deps.derivativeRepo.listByAttachment(id))
      .find((row) => row.kind === kind && row.status === 'ready' && row.storageKey !== null);
    if (derivative?.storageKey === null || derivative === undefined) return 'not_found';
    const st = this.deps.storage.stat(derivative.storageKey);
    if (st === undefined) return 'not_found';
    return { derivative, size: st.size, stream: this.deps.storage.createReadStream(derivative.storageKey) };
  }

  private async completeDelete(asset: AttachmentAssetRow, context: AttachmentDeleteContext): Promise<boolean> {
    try {
      await this.deps.testHooks?.beforeDeleteFile?.(asset.id);
      await this.deps.storage.quarantineForDelete(asset.storageKey);
    } catch {
      return false;
    }
    try {
      await this.deps.tx.tx(async (client) => {
        const assets = new AttachmentAssetRepository(client);
        const locked = await assets.lockById(asset.id);
        if (locked === undefined || locked.ownerUserId !== context.ownerUserId) throw new AppError('attachment_not_found', { message: 'attachment unavailable' });
        if (locked.status === 'deleted') return;
        if (locked.status !== 'delete_pending') throw new AppError('invalid_state', { message: 'attachment cleanup state changed' });
        const updated = await assets.updateStatus(asset.id, 'delete_pending', 'deleted');
        if (updated === undefined) throw new AppError('conflict', { message: 'attachment cleanup lost update' });
        await new AuditLogRepository(client).create({
          actor: 'system', action: 'attachment.delete_completed', targetType: 'attachment_asset', targetId: asset.id,
          before: attachmentAuditSnapshot(locked), after: attachmentAuditSnapshot(updated),
          requestId: context.requestId, ip: context.ip,
        });
        await this.deps.testHooks?.beforeCommit?.('delete_complete');
      });
    } catch (err) {
      await this.deps.storage.restoreQuarantinedDelete(asset.storageKey).catch(() => undefined);
      throw err;
    }
    // DB 已经是不可读 deleted；清理失败只留下受限 .delete 文件，后续 reconciler 可重试。
    await this.deps.storage.finalizeDelete(asset.storageKey).catch(() => undefined);
    return true;
  }

  /** 启动/运维恢复：只处理 DB 明确记录的状态；未知 staging 文件永不删除。 */
  async reconcilePending(): Promise<{ published: number; deleted: number; failed: number; expiredTemps: number }> {
    let published = 0;
    let deleted = 0;
    let failed = 0;
    const allAssets = await this.deps.assetRepo.listAll();
    const expiredTemps = await this.deps.storage.cleanupExpiredUploadTemps(
      new Set(allAssets.map((asset) => asset.storageKey)),
      new Date(Date.now() - 24 * 60 * 60 * 1000),
    );
    for (const asset of await this.deps.assetRepo.listByStatus('pending_publish')) {
      if (asset.ownerUserId === null) { failed += 1; continue; }
      try {
        const result = await this.publishPending(asset.id, asset.ownerUserId);
        if (result.changed) published += 1;
      } catch { failed += 1; }
    }
    for (const asset of await this.deps.assetRepo.listByStatus('delete_pending')) {
      if (asset.ownerUserId === null) { failed += 1; continue; }
      if (await this.completeDelete(asset, { ownerUserId: asset.ownerUserId })) deleted += 1;
      else failed += 1;
    }
    // 已提交 deleted 但最后 unlink 失败的受限文件可重复清理；仅按 DB 记录定位。
    for (const asset of await this.deps.assetRepo.listByStatus('deleted')) {
      await this.deps.storage.finalizeDelete(asset.storageKey).catch(() => { failed += 1; });
    }
    return { published, deleted, failed, expiredTemps };
  }

  /** 派生列表（PDF 文本 / 缩略图 / 音频转写 / 元数据等；Gate 3b DTO 用）。 */
  async listDerivatives(attachmentId: string): Promise<AttachmentDerivativeRow[]> {
    return this.deps.derivativeRepo.listByAttachment(attachmentId);
  }
}

function attachmentAuditSnapshot(asset: AttachmentAssetRow): Record<string, unknown> {
  return {
    id: asset.id,
    owner_user_id: asset.ownerUserId,
    original_name: asset.originalName,
    mime_type: asset.mimeType,
    size_bytes: asset.sizeBytes,
    sha256: asset.sha256,
    kind: asset.kind,
    status: asset.status,
  };
}
