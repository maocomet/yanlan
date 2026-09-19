/**
 * v0.2 Gate 3 附件领域类型（数据模型 + 文件存储）。
 * kind / status 与 `attachment_asset` CHECK 对齐；derivative kind / status 与
 * `attachment_derivative` CHECK 对齐（src/db/schema/index.ts）。
 */

export type AttachmentKind = 'image' | 'audio' | 'pdf' | 'document' | 'other';
export type AttachmentStatus =
  | 'uploaded'
  | 'processing'
  | 'pending_publish'
  | 'ready'
  | 'delete_pending'
  | 'failed'
  | 'deleted';

export type DerivativeKind = 'pdf_text' | 'thumbnail' | 'audio_transcript' | 'audio_meta' | 'image_meta';
export type DerivativeStatus = 'pending' | 'processing' | 'ready' | 'failed';

/** 上传服务限额（全部配置化；超限 → 413 attachment_too_large，Gate 0 D6）。 */
export interface AttachmentLimits {
  /** 单文件上限（bytes） */
  maxFileBytes: number;
  /** 单请求文件数（Gate 3b 路由用；服务层预留） */
  maxFilesPerRequest: number;
  /** 图片像素上限（width × height） */
  maxImagePixels: number;
  /** PDF 页数上限 */
  maxPdfPages: number;
  /** 音频时长上限（秒） */
  maxAudioSeconds: number;
  /** 附件总存储量（bytes，status <> 'deleted' 的 size_bytes 之和） */
  totalStorageBytes: number;
}
