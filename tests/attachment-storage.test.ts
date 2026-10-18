/**
 * v0.2 Gate 3 · AttachmentStorage 单元测试（不依赖 DB）：
 * - 路径穿越（`..` 越界 / 绝对路径逃逸）拒绝；
 * - 双扩展名 / 伪造扩展名不影响存储 key 与魔数捕获（内容不被扩展名误导）；
 * - 0 字节流 → bytes=0 / 空 header；removeTemp 清理；
 * - 超过 maxBytes → AppError payload_too_large + 临时文件清理；
 * - 截断上传（流中途报错）→ 错误传播 + 临时文件清理；
 * - 原子 rename：commitTemp 后最终文件存在、内容一致、无 .tmp；
 * - deleteFile / exists 幂等。
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { AppError } from '../src/errors/AppError.js';
import { MIME_PROBE_HEADER_BYTES, AttachmentStorage } from '../src/attachment/storage.js';
import { MIN_PNG } from './helpers/image-fixtures.js';
import { MIN_PDF } from './helpers/attachment-fixtures.js';

const tempDirs: string[] = [];

function makeStorage(): { dir: string; storage: AttachmentStorage } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yanlan-att-storage-'));
  tempDirs.push(dir);
  return { dir, storage: new AttachmentStorage(dir) };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function fileList(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name);
}

describe('v0.2 Gate 3 · AttachmentStorage 路径安全', () => {
  it('resolvePath / tempPathFor 拒绝路径穿越（.. 越界、绝对路径逃逸、子目录回退）', async () => {
    const { storage } = makeStorage();
    const base = path.resolve(storage.resolvePath(''));
    for (const bad of ['../evil', '../../etc/passwd', 'sub/../../x', 'a/../../../b', '..', '/etc/passwd']) {
      expect(() => storage.resolvePath(bad), `resolvePath 应拒绝 ${bad}`).toThrow(/非法 storage_key/);
      // tempPathFor 追加 `.tmp` 后缀可能把单独 `..` 归一为根内文件名（如 `...tmp`）；核心不变式是
      // 结果要么抛错、要么仍落在根目录内——绝不逃逸到父目录。
      let safe = true;
      try {
        const p = storage.tempPathFor(bad);
        safe = p === base || p.startsWith(base + path.sep);
      } catch {
        safe = true; // 抛错 = 穿越被拦截，同样安全
      }
      expect(safe, `tempPathFor ${bad} 应在根内或抛错`).toBe(true);
    }
    // 合法 key 正常解析（在根目录内）
    expect(() => storage.resolvePath('ok-key')).not.toThrow();
    expect(storage.resolvePath('ok-key')).toBe(path.join(path.resolve(storage.resolvePath('')), 'ok-key'));
    // 以 storage_key 带 .. 调用写入同样被拒绝（同步抛错 → async 转 rejection）
    const { storage: s2 } = makeStorage();
    await expect(s2.writeTempFromStream('../evil', Readable.from([MIN_PNG]), 1024)).rejects.toThrow(/非法 (?:storage_key|staging 路径)/);
  });
});

describe('v0.2 Gate 3 · AttachmentStorage 存储 key 与内容安全', () => {
  it('generateStorageKey 服务端随机（ULID-16hex + 可选扩展名）；两次不同', () => {
    const key1 = AttachmentStorage.generateStorageKey();
    expect(key1).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}-[0-9a-f]{16}$/);
    const key2 = AttachmentStorage.generateStorageKey('image/png', 'png');
    expect(key2).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}-[0-9a-f]{16}\.png$/);
    expect(key2).not.toBe(key1);
    // 无扩展名（通用下载文件）
    expect(AttachmentStorage.generateStorageKey(undefined, undefined)).not.toContain('.');
  });

  it('双扩展名 / 伪造扩展名不影响魔数捕获：`.exe` key 存 PNG 内容 → header 仍是 PNG 魔数', async () => {
    const { storage } = makeStorage();
    const key = AttachmentStorage.generateStorageKey('image/png', 'exe'); // 调用方传了错误扩展名
    const stats = await storage.writeTempFromStream(key, Readable.from([MIN_PNG]), 1024);
    expect(stats.bytes).toBe(MIN_PNG.length);
    // header 捕获的就是文件真实魔数（PNG），与扩展名无关
    expect(stats.header.subarray(0, 8).toString('hex')).toBe(MIN_PNG.subarray(0, 8).toString('hex'));
    expect(stats.header.length).toBe(Math.min(MIN_PNG.length, MIME_PROBE_HEADER_BYTES));
    await storage.commitTemp(key);
    expect(fs.existsSync(storage.resolvePath(key))).toBe(true);
    expect(fs.readFileSync(storage.resolvePath(key))).toEqual(MIN_PNG);
  });

  it('正式读取/删除拒绝目录等非普通文件，不把特殊节点当附件', async () => {
    const { storage } = makeStorage();
    const key = AttachmentStorage.generateStorageKey();
    fs.mkdirSync(storage.resolvePath(key));
    expect(storage.exists(key)).toBe(false);
    expect(storage.stat(key)).toBeUndefined();
    expect(() => storage.createReadStream(key)).toThrow('不是普通文件');
    await expect(storage.readBytes(key)).resolves.toBeUndefined();
    await expect(storage.deleteFile(key)).rejects.toThrow('不是普通文件');
  });

  it('正式读取/删除拒绝符号链接（Windows 无创建权限时只验证平台能力边界）', async () => {
    const { dir, storage } = makeStorage();
    const key = AttachmentStorage.generateStorageKey();
    const target = path.join(dir, 'outside-target');
    fs.writeFileSync(target, MIN_PNG);
    try {
      fs.symlinkSync(target, storage.resolvePath(key), 'file');
    } catch (error) {
      if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') return;
      throw error;
    }
    expect(storage.exists(key)).toBe(false);
    expect(storage.stat(key)).toBeUndefined();
    expect(() => storage.createReadStream(key)).toThrow('不是普通文件');
    await expect(storage.readBytes(key)).resolves.toBeUndefined();
    await expect(storage.deleteFile(key)).rejects.toThrow('不是普通文件');
    expect(fs.readFileSync(target)).toEqual(MIN_PNG);
  });
});

describe('v0.2 Gate 3 · AttachmentStorage 流式写入与原子 rename', () => {
  it('0 字节流 → bytes=0 / header 空 / sha256 为空缓冲哈希；removeTemp 清理临时文件', async () => {
    const { storage } = makeStorage();
    const key = AttachmentStorage.generateStorageKey();
    const stats = await storage.writeTempFromStream(key, Readable.from([]), 1024);
    expect(stats.bytes).toBe(0);
    expect(stats.header.length).toBe(0);
    expect(stats.sha256).toBe(createHash('sha256').update(Buffer.alloc(0)).digest('hex'));
    await storage.removeTemp(key);
    expect(fs.existsSync(storage.tempPathFor(key))).toBe(false);
    expect(fileList(storage.resolvePath(''))).toHaveLength(0);
  });

  it('超过 maxFileBytes → AppError payload_too_large；临时文件被清理', async () => {
    const { storage } = makeStorage();
    const key = AttachmentStorage.generateStorageKey();
    // MIN_PDF 明显 > 100 字节：首 chunk 即超限
    const err = await storage.writeTempFromStream(key, Readable.from([MIN_PDF]), 100).catch((e) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe('payload_too_large');
    expect(fs.existsSync(storage.tempPathFor(key))).toBe(false);
    expect(fileList(storage.resolvePath(''))).toHaveLength(0);
  });

  it('截断上传（流中途报错）→ 错误传播 + 临时文件清理', async () => {
    const { storage } = makeStorage();
    const key = AttachmentStorage.generateStorageKey();
    const stream = new Readable({
      read() {
        this.push(MIN_PNG);
        this.push(MIN_PNG);
        this.destroy(new Error('client disconnected'));
      },
    });
    await expect(storage.writeTempFromStream(key, stream, 1024 * 1024)).rejects.toThrow('client disconnected');
    expect(fs.existsSync(storage.tempPathFor(key))).toBe(false);
    expect(fileList(storage.resolvePath(''))).toHaveLength(0);
  });

  it('原子 rename：commitTemp 后最终文件存在、内容一致、无 .tmp', async () => {
    const { storage } = makeStorage();
    const key = AttachmentStorage.generateStorageKey();
    const stats = await storage.writeTempFromStream(key, Readable.from([MIN_PDF]), 1024 * 1024);
    expect(fs.existsSync(storage.tempPathFor(key))).toBe(true);
    await storage.commitTemp(key);
    expect(storage.exists(key)).toBe(true);
    expect(fs.existsSync(storage.tempPathFor(key))).toBe(false);
    expect(fs.readFileSync(storage.resolvePath(key))).toEqual(MIN_PDF);
    expect(stats.bytes).toBe(MIN_PDF.length);
  });

  it('deleteFile / exists 幂等', async () => {
    const { storage } = makeStorage();
    const key = AttachmentStorage.generateStorageKey();
    await storage.writeTempFromStream(key, Readable.from([MIN_PNG]), 1024);
    await storage.commitTemp(key);
    expect(storage.exists(key)).toBe(true);
    await storage.deleteFile(key);
    expect(storage.exists(key)).toBe(false);
    await storage.deleteFile(key); // 幂等不抛
    expect(fileList(storage.resolvePath(''))).toHaveLength(0);
  });
});

it('bounded reads preserve complete small files and reject oversized files before reading into memory',async()=>{
 const {storage}=makeStorage();const key=AttachmentStorage.generateStorageKey();
 const bytes=Buffer.from('fictional UTF8 文件');
 fs.writeFileSync(storage.resolvePath(key),bytes);
 expect(await storage.readBytes(key,bytes.length)).toEqual(bytes);
 expect(await storage.readBytes(key,bytes.length-1)).toBeUndefined();
});
