/**
 * 8.0 MIME 测试 fixture：**完整最小合法图片**（魔数 + 尺寸可解析，~15–33 字节）。
 * 8-1 正式校验要求魔数嗅探 + 白名单 + width/height 像素解析——7.1 的 16 字节「假 PNG 头」
 * 升级为这些可被 parseImageDimensions 解析的最小合法字节。
 * 全部为测试用假图片字节，不含真实 Secret（Secret 边界）。
 */
import { crc32 } from 'node:zlib';

export interface ImageFixture {
  bytes: Buffer;
  width: number;
  height: number;
  mimeType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
}

/** 完整最小 PNG：签名(8) + IHDR 块(length 4 + 'IHDR' 4 + data 13 + CRC 4)；1×1 RGBA。 */
export const MIN_PNG: Buffer = (() => {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(1, 0); // width
  ihdrData.writeUInt32BE(1, 4); // height
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 6; // color type RGBA
  ihdrData[10] = 0; // compression
  ihdrData[11] = 0; // filter
  ihdrData[12] = 0; // interlace
  const type = Buffer.from('IHDR', 'latin1');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(13, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([type, ihdrData])) >>> 0, 0);
  return Buffer.concat([sig, len, type, ihdrData, crc]);
})();

/** 完整最小 JPEG：SOI + SOF0(length 9) + EOI；1×1。 */
export const MIN_JPEG: Buffer = Buffer.from([
  0xff, 0xd8, // SOI
  0xff, 0xc0, // SOF0
  0x00, 0x09, // 段长度 = 9
  0x08, // precision
  0x00, 0x01, // height = 1
  0x00, 0x01, // width = 1
  0x01, // components = 1
  0x01, 0x11, 0x00, // component 1（id / sampling / quant table）
  0xff, 0xd9, // EOI
]);

/** 完整最小 GIF89a：头(6) + width/height LE uint16；1×1。 */
export const MIN_GIF: Buffer = Buffer.concat([
  Buffer.from('GIF89a', 'latin1'),
  Buffer.from([0x01, 0x00, 0x01, 0x00]),
]);

/** 完整最小 WebP（VP8X canvas）：RIFF(12) + VP8X(4) + chunk size(4) + flags(1) + reserved(3) + canvas(6)；2×1。 */
export const MIN_WEBP: Buffer = (() => {
  const b = Buffer.alloc(30);
  b.write('RIFF', 0, 'latin1');
  b.writeUInt32LE(30 - 8, 4); // RIFF chunk size = 文件大小 - 8
  b.write('WEBP', 8, 'latin1');
  b.write('VP8X', 12, 'latin1');
  b.writeUInt32LE(10, 16); // VP8X chunk size（flags 1 + reserved 3 + canvas 6）
  b[20] = 0; // flags
  b.writeUIntLE(1, 24, 3); // canvas width - 1 = 1 → width 2
  b.writeUIntLE(0, 27, 3); // canvas height - 1 = 0 → height 1
  return b;
})();

/** 最小 WebP lossy（VP8 key-frame header）；3×2。 */
export const MIN_WEBP_VP8: Buffer = (() => {
  const b = Buffer.alloc(30);
  b.write('RIFF', 0, 'latin1');
  b.writeUInt32LE(22, 4);
  b.write('WEBP', 8, 'latin1');
  b.write('VP8 ', 12, 'latin1');
  b.writeUInt32LE(10, 16);
  // frame tag(3) 默认为 0；随后是 key-frame start code。
  b.set([0x9d, 0x01, 0x2a], 23);
  b.writeUInt16LE(3, 26);
  b.writeUInt16LE(2, 28);
  return b;
})();

/** 最小 WebP lossless（VP8L dimension header）；4×3。 */
export const MIN_WEBP_VP8L: Buffer = (() => {
  const b = Buffer.alloc(26);
  b.write('RIFF', 0, 'latin1');
  b.writeUInt32LE(18, 4);
  b.write('WEBP', 8, 'latin1');
  b.write('VP8L', 12, 'latin1');
  b.writeUInt32LE(5, 16);
  b[20] = 0x2f;
  b.writeUInt32LE((4 - 1) | ((3 - 1) << 14), 21);
  return b;
})();

export const IMAGE_FIXTURES: ImageFixture[] = [
  { bytes: MIN_PNG, width: 1, height: 1, mimeType: 'image/png' },
  { bytes: MIN_JPEG, width: 1, height: 1, mimeType: 'image/jpeg' },
  { bytes: MIN_GIF, width: 1, height: 1, mimeType: 'image/gif' },
  { bytes: MIN_WEBP, width: 2, height: 1, mimeType: 'image/webp' },
  { bytes: MIN_WEBP_VP8, width: 3, height: 2, mimeType: 'image/webp' },
  { bytes: MIN_WEBP_VP8L, width: 4, height: 3, mimeType: 'image/webp' },
];
