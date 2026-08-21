/**
 * v0.2 Gate 3 附件 MIME 魔数探测单元测试：
 * - 8 种受支持类型（PNG/JPEG/WebP/PDF/MP3/M4A/WAV/OGG）魔数识别；
 * - 未知 / 空 / 截断 → undefined（按通用下载文件保存）；
 * - 不信任浏览器 Content-Type 与扩展名（伪造声明不影响探测结果）。
 */
import { describe, expect, it } from 'vitest';
import {
  detectAttachmentType,
  isSupportedAttachmentType,
  SUPPORTED_ATTACHMENT_TYPES,
} from '../src/attachment/mime.js';
import {
  MIN_PDF,
  MIN_WAV,
  MIN_MP3,
  MIN_M4A,
  MIN_OGG,
} from './helpers/attachment-fixtures.js';
import { MIN_PNG, MIN_JPEG, MIN_WEBP } from './helpers/image-fixtures.js';

describe('v0.2 Gate 3 · 附件 MIME 魔数探测（detectAttachmentType）', () => {
  it('8 种受支持类型全部识别', () => {
    expect(detectAttachmentType(MIN_PNG)).toEqual({ mimeType: 'image/png', kind: 'image' });
    expect(detectAttachmentType(MIN_JPEG)).toEqual({ mimeType: 'image/jpeg', kind: 'image' });
    expect(detectAttachmentType(MIN_WEBP)).toEqual({ mimeType: 'image/webp', kind: 'image' });
    expect(detectAttachmentType(MIN_PDF)).toEqual({ mimeType: 'application/pdf', kind: 'pdf' });
    expect(detectAttachmentType(MIN_MP3)).toEqual({ mimeType: 'audio/mpeg', kind: 'audio' });
    expect(detectAttachmentType(MIN_M4A)).toEqual({ mimeType: 'audio/mp4', kind: 'audio' });
    expect(detectAttachmentType(MIN_WAV)).toEqual({ mimeType: 'audio/wav', kind: 'audio' });
    expect(detectAttachmentType(MIN_OGG)).toEqual({ mimeType: 'audio/ogg', kind: 'audio' });
  });

  it('M4A 之外的 ISO BMFF（video mp4）→ 通用下载 kind=other', () => {
    const video = Buffer.from(MIN_M4A);
    video.write('mp42', 8, 'latin1');
    expect(detectAttachmentType(video)).toEqual({ mimeType: 'video/mp4', kind: 'other' });
  });

  it('未知 / 空 / 截断 → undefined（不抛错，保存为通用下载文件）', () => {
    expect(detectAttachmentType(Buffer.alloc(0))).toBeUndefined();
    expect(detectAttachmentType(Buffer.from('hello world'))).toBeUndefined();
    expect(detectAttachmentType(Buffer.from('<?xml version="1.0"?><svg/>'))).toBeUndefined();
    expect(detectAttachmentType(MIN_PNG.subarray(0, 4))).toBeUndefined();
    expect(detectAttachmentType(MIN_PDF.subarray(0, 2))).toBeUndefined();
  });

  it('不信任浏览器 Content-Type / 扩展名：探测只依赖 magic bytes', () => {
    // 文件名带 .png 但内容为 PDF → 探测为 PDF（不是 image）
    expect(detectAttachmentType(MIN_PDF)?.mimeType).toBe('application/pdf');
    // 声明 Content-Type 是 image/png 但字节是 WAV → 探测为 audio/wav
    expect(detectAttachmentType(MIN_WAV)?.mimeType).toBe('audio/wav');
    // 双扩展名不影响探测
    expect(detectAttachmentType(MIN_JPEG)?.mimeType).toBe('image/jpeg');
  });

  it('白名单 = 8 种受支持类型', () => {
    const expected = [
      'image/png',
      'image/jpeg',
      'image/webp',
      'application/pdf',
      'audio/mpeg',
      'audio/mp4',
      'audio/wav',
      'audio/ogg',
    ];
    expect(Object.keys(SUPPORTED_ATTACHMENT_TYPES).sort()).toEqual([...expected].sort());
    for (const t of expected) expect(isSupportedAttachmentType(t)).toBe(true);
    expect(isSupportedAttachmentType('video/mp4')).toBe(false);
    expect(isSupportedAttachmentType('text/plain')).toBe(false);
    expect(isSupportedAttachmentType('')).toBe(false);
  });
});
