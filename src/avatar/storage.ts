import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';

/** 扩展名白名单（7-6：仅用于推断存储 key 扩展名；正式 MIME 校验 → 第八关）。 */
const EXT_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};
const VALID_EXTS = new Set(['png', 'jpg', 'gif', 'webp']);

/**
 * AvatarStorage：本地磁盘存储（7-6 最小方案；AVATAR_DATA_DIR，缺省 `./data/avatars`）。
 * - 存储 key = `ulid` + 扩展名（从 original_name 或 mime 推断，白名单）；
 * - 写文件 + 计算 `checksum_sha256`；DB 只存元数据不存字节；
 * - 写盘事务配合 service（先写盘 → 插行 → 失败删文件，§16 §13 ③）。
 */
export class AvatarStorage {
  constructor(private readonly dataDir: string) {
    // 目录初始化（组合根构造即建；mkdirSync recursive 幂等，单用户自用 0600 目录由部署保证）。
    mkdirSync(this.dataDir, { recursive: true });
  }

  /** 防路径穿越：storageKey 由 ulid+扩展名生成（非用户输入），仍拒绝 `..` 越界。 */
  resolvePath(storageKey: string): string {
    const base = path.resolve(this.dataDir);
    const resolved = path.resolve(base, storageKey);
    if (resolved !== base && !resolved.startsWith(base + path.sep)) {
      throw new Error(`非法 storage_key: ${storageKey}`);
    }
    return resolved;
  }

  async write(buffer: Buffer, storageKey: string): Promise<void> {
    await writeFile(this.resolvePath(storageKey), buffer);
  }

  async read(storageKey: string): Promise<Buffer> {
    return readFile(this.resolvePath(storageKey));
  }

  /** 写盘事务回滚 / 失败清理（best-effort）。 */
  async deleteFile(storageKey: string): Promise<void> {
    await rm(this.resolvePath(storageKey), { force: true });
  }

  exists(storageKey: string): boolean {
    return existsSync(this.resolvePath(storageKey));
  }

  /** content 端点流式返回。 */
  createReadStream(storageKey: string): Readable {
    return createReadStream(this.resolvePath(storageKey));
  }

  static sha256(buffer: Buffer): string {
    return createHash('sha256').update(buffer).digest('hex');
  }

  /**
   * 扩展名推断：从 original_name 或 mime 推断（白名单 image/png|jpeg|gif|webp）。
   * 两者均无法推断 → ''（存储 key 无扩展名）。jpeg 归一为 jpg。
   */
  static inferExtension(originalName: string | undefined, mimeType: string): string {
    if (originalName !== undefined && originalName !== '') {
      const m = /\.([a-zA-Z0-9]+)$/.exec(originalName);
      if (m !== null) {
        const ext = m[1]!.toLowerCase();
        if (ext === 'jpeg') return 'jpg';
        if (VALID_EXTS.has(ext)) return ext;
      }
    }
    const ext = EXT_BY_MIME[mimeType.toLowerCase()];
    return ext ?? '';
  }
}
