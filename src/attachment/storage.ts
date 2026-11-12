import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync } from 'node:fs';
import { open, readFile, rename, rm } from 'node:fs/promises';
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
  private readonly stagingDir: string;

  constructor(private readonly rootDir: string) {
    mkdirSync(this.rootDir, { recursive: true });
    this.stagingDir = path.join(path.resolve(this.rootDir), '.staging');
    mkdirSync(this.stagingDir, { recursive: true });
    const st = lstatSync(this.stagingDir);
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('附件 staging 根目录必须是普通目录');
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
    return this.resolveStagingPath(`${storageKey}.upload`);
  }

  deleteTempPathFor(storageKey: string): string {
    return this.resolveStagingPath(`${storageKey}.delete`);
  }

  private resolveStagingPath(name: string): string {
    const base = path.resolve(this.stagingDir);
    const resolved = path.resolve(base, name);
    if (resolved === base || !resolved.startsWith(base + path.sep)) throw new Error('非法 staging 路径');
    return resolved;
  }

  private assertRegularFile(filePath: string): void {
    const st = lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink()) throw new Error('附件暂存对象不是普通文件');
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
    privateFile = false,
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
              userMessage: `文件超过单文件上限 ${(maxBytes / 1024 / 1024).toFixed(1)} MiB，请缩小文件后上传`,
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
    // Artifact outputs are private from the first byte, including during an interrupted write.
    const fileWs = createWriteStream(tmpPath, { flags: 'wx', ...(privateFile ? { mode: 0o600 } : {}) });
    try {
      await pipeline(stream, statTransform, fileWs);
    } catch (err) {
      statTransform.destroy();
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw err;
    }
    this.assertRegularFile(tmpPath);
    return { bytes, sha256: hash.digest('hex'), header: Buffer.concat(headerChunks) };
  }

  /** 校验通过后原子 rename：临时文件 → 最终文件。 */
  async commitTemp(storageKey: string): Promise<void> {
    const temp = this.tempPathFor(storageKey);
    this.assertRegularFile(temp);
    const final = this.resolvePath(storageKey);
    if (existsSync(final)) throw new Error('附件正式路径已存在');
    await rename(temp, final);
  }

  /** 清理临时文件（失败/取消/超限路径 best-effort）。 */
  async removeTemp(storageKey: string): Promise<void> {
    await rm(this.tempPathFor(storageKey), { force: true });
  }

  /** 删除最终文件（best-effort，幂等）。 */
  async deleteFile(storageKey: string): Promise<void> {
    const final = this.resolvePath(storageKey);
    if (existsSync(final)) this.assertRegularFile(final);
    await rm(final, { force: true });
  }

  /** 删除补偿：正式文件先移入受限 staging，再删除；各步均可幂等重试。 */
  async quarantineForDelete(storageKey: string): Promise<void> {
    const final = this.resolvePath(storageKey);
    const staged = this.deleteTempPathFor(storageKey);
    if (!existsSync(final)) return;
    const st = lstatSync(final);
    if (!st.isFile() || st.isSymbolicLink()) throw new Error('附件正式对象不是普通文件');
    if (existsSync(staged)) throw new Error('附件删除暂存路径已存在');
    await rename(final, staged);
  }

  async finalizeDelete(storageKey: string): Promise<void> {
    const staged = this.deleteTempPathFor(storageKey);
    if (existsSync(staged)) this.assertRegularFile(staged);
    await rm(staged, { force: true });
  }

  /** DB 完成事务失败时把隔离文件原子恢复到正式路径。 */
  async restoreQuarantinedDelete(storageKey: string): Promise<void> {
    const staged = this.deleteTempPathFor(storageKey);
    if (!existsSync(staged)) return;
    this.assertRegularFile(staged);
    const final = this.resolvePath(storageKey);
    if (existsSync(final)) throw new Error('附件恢复目标已存在');
    await rename(staged, final);
  }

  hasUploadTemp(storageKey: string): boolean {
    const p = this.tempPathFor(storageKey);
    if (!existsSync(p)) return false;
    this.assertRegularFile(p);
    return true;
  }

  hasFinal(storageKey: string): boolean {
    const p = this.resolvePath(storageKey);
    if (!existsSync(p)) return false;
    const st = lstatSync(p);
    return st.isFile() && !st.isSymbolicLink();
  }

  async hashFinal(storageKey: string): Promise<{ bytes: number; sha256: string }> {
    const final = this.resolvePath(storageKey);
    const st = lstatSync(final);
    if (!st.isFile() || st.isSymbolicLink()) throw new Error('附件正式对象不是普通文件');
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of createReadStream(final)) {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += data.length;
      hash.update(data);
    }
    return { bytes, sha256: hash.digest('hex') };
  }

  async adoptUploadTemp(sourceStorageKey: string, targetStorageKey: string): Promise<void> {
    const source = this.tempPathFor(sourceStorageKey);
    const target = this.tempPathFor(targetStorageKey);
    this.assertRegularFile(source);
    if (existsSync(target)) {
      this.assertRegularFile(target);
      await rm(source, { force: true });
      return;
    }
    await rename(source, target);
  }

  /** 只枚举本组件后缀；未知文件永不删除。 */
  listManagedStaging(): string[] {
    return readdirSync(this.stagingDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.isSymbolicLink() && /\.(upload|delete)$/.test(entry.name))
      .map((entry) => entry.name)
      .sort();
  }

  /** 只清理无 DB 记录、符合服务端 key 格式且超过 TTL 的 upload 临时文件。 */
  async cleanupExpiredUploadTemps(knownStorageKeys: Set<string>, olderThan: Date): Promise<number> {
    let removed = 0;
    for (const name of this.listManagedStaging()) {
      const match = /^([0-9A-HJKMNP-TV-Z]{26}-[0-9a-f]{16})\.upload$/.exec(name);
      if (match === null || knownStorageKeys.has(match[1]!)) continue;
      const filePath = this.resolveStagingPath(name);
      const st = lstatSync(filePath);
      if (!st.isFile() || st.isSymbolicLink() || st.mtime >= olderThan) continue;
      await rm(filePath, { force: true });
      removed += 1;
    }
    return removed;
  }

  exists(storageKey: string): boolean {
    return this.hasFinal(storageKey);
  }

  /** 文件大小（Gate 3b Range / Content-Length 用）；文件缺失 → undefined。 */
  stat(storageKey: string): { size: number } | undefined {
    try {
      const filePath = this.resolvePath(storageKey);
      const st = lstatSync(filePath);
      if (!st.isFile() || st.isSymbolicLink()) return undefined;
      return { size: st.size };
    } catch {
      return undefined;
    }
  }

  /** content 端点流式返回；`range` 提供时仅输出 `[start, end]` 字节（Gate 3b Range 206）。 */
  createReadStream(storageKey: string, range?: { start: number; end: number }): Readable {
    const filePath = this.resolvePath(storageKey);
    this.assertRegularFile(filePath);
    if (range !== undefined) {
      return createReadStream(filePath, { start: range.start, end: range.end });
    }
    return createReadStream(filePath);
  }

  /**
   * 读取整文件字节（Gate 4b 出站 wire 编码用：image/file/audio → base64 data URL）。
   * 文件缺失 → undefined（调用方映射 `attachment_integrity_error`）。仅服务器内存瞬态，
   * **不落库 / 日志 / SSE**（§5.3 base64 边界）。
   */
  /** Bounded UTF-8 page from an immutable, hash-verified file; never persist decoded buffers. */
  async readUtf8Page(storageKey:string,offset:number,limit:number,signal?:AbortSignal):Promise<{text:string;next_offset:number|null;validated_through:number}> {
    if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>1600)throw Error('Invalid text page');
    const filePath=this.resolvePath(storageKey);this.assertRegularFile(filePath);
    const decoder=new TextDecoder('utf-8',{fatal:true});let seen=0,text='',count=0;
    for await(const chunk of createReadStream(filePath)){
      if(signal?.aborted)throw Error('Text page cancelled');
      for(const char of decoder.decode(chunk as Buffer,{stream:true})){
        if(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(char))throw Error('File is not plain UTF-8 text');
        if(seen++>=offset){text+=char;count++;if(count===limit)return{text,next_offset:offset+count,validated_through:seen};}
      }
    }
    for(const char of decoder.decode()){if(seen++>=offset)text+=char;}
    return{text,next_offset:null,validated_through:seen};
  }

  async readBytes(storageKey: string, maxBytes?: number): Promise<Buffer | undefined> {
    try {
      const filePath = this.resolvePath(storageKey);
      this.assertRegularFile(filePath);
      if(maxBytes!==undefined){
        if(!Number.isSafeInteger(maxBytes)||maxBytes<0)return undefined;
        const handle=await open(filePath,'r');
        try {
          if((await handle.stat()).size>maxBytes)return undefined;
          const buffer=Buffer.alloc(maxBytes+1);
          let offset=0;
          while(offset<buffer.length){
            const {bytesRead}=await handle.read(buffer,offset,buffer.length-offset,offset);
            if(!bytesRead)break;
            offset+=bytesRead;
          }
          return offset<=maxBytes ? buffer.subarray(0,offset) : undefined;
        }finally{await handle.close();}
      }
      return await readFile(filePath);
    } catch {
      return undefined;
    }
  }
}
