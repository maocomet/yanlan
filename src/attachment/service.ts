import type { Readable } from 'node:stream';
import type { TransactionManager } from '../db/db.js';
import { AppError } from '../errors/AppError.js';
import { isPgForeignKeyViolation } from '../db/pg-errors.js';
import {
  type AttachmentAssetRow,
  AttachmentAssetRepository,
  type AttachmentDerivativeRow,
  AttachmentDerivativeRepository,
  GenerationAttachmentLinkRepository,
  MessageAttachmentRepository,
} from '../repository/index.js';
import { ulid } from '../types/ulid.js';
import { detectAttachmentType } from './mime.js';
import { probeAudioDuration, probeImageDimensions, probePdfPages } from './probe.js';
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
}

export interface AttachmentUploadInput {
  /** 原始文件名（仅展示；清洗控制字符，绝不用于磁盘路径） */
  filename?: string;
  /** 浏览器 Content-Type（**不可信**；仅未知类型兜底展示，存储以魔数探测为准） */
  declaredMime?: string;
  /** multipart 文件流（流式写临时文件，不整文件读入内存） */
  stream: Readable;
}

export interface AttachmentUploadResult {
  created: boolean;
  asset: AttachmentAssetRow;
}

export type AttachmentDeleteResult =
  | { status: 'not_found' }
  | { status: 'already_deleted' }
  | { status: 'soft_deleted'; asset: AttachmentAssetRow }
  | { status: 'deleted' };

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
 * - multipart 流式上传：流式写同目录临时文件 → 校验（大小 / 魔数 MIME / kind 限额 / 总存储量）
 *   → 原子 rename → 落行 + 派生行；失败/取消清理临时文件；
 * - MIME 以魔数探测为准，不信任扩展名与浏览器 Content-Type；unknown → 通用下载文件；
 * - 删除：被 message/generation 引用 → 只软删（FK restrict 兜底）；未引用 → 物理删除（回收）；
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
    const mimeType = detected?.mimeType ?? 'application/octet-stream';
    const kind: AttachmentKind = detected?.kind ?? 'other';
    const originalName = sanitizeFilename(input.filename);

    // 3. kind 限额 + 元数据 + 派生行；探测失败 → 原文件仍可保存（派生行标 failed）。
    const metadata: Record<string, unknown> = {};
    const derivatives: DerivativeDraft[] = [];
    try {
      if (kind === 'image') {
        const dims = probeImageDimensions(
          stats.header,
          mimeType as 'image/png' | 'image/jpeg' | 'image/webp',
        );
        const pixels = dims.width * dims.height;
        if (pixels > this.limits.maxImagePixels) {
          await this.deps.storage.removeTemp(storageKey);
          throw new AppError('payload_too_large', {
            message: `图片像素超限（${pixels} > ${this.limits.maxImagePixels}）`,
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
        const probe = await probeAudioDuration(this.deps.storage.tempPathFor(storageKey), mimeType, {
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

    // 4. 总存储量限额（status <> 'deleted' 之和 + 新文件）。
    const used = await this.deps.assetRepo.sumActiveSizeBytes();
    if (used + stats.bytes > this.limits.totalStorageBytes) {
      await this.deps.storage.removeTemp(storageKey);
      throw new AppError('payload_too_large', {
        message: `附件总存储超限（${used + stats.bytes} > ${this.limits.totalStorageBytes}）`,
      });
    }

    // 5. 校验通过 → 原子 rename → 落行 + 派生行；落行失败 → 删文件。
    await this.deps.storage.commitTemp(storageKey);
    try {
      const asset = await this.deps.assetRepo.create({
        id,
        storageKey,
        originalName: originalName === '' ? storageKey : originalName,
        mimeType,
        sizeBytes: stats.bytes,
        sha256: stats.sha256,
        kind,
        status: 'ready',
        metadata,
      });
      for (const d of derivatives) {
        await this.deps.derivativeRepo.create({
          attachmentId: id,
          kind: d.kind,
          status: d.status,
          metadata: d.metadata,
          errorCode: d.errorCode,
        });
      }
      return { created: true, asset };
    } catch (err) {
      await this.deps.storage.deleteFile(storageKey).catch(() => undefined);
      throw err;
    }
  }

  async findById(id: string): Promise<AttachmentAssetRow | undefined> {
    return this.deps.assetRepo.findById(id);
  }

  /** 字节读取：返回资源元数据 + 磁盘读取流（含 deleted 历史可读）；文件缺失 → 'not_found'。 */
  async readContent(id: string): Promise<{ asset: AttachmentAssetRow; stream: Readable } | 'not_found'> {
    const asset = await this.deps.assetRepo.findById(id);
    if (asset === undefined) return 'not_found';
    if (!this.deps.storage.exists(asset.storageKey)) return 'not_found';
    return { asset, stream: this.deps.storage.createReadStream(asset.storageKey) };
  }

  /** 内容端点元信息（资源 + 文件总大小；Range 判定 / Content-Length 用）；文件缺失 → 'not_found'。 */
  async stat(id: string): Promise<{ asset: AttachmentAssetRow; size: number } | 'not_found'> {
    const asset = await this.deps.assetRepo.findById(id);
    if (asset === undefined) return 'not_found';
    const st = this.deps.storage.stat(asset.storageKey);
    if (st === undefined) return 'not_found';
    return { asset, size: st.size };
  }

  /**
   * Range 感知字节读取（Gate 3b content 端点）：
   * 返回资源元数据 + 文件总大小 + `[start, end]` 字节读取流（含 deleted 历史可读）；
   * 资源不存在 / 磁盘文件缺失 → 'not_found'。调用方负责 Range 边界校验（start/end 已落在 size 内）。
   */
  async openContent(
    id: string,
    range: { start: number; end: number },
  ): Promise<{ asset: AttachmentAssetRow; size: number; stream: Readable } | 'not_found'> {
    const asset = await this.deps.assetRepo.findById(id);
    if (asset === undefined) return 'not_found';
    const st = this.deps.storage.stat(asset.storageKey);
    if (st === undefined) return 'not_found';
    return { asset, size: st.size, stream: this.deps.storage.createReadStream(asset.storageKey, range) };
  }

  /**
   * 删除：被 message_attachment / generation_attachment_link 引用（FK restrict 兜底）→ 只软删
   * （历史保留、文件保留）；未引用 → 物理删除（行 + 文件 best-effort）。删除竞态：并发出现引用
   * 触发 FK violation → 转软删。
   */
  async delete(id: string): Promise<AttachmentDeleteResult> {
    const asset = await this.deps.assetRepo.findById(id);
    if (asset === undefined) return { status: 'not_found' };
    if (asset.status === 'deleted') return { status: 'already_deleted' };

    const msgRefs = await this.deps.messageAttachmentRepo.countByAttachment(id);
    const genRefs = await this.deps.generationAttachmentLinkRepo.countByAttachment(id);
    if (msgRefs > 0 || genRefs > 0) {
      const updated = await this.deps.assetRepo.softDelete(id);
      if (updated === undefined) return { status: 'already_deleted' };
      return { status: 'soft_deleted', asset: updated };
    }

    try {
      const deleted = await this.deps.assetRepo.hardDelete(id);
      if (!deleted) return { status: 'already_deleted' };
      await this.deps.storage.deleteFile(asset.storageKey).catch(() => undefined);
      return { status: 'deleted' };
    } catch (err) {
      // 删除竞态：并发插入了引用 → FK restrict 拦截 → 转软删（文件不丢）。
      if (isPgForeignKeyViolation(err)) {
        const updated = await this.deps.assetRepo.softDelete(id);
        if (updated === undefined) return { status: 'already_deleted' };
        return { status: 'soft_deleted', asset: updated };
      }
      throw err;
    }
  }

  /** 派生列表（PDF 文本 / 缩略图 / 音频转写 / 元数据等；Gate 3b DTO 用）。 */
  async listDerivatives(attachmentId: string): Promise<AttachmentDerivativeRow[]> {
    return this.deps.derivativeRepo.listByAttachment(attachmentId);
  }
}
