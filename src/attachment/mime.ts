import type { AttachmentKind } from './types.js';

/**
 * v0.2 Gate 3 附件 MIME 魔数探测（任务书 §4.2 / Gate 0 D6）。
 * - 以 magic bytes / 可靠探测为准，**不信任扩展名与浏览器 Content-Type**；
 * - 至少支持 image/png、image/jpeg、image/webp、application/pdf、
 *   audio/mpeg、audio/mp4、audio/wav、audio/ogg；未知 → undefined（按通用下载文件保存）；
 * - original_name 仅展示（清洗控制字符在 service），绝不用于磁盘路径。
 *
 * 依赖方向：仅依赖 ./types；被 AttachmentService.uploadStream 校验链消费。
 */

/** 受支持类型 → kind 映射（未知类型 → 通用下载，kind='other'）。 */
export const SUPPORTED_ATTACHMENT_TYPES: Record<string, AttachmentKind> = {
  'image/png': 'image',
  'image/jpeg': 'image',
  'image/webp': 'image',
  'application/pdf': 'pdf',
  'audio/mpeg': 'audio',
  'audio/mp4': 'audio',
  'audio/wav': 'audio',
  'audio/ogg': 'audio',
};

export interface DetectedAttachmentType {
  mimeType: string;
  kind: AttachmentKind;
}

/**
 * 魔数嗅探（可靠探测）：只读 header 前 512 字节（流式上传期间已缓冲，不整文件读入内存）。
 * 无法识别 → undefined（由调用方保存为通用下载文件，不送入不支持的模型）。
 */
export function detectAttachmentType(header: Buffer): DetectedAttachmentType | undefined {
  // PNG（8 字节签名，镜像 avatar mime）
  if (
    header.length >= 8 &&
    header[0] === 0x89 &&
    header[1] === 0x50 &&
    header[2] === 0x4e &&
    header[3] === 0x47 &&
    header[4] === 0x0d &&
    header[5] === 0x0a &&
    header[6] === 0x1a &&
    header[7] === 0x0a
  ) {
    return { mimeType: 'image/png', kind: 'image' };
  }
  // JPEG（SOI FF D8 FF）
  if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
    return { mimeType: 'image/jpeg', kind: 'image' };
  }
  // WebP（RIFF....WEBP）
  if (
    header.length >= 12 &&
    header.toString('latin1', 0, 4) === 'RIFF' &&
    header.toString('latin1', 8, 12) === 'WEBP'
  ) {
    return { mimeType: 'image/webp', kind: 'image' };
  }
  // PDF（%PDF-）
  if (header.length >= 5 && header.toString('latin1', 0, 5) === '%PDF-') {
    return { mimeType: 'application/pdf', kind: 'pdf' };
  }
  // OGG（OggS）
  if (header.length >= 4 && header.toString('latin1', 0, 4) === 'OggS') {
    return { mimeType: 'audio/ogg', kind: 'audio' };
  }
  // WAV（RIFF....WAVE）
  if (
    header.length >= 12 &&
    header.toString('latin1', 0, 4) === 'RIFF' &&
    header.toString('latin1', 8, 12) === 'WAVE'
  ) {
    return { mimeType: 'audio/wav', kind: 'audio' };
  }
  // MP3：ID3v2 标签头，或 MPEG 音频帧同步（0xFF Ex/Fx）
  if (header.length >= 3 && header.toString('latin1', 0, 3) === 'ID3') {
    return { mimeType: 'audio/mpeg', kind: 'audio' };
  }
  if (header.length >= 2 && header[0] === 0xff && (header[1]! & 0xe0) === 0xe0) {
    return { mimeType: 'audio/mpeg', kind: 'audio' };
  }
  // MP4 / M4A（ISO BMFF：size(4) + 'ftyp'）
  if (
    header.length >= 12 &&
    header.toString('latin1', 4, 8) === 'ftyp'
  ) {
    const majorBrand = header.toString('latin1', 8, 12);
    // M4A 家族（音频）→ audio/mp4；其它（如 isom/mp42 视频）→ 通用下载（kind='other'）。
    if (majorBrand === 'M4A ') {
      return { mimeType: 'audio/mp4', kind: 'audio' };
    }
    return { mimeType: 'video/mp4', kind: 'other' };
  }
  return undefined;
}

/** 精确白名单判定（供协议 / 测试使用；未知类型按通用下载处理，不入白名单）。 */
export function isSupportedAttachmentType(mimeType: string): boolean {
  return mimeType in SUPPORTED_ATTACHMENT_TYPES;
}
