import { open, type FileHandle } from 'node:fs/promises';
import { parseImageDimensions, type ImageDimensions } from '../avatar/mime.js';
import { AppError } from '../errors/AppError.js';

/**
 * v0.2 Gate 3 派生处理·基本探测（任务书 §4.2 / Gate 0 D3）：
 * - PDF 页数探测 / 图片解码（尺寸/像素）/ 音频时长探测，**均有超时 + 资源（扫描字节数）限制**；
 * - 探测失败不影响原文件可下载：返回 undefined → service 把对应 `attachment_derivative`
 *   标记 `status='failed'` + `error_code`；
 * - 完整 PDF 文本提取 / 音频转写属 Gate 4；本层只保证表结构与 status 语义就绪。
 */

export interface ProbeOptions {
  timeoutMs: number;
  scanLimitBytes: number;
}

/** 超时 + 异常统一 → undefined（探测 best-effort；失败不代表上传失败）。 */
function withTimeout<T>(fn: () => Promise<T>, timeoutMs: number): Promise<T | undefined> {
  // An exhausted budget must not race fast file I/O against the next timer turn.
  if (timeoutMs <= 0) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      settled = true;
      resolve(undefined);
    }, timeoutMs);
    fn().then(
      (v) => {
        if (settled) return;
        clearTimeout(timer);
        resolve(v);
      },
      () => {
        if (settled) return;
        clearTimeout(timer);
        resolve(undefined);
      },
    );
  });
}

async function readFull(fh: FileHandle, buf: Buffer, position: number): Promise<void> {
  let read = 0;
  while (read < buf.length) {
    const res = await fh.read(buf, read, buf.length - read, position + read);
    if (res.bytesRead === 0) throw new Error('short read');
    read += res.bytesRead;
  }
}

/** 图片解码（尺寸解析）：复用 avatar 的魔数/尺寸解析器；失败抛 AppError（图片破损 → 拒绝上传）。 */
export function probeImageDimensions(header: Buffer, mimeType: 'image/png' | 'image/jpeg' | 'image/webp'): ImageDimensions {
  return parseImageDimensions(header, mimeType);
}

/** JPEG APP/EXIF segments can precede SOF by megabytes. Seek over them instead
 * of interpreting the 512-byte MIME sniff window as the complete image header.
 * Bounded reads, scan distance, segment count and elapsed time remain enforced.
 */
export async function probeUploadedImageDimensions(
  filePath: string, header: Buffer, mimeType: 'image/png' | 'image/jpeg' | 'image/webp', opts: ProbeOptions,
): Promise<ImageDimensions> {
  if (mimeType !== 'image/jpeg') return probeImageDimensions(header, mimeType);
  const fail = (): never => { throw new AppError('validation_error', {
    message: 'JPEG header is invalid, incomplete or exceeds the bounded scan limit',
    userMessage: '无法读取 JPEG 尺寸；图片可能损坏或元数据过大，请重新导出图片后上传',
  }); };
  if (header[0] !== 0xff || header[1] !== 0xd8) return fail();
  const fh = await open(filePath, 'r');
  try {
    const size = (await fh.stat()).size;
    const limit = Math.min(size, opts.scanLimitBytes);
    const deadline = Date.now() + opts.timeoutMs;
    let pos = 2;
    const read = async (n: number): Promise<Buffer> => {
      if (pos + n > limit || Date.now() > deadline) return fail();
      const bytes = Buffer.alloc(n); await readFull(fh, bytes, pos); pos += n; return bytes;
    };
    for (let segments = 0; segments < 4096; segments++) {
      if ((await read(1))[0] !== 0xff) return fail();
      let marker = 0xff, fills = 0;
      while (marker === 0xff && fills++ < 256) marker = (await read(1))[0]!;
      if (marker === 0xff || marker === 0x00 || marker === 0xda || marker === 0xd9) return fail();
      if (marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      const lengthBytes = await read(2), length = lengthBytes.readUInt16BE();
      if (length < 2 || pos + length - 2 > limit) return fail();
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        if (length < 7) return fail();
        const dimensions = await read(5);
        return parseImageDimensions(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, marker]), lengthBytes, dimensions]), mimeType);
      }
      pos += length - 2;
    }
    return fail();
  } finally { await fh.close(); }
}

// ── PDF 页数探测 ─────────────────────────────────────────────────────────────
/** 页数判定：优先 Pages 树 `/Count N`（权威总数）；否则统计 `/Type /Page`（排除 /Pages）。 */
export async function probePdfPages(
  filePath: string,
  opts: ProbeOptions,
): Promise<{ pages: number } | undefined> {
  return withTimeout(async () => {
    const fh = await open(filePath, 'r');
    try {
      const size = (await fh.stat()).size;
      const toRead = Math.min(size, opts.scanLimitBytes);
      const buf = Buffer.alloc(toRead);
      await readFull(fh, buf, 0);
      const text = buf.toString('latin1');
      const countMatches = [...text.matchAll(/\/Count\s+(\d+)/g)].map((m) => parseInt(m[1]!, 10));
      if (countMatches.length > 0) {
        const maxCount = Math.max(...countMatches);
        if (maxCount > 0) return { pages: maxCount };
      }
      const pageTypes = text.match(/\/Type\s*\/Page[^s]/g);
      if (pageTypes !== null && pageTypes.length > 0) return { pages: pageTypes.length };
      return undefined;
    } finally {
      await fh.close();
    }
  }, opts.timeoutMs);
}

// ── 音频时长探测 ─────────────────────────────────────────────────────────────
const BITRATES: Record<string, number[]> = {
  '1:1': [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448, 0],
  '1:2': [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 0],
  '1:3': [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0],
  '2:1': [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256, 0],
  '2:2': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0],
  '2:3': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0],
  '2.5:1': [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256, 0],
  '2.5:2': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0],
  '2.5:3': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0],
};

function mp3BitrateKbps(header: Buffer): number | undefined {
  if (header.length < 4 || header[0] !== 0xff || (header[1]! & 0xe0) !== 0xe0) return undefined;
  const versionBits = (header[1]! >> 3) & 0x03; // 0=2.5, 1=reserved, 2=MPEG2, 3=MPEG1
  const layer = (header[1]! >> 1) & 0x03; // 0=reserved, 1=LayerIII, 2=LayerII, 3=LayerI
  if (versionBits === 1 || layer === 0) return undefined;
  const versionKey = versionBits === 3 ? '1' : versionBits === 2 ? '2' : '2.5';
  const layerKey = layer === 3 ? '1' : layer === 2 ? '2' : '3';
  const idx = header[2]! >> 4;
  const table = BITRATES[`${versionKey}:${layerKey}`];
  if (table === undefined) return undefined;
  const kbps = table[idx];
  return kbps === undefined || kbps === 0 ? undefined : kbps;
}

/** 向后扫描找 MPEG 帧同步（0xFF Ex/Fx），返回帧头偏移；找不到 → -1。 */
async function scanForFrameSync(fh: FileHandle, size: number, scanLimitBytes: number): Promise<number> {
  const scanLen = Math.min(size, scanLimitBytes);
  const buf = Buffer.alloc(scanLen);
  await readFull(fh, buf, 0);
  for (let i = 0; i + 1 < scanLen; i += 1) {
    if (buf[i] === 0xff && (buf[i + 1]! & 0xe0) === 0xe0) {
      // 用 bitrate 表校验该偏移是合法帧头（非随机 0xFF）
      if (mp3BitrateKbps(buf.subarray(i, i + 4)) !== undefined) return i;
    }
  }
  return -1;
}

export async function probeAudioDuration(
  filePath: string,
  mimeType: string,
  opts: ProbeOptions,
): Promise<{ durationSeconds: number } | undefined> {
  switch (mimeType) {
    case 'audio/wav':
      return withTimeout(() => probeWavDuration(filePath), opts.timeoutMs);
    case 'audio/mpeg':
      return withTimeout(() => probeMp3Duration(filePath, opts), opts.timeoutMs);
    case 'audio/mp4':
      return withTimeout(() => probeMp4Duration(filePath), opts.timeoutMs);
    case 'audio/ogg':
      return withTimeout(() => probeOggDuration(filePath, opts), opts.timeoutMs);
    default:
      return undefined;
  }
}

async function probeWavDuration(filePath: string): Promise<{ durationSeconds: number } | undefined> {
  const fh = await open(filePath, 'r');
  try {
    const size = (await fh.stat()).size;
    if (size < 12) return undefined;
    const riff = Buffer.alloc(12);
    await readFull(fh, riff, 0);
    if (riff.toString('latin1', 0, 4) !== 'RIFF' || riff.toString('latin1', 8, 12) !== 'WAVE') {
      return undefined;
    }
    let byteRate = 0;
    let dataSize = 0;
    let offset = 12;
    const head = Buffer.alloc(8);
    while (offset + 8 <= size) {
      await readFull(fh, head, offset);
      const chunkType = head.toString('latin1', 0, 4);
      const chunkSize = head.readUInt32LE(4);
      if (chunkType === 'fmt ') {
        const fmtLen = Math.min(chunkSize, 24);
        const fmt = Buffer.alloc(fmtLen);
        await readFull(fh, fmt, offset + 8);
        byteRate = fmt.readUInt32LE(8);
      } else if (chunkType === 'data') {
        dataSize = chunkSize;
      }
      offset += 8 + chunkSize + (chunkSize % 2);
      if (chunkType === 'data') break;
    }
    if (byteRate <= 0 || dataSize <= 0) return undefined;
    return { durationSeconds: dataSize / byteRate };
  } finally {
    await fh.close();
  }
}

async function probeMp3Duration(
  filePath: string,
  opts: ProbeOptions,
): Promise<{ durationSeconds: number } | undefined> {
  const fh = await open(filePath, 'r');
  try {
    const size = (await fh.stat()).size;
    let audioOffset = 0;
    if (size >= 3) {
      const head = Buffer.alloc(3);
      await readFull(fh, head, 0);
      if (head.toString('latin1', 0, 3) === 'ID3') {
        // ID3v2 header(10) + syncsafe tag size
        const sz = Buffer.alloc(4);
        await readFull(fh, sz, 3);
        const tagSize =
          ((sz[0]! & 0x7f) << 21) | ((sz[1]! & 0x7f) << 14) | ((sz[2]! & 0x7f) << 7) | (sz[3]! & 0x7f);
        audioOffset = 10 + tagSize;
      } else if (head[0] === 0xff && (head[1]! & 0xe0) === 0xe0) {
        audioOffset = 0;
      } else {
        audioOffset = await scanForFrameSync(fh, size, opts.scanLimitBytes);
        if (audioOffset < 0) return undefined;
      }
    }
    if (audioOffset + 4 > size) return undefined;
    const frameHeader = Buffer.alloc(4);
    await readFull(fh, frameHeader, audioOffset);
    const kbps = mp3BitrateKbps(frameHeader);
    if (kbps === undefined) return undefined;
    const audioBytes = Math.max(0, size - audioOffset);
    return { durationSeconds: (audioBytes * 8) / (kbps * 1000) };
  } finally {
    await fh.close();
  }
}

async function probeMp4Duration(filePath: string): Promise<{ durationSeconds: number } | undefined> {
  const fh = await open(filePath, 'r');
  try {
    const size = (await fh.stat()).size;
    const boxHeader = Buffer.alloc(8);
    const walkBox = async (start: number, end: number): Promise<number | undefined> => {
      let offset = start;
      while (offset + 8 <= end) {
        await readFull(fh, boxHeader, offset);
        const boxSize = boxHeader.readUInt32BE(0);
        const boxType = boxHeader.toString('latin1', 4, 8);
        if (boxSize === 1) return undefined; // 64-bit size 罕见，跳过
        if (boxSize === 0) break;
        if (boxSize < 8) return undefined;
        const payloadStart = offset + 8;
        if (boxType === 'moov') {
          const dur = await walkBox(payloadStart, offset + boxSize);
          if (dur !== undefined) return dur;
        } else if (boxType === 'mvhd') {
          const version = Buffer.alloc(1);
          await readFull(fh, version, payloadStart);
          if (version[0] === 0) {
            const body = Buffer.alloc(16);
            await readFull(fh, body, payloadStart + 4);
            const timescale = body.readUInt32BE(8);
            const duration = body.readUInt32BE(12);
            if (timescale <= 0) return undefined;
            return duration / timescale;
          }
          if (version[0] === 1) {
            const body = Buffer.alloc(28);
            await readFull(fh, body, payloadStart + 4);
            const timescale = body.readUInt32BE(16);
            const duration = body.readBigUInt64BE(20);
            if (timescale <= 0) return undefined;
            return Number(duration) / timescale;
          }
        }
        offset += boxSize;
      }
      return undefined;
    };
    const seconds = await walkBox(0, size);
    return seconds === undefined ? undefined : { durationSeconds: seconds };
  } finally {
    await fh.close();
  }
}

async function probeOggDuration(
  filePath: string,
  opts: ProbeOptions,
): Promise<{ durationSeconds: number } | undefined> {
  const fh = await open(filePath, 'r');
  try {
    const size = (await fh.stat()).size;
    if (size < 32) return undefined;
    // 1. 首页识别 OpusHead / Vorbis id header（得到采样率 / pre-skip）
    const firstLen = Math.min(512, size);
    const first = Buffer.alloc(firstLen);
    await readFull(fh, first, 0);
    if (first.toString('latin1', 0, 4) !== 'OggS') return undefined;
    const segCount = first[26]!;
    const payloadStart = 27 + segCount;
    let sampleRate = 0;
    let preSkip = 0;
    let codec: 'opus' | 'vorbis' | undefined;
    if (first.toString('latin1', payloadStart, payloadStart + 8) === 'OpusHead') {
      codec = 'opus';
      preSkip = first.readUInt16LE(payloadStart + 10);
      sampleRate = 48000;
    } else {
      const vorbisIdx = first.indexOf(Buffer.from([0x01, 0x76, 0x6f, 0x72, 0x62, 0x69, 0x73]));
      if (vorbisIdx >= 0) {
        codec = 'vorbis';
        sampleRate = first.readUInt32LE(vorbisIdx + 12);
      }
    }
    if (codec === undefined || sampleRate <= 0) return undefined;
    // 2. 尾部扫描最后一个 Ogg 页的 granule position
    const tailLen = Math.min(size, opts.scanLimitBytes);
    const tailStart = size - tailLen;
    const tail = Buffer.alloc(tailLen);
    await readFull(fh, tail, tailStart);
    let granulePos: number | undefined;
    for (let i = 0; i + 14 <= tail.length; i += 1) {
      if (
        tail[i] === 0x4f &&
        tail[i + 1] === 0x67 &&
        tail[i + 2] === 0x67 &&
        tail[i + 3] === 0x53 &&
        tail[i + 4] === 0
      ) {
        granulePos = Number(tail.readBigUInt64LE(i + 6));
      }
    }
    if (granulePos === undefined) return undefined;
    if (codec === 'opus') {
      return { durationSeconds: Math.max(0, granulePos - preSkip) / sampleRate };
    }
    return { durationSeconds: granulePos / sampleRate };
  } finally {
    await fh.close();
  }
}
