import { AppError } from '../errors/AppError.js';

/**
 * 8.0（8-1）正式 MIME 校验：魔数嗅探 + 精确白名单 + width/height 像素解析。
 * 8-1：**正式 MIME / 尺寸校验为 8.0 唯一上传校验升级**——加法替换 7.1 存储安全最小校验；
 * §16 确认 §12 ②：白名单 = PNG / JPEG / GIF / WebP 4 格式，**SVG 拒绝**（XML 风险）；
 * §13 ②：全 4 格式尺寸解析（WebP 用 VP8X canvas 24-bit LE）；解析失败 → `validation_error`。
 *
 * 依赖方向：仅依赖 errors/AppError；被 AvatarService.upload 校验链消费。
 * 本层不写盘 / 不插行——校验失败严格拒绝（§12 ③，不提供「仅告警记录」宽松模式）。
 */

/** 精确白名单（§16 确认 §12 ②；拒绝 SVG）。 */
export const ALLOWED_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;
export type AllowedImageType = (typeof ALLOWED_IMAGE_TYPES)[number];

export interface ImageDimensions {
  width: number;
  height: number;
}

/**
 * 魔数嗅探（8-1）：PNG `89 50 4E 47 0D 0A 1A 0A` / JPEG `FF D8 FF` /
 * GIF `47 49 46 38 37|39 61` / WebP `52 49 46 46 .... 57 45 42 50`。
 * 无法识别 → undefined（由调用方按校验链抛 validation_error）。
 */
export function detectImageType(buffer: Buffer): AllowedImageType | undefined {
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buffer.length >= 6 &&
    buffer[0] === 0x47 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x38 &&
    (buffer[4] === 0x37 || buffer[4] === 0x39) &&
    buffer[5] === 0x61
  ) {
    return 'image/gif';
  }
  if (
    buffer.length >= 12 &&
    buffer.toString('latin1', 0, 4) === 'RIFF' &&
    buffer.toString('latin1', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  return undefined;
}

/** 白名单判定（§16 确认 §12 ②；非白名单 → validation_error，严格拒绝）。 */
export function isAllowedImageType(type: string): boolean {
  return (ALLOWED_IMAGE_TYPES as readonly string[]).includes(type);
}

/**
 * width / height 像素解析（§13 ②：全 4 格式；解析失败 → validation_error）。
 * - PNG：IHDR（signature 8 + length 4 + 'IHDR' 4 + width offset 16 / height offset 20，BE uint32）；
 * - GIF：头 offset 6 / 8（LE uint16）；
 * - JPEG：SOF0/SOF2 marker scan（`FF C0-CF`，排除 C4 / C8 / CC；height 在 precision 后 2 字节 BE，width 再 2 字节）；
 * - WebP：VP8X canvas、VP8 lossy frame header、VP8L lossless header。
 */
export function parseImageDimensions(buffer: Buffer, type: AllowedImageType): ImageDimensions {
  switch (type) {
    case 'image/png':
      return parsePngDimensions(buffer);
    case 'image/gif':
      return parseGifDimensions(buffer);
    case 'image/jpeg':
      return parseJpegDimensions(buffer);
    case 'image/webp':
      return parseWebpDimensions(buffer);
    default:
      return fail('未知图片类型');
  }
}

function fail(message: string): never {
  throw new AppError('validation_error', { message: `图片尺寸解析失败：${message}` });
}

function parsePngDimensions(buffer: Buffer): ImageDimensions {
  // 至少覆盖到 IHDR height（offset 20 + 4）。
  if (buffer.length < 24) return fail('PNG 文件过短，无法解析尺寸');
  if (buffer.toString('latin1', 12, 16) !== 'IHDR') return fail('PNG 缺少 IHDR 块');
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (width === 0 || height === 0) return fail('PNG 尺寸非法（0 宽或高）');
  return { width, height };
}

function parseGifDimensions(buffer: Buffer): ImageDimensions {
  if (buffer.length < 10) return fail('GIF 文件过短，无法解析尺寸');
  const width = buffer.readUInt16LE(6);
  const height = buffer.readUInt16LE(8);
  if (width === 0 || height === 0) return fail('GIF 尺寸非法（0 宽或高）');
  return { width, height };
}

/** SOF0–SOF15（`FF C0-CF`），排除 DHT(C4) / JPG(C8) / DAC(CC)。 */
const SOF_MARKERS = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

function parseJpegDimensions(buffer: Buffer): ImageDimensions {
  // SOI（FF D8）之后逐段扫描；每段：FF + marker code（跳过 FF 填充）+ 2 字节 BE 长度。
  let i = 2;
  while (i + 3 < buffer.length) {
    if (buffer[i] !== 0xff) {
      i += 1;
      continue;
    }
    let j = i;
    while (j < buffer.length && buffer[j] === 0xff) j += 1;
    if (j >= buffer.length) break;
    const marker = buffer[j]!;
    const segStart = j + 1;
    // 无载荷独立标记：TEM / RSTn / SOI / EOI。
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xd8 || marker === 0xd9) {
      i = segStart;
      continue;
    }
    if (segStart + 2 > buffer.length) break;
    const len = buffer.readUInt16BE(segStart);
    if (len < 2) break;
    const body = segStart + 2;
    if (SOF_MARKERS.has(marker)) {
      // SOF 载荷：precision(1) + height(2) + width(2) + components…
      if (body + 5 > buffer.length) return fail('JPEG SOF 段过短，无法解析尺寸');
      const height = buffer.readUInt16BE(body + 1);
      const width = buffer.readUInt16BE(body + 3);
      if (width === 0 || height === 0) return fail('JPEG 尺寸非法（0 宽或高）');
      return { width, height };
    }
    i = segStart + len;
  }
  return fail('JPEG 未找到 SOF 段，无法解析尺寸');
}

function parseWebpDimensions(buffer: Buffer): ImageDimensions {
  if (buffer.length < 20) return fail('WebP 文件过短，无法解析尺寸');
  if (buffer.toString('latin1', 0, 4) !== 'RIFF' || buffer.toString('latin1', 8, 12) !== 'WEBP') {
    return fail('WebP RIFF 头非法');
  }

  const fourcc = buffer.toString('latin1', 12, 16);
  let width: number;
  let height: number;
  if (fourcc === 'VP8X') {
    // flags(1) + reserved(3) + canvas width/height 24-bit LE（存储值 + 1）。
    if (buffer.length < 30) return fail('WebP VP8X 文件过短，无法解析尺寸');
    width = buffer.readUIntLE(24, 3) + 1;
    height = buffer.readUIntLE(27, 3) + 1;
  } else if (fourcc === 'VP8L') {
    // lossless bitstream：signature 0x2f + 14-bit width-1 + 14-bit height-1。
    if (buffer.length < 25 || buffer[20] !== 0x2f) return fail('WebP VP8L 头非法');
    const bits = buffer.readUInt32LE(21);
    width = (bits & 0x3fff) + 1;
    height = ((bits >>> 14) & 0x3fff) + 1;
  } else if (fourcc === 'VP8 ') {
    // lossy key frame：3-byte frame tag + start code 9d 01 2a + 14-bit width/height。
    if (
      buffer.length < 30 ||
      buffer[23] !== 0x9d ||
      buffer[24] !== 0x01 ||
      buffer[25] !== 0x2a
    ) {
      return fail('WebP VP8 帧头非法');
    }
    width = buffer.readUInt16LE(26) & 0x3fff;
    height = buffer.readUInt16LE(28) & 0x3fff;
  } else {
    return fail(`WebP 不支持的容器类型（${fourcc || 'empty'}）`);
  }
  if (width === 0 || height === 0) return fail('WebP 尺寸非法');
  return { width, height };
}
