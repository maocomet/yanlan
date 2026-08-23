import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, statSync } from 'node:fs';
import { readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { AppError } from '../errors/AppError.js';
import { ulid } from '../types/ulid.js';

/** 流式上传期间缓冲的魔数探测窗口（字节）；足够覆盖全部受支持类型的 magic bytes。 */
export const MIME_PROBE_HEADER_BYTES = 512;

export interface TempWriteStats {
  bytes: number;
  sha256: string;
  header: Buffer;
}

/**
 * AttachmentStorage：附件本地磁盘存储（v0.2 Gate 3）。
 * - 根目录来自持久化配置 `YANLAN_ATTACHMENT_DIR`（部署默认 /var/lib/yanlan/attachments；
 *   开发 ./data/attachments）；**禁止写入 release/current 或静态站点目录**。
 * - storage_key 服务端随机（`ulid + 8 字节 hex`），绝不使用 original_name 作磁盘路径；
 *   扩展名白名单推断镜像 `AvatarStorage.inferExtension`（仅展示/下载命名，不参与安全判定）。
 * - multipart 流式上传：先写同目录 `<key>.tmp` 临时文件（流式，**不得把整文件读入内存**），
 *   校验通过后原子 `rename` 为最终文件；请求取消 / 失败 → 清理临时文件。
 */
export class AttachmentStorage {
  constructor(private readonly rootDir: string) {
    mkdirSync(this.rootDir, { recursive: true });
  }

  /** 防路径穿越：storageKey 由服务端生成（非用户输入），仍拒绝 `..` 越界（镜像 avatar）。 */
  resolvePath(storageKey: string): string {
    const base = path.resolve(this.rootDir);
    const resolved = path.resolve(base, storageKey);
    if (resolved !== base && !resolved.startsWith(base + path.sep)) {
      throw new Error(`非法 storage_key: ${storageKey}`);
    }
    return resolved;
  }

  /** 临时文件路径（同目录，保证 rename 在同一文件系统内原子）。 */
  tempPathFor(storageKey: string): string {
    return this.resolvePath(`${storageKey}.tmp`);
  }

  /**
   * 生成服务端随机 storage_key（`ulid-<16hex>`；绝不含用户输入）。可选扩展名白名单推断
   * （仅用于下载命名；存储 key 是否带扩展名不影响任何安全判定）。
   */
  static generateStorageKey(mimeType?: string, ext?: string): string {
    const suffix = ext === undefined ? '' : `${ext === '' ? '' : `.${ext}`}`;
    return `${ulid()}-${randomBytes(8).toString('hex')}${suffix}`;
  }

  /**
   * 流式写入同目录临时文件：统计字节数（超 maxBytes 立即 413）、计算 sha256、
   * 缓冲前 MIME_PROBE_HEADER_BYTES 字节供魔数探测。请求取消/失败 → 清理临时文件并抛错。
   */
  async writeTempFromStream(
    storageKey: string,
    stream: Readable,
    maxBytes: number,
  ): Promise<TempWriteStats> {
    const tmpPath = this.tempPathFor(storageKey);
    const hash = createHash('sha256');
    let bytes = 0;
    const headerChunks: Buffer[] = [];
    let headerBytes = 0;

    const statTransform = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          cb(
            new AppError('payload_too_large', {
              message: `附件超过单文件大小上限（${maxBytes} bytes）`,
            }),
          );
          return;
        }
        hash.update(chunk);
        if (headerBytes < MIME_PROBE_HEADER_BYTES) {
          const need = MIME_PROBE_HEADER_BYTES - headerBytes;
          headerChunks.push(chunk.subarray(0, need));
          headerBytes += Math.min(chunk.length, need);
        }
        cb(null, chunk);
      },
    });
    const fileWs = createWriteStream(tmpPath, { flags: 'wx' });
    try {
      await pipeline(stream, statTransform, fileWs);
    } catch (err) {
      statTransform.destroy();
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw err;
    }
    return { bytes, sha256: hash.digest('hex'), header: Buffer.concat(headerChunks) };
  }

  /** 校验通过后原子 rename：临时文件 → 最终文件。 */
  async commitTemp(storageKey: string): Promise<void> {
    await rename(this.tempPathFor(storageKey), this.resolvePath(storageKey));
  }

  /** 清理临时文件（失败/取消/超限路径 best-effort）。 */
  async removeTemp(storageKey: string): Promise<void> {
    await rm(this.tempPathFor(storageKey), { force: true });
  }

  /** 删除最终文件（best-effort，幂等）。 */
  async deleteFile(storageKey: string): Promise<void> {
    await rm(this.resolvePath(storageKey), { force: true });
  }

  exists(storageKey: string): boolean {
    return existsSync(this.resolvePath(storageKey));
  }

  /** 文件大小（Gate 3b Range / Content-Length 用）；文件缺失 → undefined。 */
  stat(storageKey: string): { size: number } | undefined {
    try {
      const st = statSync(this.resolvePath(storageKey));
      return { size: st.size };
    } catch {
      return undefined;
    }
  }

  /** content 端点流式返回；`range` 提供时仅输出 `[start, end]` 字节（Gate 3b Range 206）。 */
  createReadStream(storageKey: string, range?: { start: number; end: number }): Readable {
    if (range !== undefined) {
      return createReadStream(this.resolvePath(storageKey), { start: range.start, end: range.end });
    }
    return createReadStream(this.resolvePath(storageKey));
  }

  /**
   * 读取整文件字节（Gate 4b 出站 wire 编码用：image/file/audio → base64 data URL）。
   * 文件缺失 → undefined（调用方映射 `attachment_integrity_error`）。仅服务器内存瞬态，
   * **不落库 / 日志 / SSE**（§5.3 base64 边界）。
   */
  async readBytes(storageKey: string): Promise<Buffer | undefined> {
    try {
      return await readFile(this.resolvePath(storageKey));
    } catch {
      return undefined;
    }
  }
}
