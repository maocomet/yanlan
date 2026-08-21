/**
 * 8.0（8-1）MIME 魔数嗅探 + 白名单 + width/height 像素解析 单元测试：
 * - detectImageType：4 格式合法魔数；非法 / 空 / 截断 → undefined；
 * - isAllowedImageType：PNG/JPEG/GIF/WebP 白名单，SVG 拒绝；
 * - parseImageDimensions：4 格式返回预期尺寸；
 * - 解析失败（截断 / 无 SOF / 非 VP8X / 0 尺寸）→ AppError('validation_error')。
 */
import { describe, expect, it } from 'vitest';
import {
  detectImageType,
  isAllowedImageType,
  parseImageDimensions,
  ALLOWED_IMAGE_TYPES,
} from '../src/avatar/mime.js';
import {
  IMAGE_FIXTURES,
  MIN_GIF,
  MIN_JPEG,
  MIN_PNG,
  MIN_WEBP,
  MIN_WEBP_VP8,
  MIN_WEBP_VP8L,
} from './helpers/image-fixtures.js';

describe('8.0 · MIME 魔数嗅探（detectImageType）', () => {
  it('4 格式合法魔数全部识别', () => {
    expect(detectImageType(MIN_PNG)).toBe('image/png');
    expect(detectImageType(MIN_JPEG)).toBe('image/jpeg');
    expect(detectImageType(MIN_GIF)).toBe('image/gif');
    expect(detectImageType(MIN_WEBP)).toBe('image/webp');
    expect(detectImageType(MIN_WEBP_VP8)).toBe('image/webp');
    expect(detectImageType(MIN_WEBP_VP8L)).toBe('image/webp');
  });

  it('非法 / 空 / 截断 → undefined（不抛错）', () => {
    expect(detectImageType(Buffer.alloc(0))).toBeUndefined();
    expect(detectImageType(Buffer.from('hello world'))).toBeUndefined();
    // 16 字节假 PNG 头（7.1 旧测试数据）：魔数完整但**无 IHDR 尺寸**——嗅探仍识别 PNG（8-1 加法：
    // 嗅探看魔数，尺寸解析单独失败抛 validation_error）。
    const oldFakeHeader = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    ]);
    expect(detectImageType(oldFakeHeader)).toBe('image/png');
    // 截断的 WebP（只有 RIFF/WEBP 12 字节，无 VP8X）
    expect(detectImageType(MIN_WEBP.subarray(0, 12))).toBe('image/webp');
    // GIF87a vs GIF89a
    const gif87 = Buffer.concat([Buffer.from('GIF87a', 'latin1'), Buffer.from([0x01, 0x00, 0x01, 0x00])]);
    expect(detectImageType(gif87)).toBe('image/gif');
  });
});

describe('8.0 · MIME 白名单（isAllowedImageType）', () => {
  it('白名单 = PNG / JPEG / GIF / WebP 4 格式', () => {
    expect(ALLOWED_IMAGE_TYPES).toEqual(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
    for (const t of ALLOWED_IMAGE_TYPES) expect(isAllowedImageType(t)).toBe(true);
  });

  it('SVG 拒绝（§16 确认 §12 ②：XML 风险）；其它非白名单拒绝', () => {
    expect(isAllowedImageType('image/svg+xml')).toBe(false);
    expect(isAllowedImageType('image/x-icon')).toBe(false);
    expect(isAllowedImageType('application/pdf')).toBe(false);
    expect(isAllowedImageType('image/png;base64')).toBe(false);
    expect(isAllowedImageType('')).toBe(false);
  });
});

describe('8.0 · width/height 像素解析（parseImageDimensions）', () => {
  it('4 格式解析出预期尺寸', () => {
    for (const f of IMAGE_FIXTURES) {
      expect(parseImageDimensions(f.bytes, f.mimeType)).toEqual({ width: f.width, height: f.height });
    }
  });

  it('WebP 的 VP8X / VP8 / VP8L 三种标准容器都可解析', () => {
    expect(parseImageDimensions(MIN_WEBP, 'image/webp')).toEqual({ width: 2, height: 1 });
    expect(parseImageDimensions(MIN_WEBP_VP8, 'image/webp')).toEqual({ width: 3, height: 2 });
    expect(parseImageDimensions(MIN_WEBP_VP8L, 'image/webp')).toEqual({ width: 4, height: 3 });
  });

  it('解析失败 → AppError validation_error（400 语义；8-1 严格拒绝）', () => {
    const cases: Array<[Buffer, 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp']> = [
      // 7.1 旧假 PNG 头：魔数 + IHDR 头但无 width/height（16 字节）→ 尺寸解析失败
      [
        Buffer.from([
          0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
        ]),
        'image/png',
      ],
      // JPEG 只有 SOI（无 SOF 段）
      [Buffer.from([0xff, 0xd8, 0xff, 0xd9]), 'image/jpeg'],
      // WebP 只有 RIFF 头（无 VP8X）
      [MIN_WEBP.subarray(0, 12), 'image/webp'],
      // GIF 头截断（只有 6 字节签名）
      [Buffer.from('GIF89a', 'latin1'), 'image/gif'],
      // PNG 尺寸为 0
      [
        (() => {
          const b = Buffer.from(MIN_PNG);
          b.writeUInt32BE(0, 16);
          return b;
        })(),
        'image/png',
      ],
    ];
    for (const [buf, type] of cases) {
      let thrown: unknown;
      try {
        parseImageDimensions(buf, type);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeDefined();
      expect((thrown as { code?: string }).code).toBe('validation_error');
    }
  });

  it('JPEG SOF2（渐进式）也解析；非 SOF 段跳过', () => {
    // SOI + APP0 + SOF2（含 width=3 height=2）+ EOI
    const jpeg = Buffer.from([
      0xff, 0xd8, // SOI
      0xff, 0xe0, // APP0
      0x00, 0x04, // 段长度 = 4（0 载荷）
      0x00, 0x00, // 载荷 2 字节（占位）
      0xff, 0xc2, // SOF2
      0x00, 0x09, // 长度 = 9
      0x08, // precision
      0x00, 0x02, // height = 2
      0x00, 0x03, // width = 3
      0x01, 0x01, 0x11, 0x00, // components
      0xff, 0xd9, // EOI
    ]);
    expect(parseImageDimensions(jpeg, 'image/jpeg')).toEqual({ width: 3, height: 2 });
  });
});
