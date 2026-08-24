/**
 * v0.2 Gate 3 · AttachmentService 数据面集成测试（chat_backend_test）：
 * - 上传 → 落行 + 派生（图片 image_meta / PDF pdf_text / 音频 audio_meta+audio_transcript）；
 * - 魔数 MIME 为准（伪造声明 / 双扩展名 / 路径穿越文件名不影响存储 key 与 kind）；
 * - 0 字节拒绝；图片像素 / PDF 页数 / 音频时长 / 总存储量超限 → 413 payload_too_large，临时文件与行不残留；
 * - 删除：未引用物理删（行 + 文件）、被 message / generation 引用软删（历史保留）、FK 竞态兜底转软删；
 * - 资源访问语义（服务层无用户概念，鉴权在 Gate 3b 路由层）：readContent 对不存在 / 缺盘返回 not_found、
 *   软删历史仍可读；delete 幂等与 not_found。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AttachmentService, AttachmentStorage, sanitizeFilename } from '../src/attachment/index.js';
import type { AttachmentLimits } from '../src/attachment/types.js';
import { TransactionManager } from '../src/db/db.js';
import {
  ActorRepository,
  AttachmentAssetRepository,
  AttachmentDerivativeRepository,
  ConversationRepository,
  GenerationAttachmentLinkRepository,
  GenerationRepository,
  MessageAttachmentRepository,
  MessageRepository,
} from '../src/repository/index.js';
import { ulid } from '../src/types/ulid.js';
import { MIN_PNG } from './helpers/image-fixtures.js';
import { MIN_PDF, MIN_WAV } from './helpers/attachment-fixtures.js';
import { countRows, createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

const PNG_BYTES = MIN_PNG;

function makeLimits(overrides: Partial<AttachmentLimits> = {}): AttachmentLimits {
  return {
    maxFileBytes: 20 * 1024 * 1024,
    maxFilesPerRequest: 5,
    maxImagePixels: 40 * 1000 * 1000,
    maxPdfPages: 200,
    maxAudioSeconds: 600,
    totalStorageBytes: 2 * 1024 * 1024 * 1024,
    ...overrides,
  };
}

/** 伪造声明：PNG 字节但声明 audio/mpeg + .mp3 文件名（验证魔数优先于扩展名/声明）。 */
const PNG_AS_MP3 = { filename: 'evil.mp3', declaredMime: 'audio/mpeg' };

/** 长时长 WAV：只改 data chunk size（探测按 header 判定，无需真实填充字节）。 */
function longWav(seconds: number, byteRate = 16000): Buffer {
  const buf = Buffer.from(MIN_WAV);
  buf.writeUInt32LE(byteRate * seconds, 40); // dataSize
  return buf;
}

async function collect(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

runIfDb('v0.2 Gate 3 · AttachmentService 数据面（chat_backend_test）', () => {
  let t: TestDb;
  let dir: string;
  let storage: AttachmentStorage;
  let assetRepo: AttachmentAssetRepository;
  let derivativeRepo: AttachmentDerivativeRepository;
  let messageAttachmentRepo: MessageAttachmentRepository;
  let generationLinkRepo: GenerationAttachmentLinkRepository;

  beforeAll(async () => {
    t = await createTestDb(url!);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yanlan-att-svc-'));
    storage = new AttachmentStorage(dir);
    assetRepo = new AttachmentAssetRepository(t.db);
    derivativeRepo = new AttachmentDerivativeRepository(t.db);
    messageAttachmentRepo = new MessageAttachmentRepository(t.db);
    generationLinkRepo = new GenerationAttachmentLinkRepository(t.db);
  });
  beforeEach(async () => {
    await t.truncateAll();
    for (const f of fs.readdirSync(dir)) {
      fs.rmSync(path.join(dir, f), { force: true });
    }
  });
  afterEach(() => {
    if (dir === undefined) return;
    for (const f of fs.readdirSync(dir)) {
      fs.rmSync(path.join(dir, f), { force: true });
    }
  });
  afterAll(async () => {
    if (dir !== undefined) fs.rmSync(dir, { recursive: true, force: true });
    await t?.pool.end();
  });

  function makeService(limits: AttachmentLimits = makeLimits()) {
    return new AttachmentService({
      tx: new TransactionManager(t.db),
      assetRepo,
      derivativeRepo,
      messageAttachmentRepo,
      generationAttachmentLinkRepo: generationLinkRepo,
      storage,
      limits,
    });
  }

  async function makeConversationAndMessage() {
    const actor = await new ActorRepository(t.db).create({ slug: `ag-${ulid().slice(0, 8)}`, name: 'T' });
    const conv = await new ConversationRepository(t.db).create({
      agentId: actor.id,
      title: 't',
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const msg = await new MessageRepository(t.db).create({
      conversationId: conv.id,
      conversationSeq: 1,
      authorKind: 'user',
      role: 'user',
      content: 'hello',
    });
    return { actor, conv, msg };
  }

  describe('上传：落行 + 派生 + 磁盘文件', () => {
    it('图片 PNG → attachment_asset 行 + image_meta 派生 + 文件字节一致', async () => {
      const svc = makeService();
      const { created, asset } = await svc.uploadStream({ filename: 'a.png', stream: Readable.from([PNG_BYTES]) });
      expect(created).toBe(true);
      expect(asset.mimeType).toBe('image/png');
      expect(asset.kind).toBe('image');
      expect(asset.sizeBytes).toBe(PNG_BYTES.length);
      expect(asset.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(asset.status).toBe('ready');
      expect(asset.originalName).toBe('a.png');
      expect(asset.metadata).toMatchObject({ width: 1, height: 1, pixels: 1 });
      expect(asset.storageKey).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}-[0-9a-f]{16}$/);
      // 磁盘文件存在且字节一致
      expect(fs.existsSync(storage.resolvePath(asset.storageKey))).toBe(true);
      expect(fs.readFileSync(storage.resolvePath(asset.storageKey))).toEqual(PNG_BYTES);
      // 派生行
      const derivatives = await svc.listDerivatives(asset.id);
      expect(derivatives.map((d) => d.kind)).toEqual(['image_meta']);
      expect(derivatives[0]).toMatchObject({ status: 'ready', metadata: { width: 1, height: 1, pixels: 1 } });
      expect(await countRows(t.pool, 'attachment_asset')).toBe(1);
    });

    it('PDF → pdf_text 派生（pending + pages 元数据）', async () => {
      const svc = makeService();
      const { asset } = await svc.uploadStream({ filename: 'doc.pdf', stream: Readable.from([MIN_PDF]) });
      expect(asset.mimeType).toBe('application/pdf');
      expect(asset.kind).toBe('pdf');
      expect(asset.metadata).toMatchObject({ pages: 2 });
      const derivatives = await svc.listDerivatives(asset.id);
      expect(derivatives.map((d) => d.kind)).toEqual(['pdf_text']);
      expect(derivatives[0]).toMatchObject({ status: 'pending', metadata: { pages: 2 } });
    });

    it('WAV → audio_meta(ready) + audio_transcript(pending)', async () => {
      const svc = makeService();
      const { asset } = await svc.uploadStream({ filename: 'a.wav', stream: Readable.from([MIN_WAV]) });
      expect(asset.mimeType).toBe('audio/wav');
      expect(asset.kind).toBe('audio');
      expect(asset.metadata).toMatchObject({ duration_seconds: 1 });
      const derivatives = await svc.listDerivatives(asset.id);
      expect(derivatives.map((d) => d.kind).sort()).toEqual(['audio_meta', 'audio_transcript']);
      expect(derivatives.find((d) => d.kind === 'audio_meta')).toMatchObject({
        status: 'ready',
        metadata: { duration_seconds: 1 },
      });
      expect(derivatives.find((d) => d.kind === 'audio_transcript')).toMatchObject({ status: 'pending' });
    });

    it('伪造声明 + 双扩展名：PNG 字节声明 audio/mpeg + .mp3 → 按魔数存 image/png', async () => {
      const svc = makeService();
      const { asset } = await svc.uploadStream({ ...PNG_AS_MP3, stream: Readable.from([PNG_BYTES]) });
      expect(asset.mimeType).toBe('image/png');
      expect(asset.kind).toBe('image');
      expect(asset.originalName).toBe('evil.mp3');
      // 存储 key 服务端随机，不含用户文件名
      expect(asset.storageKey).not.toContain('evil');
    });

    it('路径穿越文件名不产生逃逸文件：storage_key 服务端随机，文件落在根目录内', async () => {
      const svc = makeService();
      const { asset } = await svc.uploadStream({
        filename: '../../evil.png',
        stream: Readable.from([PNG_BYTES]),
      });
      // sanitizeFilename 仅清洗控制字符，`..`/`/` 保留（仅展示，绝不用于路径）
      expect(asset.originalName).toBe('../../evil.png');
      expect(asset.storageKey).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}-[0-9a-f]{16}$/);
      expect(asset.storageKey).not.toContain('evil');
      // 文件在根目录内；根目录外无逃逸文件
      expect(fs.existsSync(storage.resolvePath(asset.storageKey))).toBe(true);
      const parent = path.dirname(dir);
      const escaped = path.join(parent, 'evil.png');
      expect(fs.existsSync(escaped)).toBe(false);
    });
  });

  describe('上传拒绝：0 字节与各类超限（413）', () => {
    it('0 字节 → validation_error；临时文件清理、不插行', async () => {
      const svc = makeService();
      await expect(
        svc.uploadStream({ filename: 'empty.png', stream: Readable.from([]) }),
      ).rejects.toMatchObject({ code: 'validation_error' });
      expect(fs.readdirSync(dir)).toHaveLength(0);
      expect(await countRows(t.pool, 'attachment_asset')).toBe(0);
    });

    it('图片像素超限 → 413 payload_too_large；临时文件清理', async () => {
      const svc = makeService({ ...makeLimits(), maxImagePixels: 100 });
      const big = Buffer.from(PNG_BYTES);
      big.writeUInt32BE(20, 16); // width
      big.writeUInt32BE(20, 20); // height → 400 像素 > 100
      await expect(
        svc.uploadStream({ filename: 'big.png', stream: Readable.from([big]) }),
      ).rejects.toMatchObject({ code: 'payload_too_large' });
      expect(fs.readdirSync(dir)).toHaveLength(0);
      expect(await countRows(t.pool, 'attachment_asset')).toBe(0);
    });

    it('PDF 页数超限 → 413', async () => {
      const svc = makeService({ ...makeLimits(), maxPdfPages: 1 }); // MIN_PDF 2 页 > 1
      await expect(
        svc.uploadStream({ filename: 'many.pdf', stream: Readable.from([MIN_PDF]) }),
      ).rejects.toMatchObject({ code: 'payload_too_large' });
      expect(fs.readdirSync(dir)).toHaveLength(0);
      expect(await countRows(t.pool, 'attachment_asset')).toBe(0);
    });

    it('音频时长超限 → 413', async () => {
      const svc = makeService({ ...makeLimits(), maxAudioSeconds: 10 });
      await expect(
        svc.uploadStream({ filename: 'long.wav', stream: Readable.from([longWav(20)]) }),
      ).rejects.toMatchObject({ code: 'payload_too_large' });
      expect(fs.readdirSync(dir)).toHaveLength(0);
      expect(await countRows(t.pool, 'attachment_asset')).toBe(0);
    });

    it('总存储量超限 → 413（active 之和 + 新文件 > 上限）', async () => {
      const svc = makeService({ ...makeLimits(), totalStorageBytes: 50 }); // MIN_PNG=33 字节
      const first = await svc.uploadStream({ filename: 'a.png', stream: Readable.from([PNG_BYTES]) });
      expect(first.created).toBe(true);
      await expect(
        svc.uploadStream({ filename: 'b.png', stream: Readable.from([PNG_BYTES]) }),
      ).rejects.toMatchObject({ code: 'payload_too_large' });
      // 第一个文件仍在；第二个无残留
      expect(fs.readdirSync(dir)).toHaveLength(1);
      expect(await countRows(t.pool, 'attachment_asset')).toBe(1);
    });
  });

  describe('删除：未引用物理删 / 被引用软删 / FK 竞态兜底', () => {
    it('未引用 → 物理删（行删除 + 文件删除）', async () => {
      const svc = makeService();
      const { asset } = await svc.uploadStream({ filename: 'a.png', stream: Readable.from([PNG_BYTES]) });
      const result = await svc.delete(asset.id);
      expect(result.status).toBe('deleted');
      expect(await assetRepo.findById(asset.id)).toBeUndefined();
      expect(await countRows(t.pool, 'attachment_asset')).toBe(0);
      expect(fs.existsSync(storage.resolvePath(asset.storageKey))).toBe(false);
    });

    it('被 message 引用 → 软删（行保留 status=deleted、文件保留、引用保留）', async () => {
      const svc = makeService();
      const { asset } = await svc.uploadStream({ filename: 'a.png', stream: Readable.from([PNG_BYTES]) });
      const { msg } = await makeConversationAndMessage();
      await messageAttachmentRepo.create({ messageId: msg.id, attachmentId: asset.id, ordinal: 0 });

      const result = await svc.delete(asset.id);
      expect(result.status).toBe('soft_deleted');
      const row = await assetRepo.findById(asset.id);
      expect(row!.status).toBe('deleted');
      expect(fs.existsSync(storage.resolvePath(row!.storageKey))).toBe(true);
      expect(await countRows(t.pool, 'message_attachment')).toBe(1);
    });

    it('被 generation_attachment_link 引用 → 软删（历史快照保留）', async () => {
      const svc = makeService();
      const { asset } = await svc.uploadStream({ filename: 'a.png', stream: Readable.from([PNG_BYTES]) });
      const { conv } = await makeConversationAndMessage();
      const gen = await new GenerationRepository(t.db).create({
        conversationId: conv.id,
        runtimeSnapshot: {},
        systemPromptSnapshot: '',
        status: 'completed',
        createdAt: new Date(),
      });
      await generationLinkRepo.create({
        generationId: gen.id,
        attachmentId: asset.id,
        direction: 'input',
        snapshot: { attachment_id: asset.id, sha256: asset.sha256, mime_type: asset.mimeType, kind: asset.kind },
      });

      const result = await svc.delete(asset.id);
      expect(result.status).toBe('soft_deleted');
      const row = await assetRepo.findById(asset.id);
      expect(row!.status).toBe('deleted');
      expect(fs.existsSync(storage.resolvePath(row!.storageKey))).toBe(true);
      expect(await countRows(t.pool, 'generation_attachment_link')).toBe(1);
    });

    it('FK 竞态兜底：count 之后并发插入引用 → hardDelete 撞 FK restrict → 转软删（文件不丢）', async () => {
      const svc = makeService();
      const { asset } = await svc.uploadStream({ filename: 'race.png', stream: Readable.from([PNG_BYTES]) });
      const { msg } = await makeConversationAndMessage();

      const realAssetRepo = new AttachmentAssetRepository(t.db);
      const spyRepo = Object.assign(Object.create(Object.getPrototypeOf(realAssetRepo)), realAssetRepo, {
        hardDelete: vi.fn(async (id: string) => {
          // 模拟竞态：countByAttachment 之后、物理删除之前插入引用
          await messageAttachmentRepo.create({ messageId: msg.id, attachmentId: id, ordinal: 0 });
          return realAssetRepo.hardDelete(id);
        }),
      }) as unknown as AttachmentAssetRepository;

      const raceSvc = new AttachmentService({
        tx: new TransactionManager(t.db),
        assetRepo: spyRepo,
        derivativeRepo,
        messageAttachmentRepo,
        generationAttachmentLinkRepo: generationLinkRepo,
        storage,
        limits: makeLimits(),
      });
      const result = await raceSvc.delete(asset.id);
      expect(result.status).toBe('soft_deleted');
      const row = await realAssetRepo.findById(asset.id);
      expect(row).toBeDefined();
      expect(row!.status).toBe('deleted');
      expect(fs.existsSync(storage.resolvePath(row!.storageKey))).toBe(true);
      expect(await countRows(t.pool, 'message_attachment')).toBe(1);
    });

    it('删除幂等与不存在：not_found / already_deleted', async () => {
      const svc = makeService();
      expect(await svc.delete('no-such-id')).toEqual({ status: 'not_found' });
      const { asset } = await svc.uploadStream({ filename: 'a.png', stream: Readable.from([PNG_BYTES]) });
      const { msg } = await makeConversationAndMessage();
      await messageAttachmentRepo.create({ messageId: msg.id, attachmentId: asset.id, ordinal: 0 });
      expect((await svc.delete(asset.id)).status).toBe('soft_deleted');
      expect((await svc.delete(asset.id)).status).toBe('already_deleted');
    });
  });

  describe('资源访问语义（服务层无用户概念；鉴权在 Gate 3b 路由层）', () => {
    it('readContent：不存在 id / 缺盘 → not_found（不泄漏细节）', async () => {
      const svc = makeService();
      expect(await svc.readContent('no-such')).toBe('not_found');
      const { asset } = await svc.uploadStream({ filename: 'a.png', stream: Readable.from([PNG_BYTES]) });
      fs.rmSync(storage.resolvePath(asset.storageKey)); // 模拟磁盘缺失
      expect(await svc.readContent(asset.id)).toBe('not_found');
    });

    it('readContent：软删历史仍可读（字节一致）；未引用物理删后不可读', async () => {
      const svc = makeService();
      // 软删（被 message 引用）
      const { asset } = await svc.uploadStream({ filename: 'a.png', stream: Readable.from([PNG_BYTES]) });
      const { msg } = await makeConversationAndMessage();
      await messageAttachmentRepo.create({ messageId: msg.id, attachmentId: asset.id, ordinal: 0 });
      await svc.delete(asset.id);
      const read = await svc.readContent(asset.id);
      expect(read).not.toBe('not_found');
      expect((read as { asset: { mimeType: string } }).asset.mimeType).toBe('image/png');
      expect(await collect((read as { stream: NodeJS.ReadableStream }).stream)).toEqual(PNG_BYTES);

      // 物理删（未引用）
      const { asset: orphan } = await svc.uploadStream({ filename: 'b.png', stream: Readable.from([PNG_BYTES]) });
      await svc.delete(orphan.id);
      expect(await svc.readContent(orphan.id)).toBe('not_found');
    });
  });

  describe('sanitizeFilename（展示层清洗，不参与路径判定）', () => {
    it('清洗 C0/C1 控制字符、两端空白；保留 `..`/`/`（展示用，绝不用于路径）', () => {
      expect(sanitizeFilename('  a.png  ')).toBe('a.png');
      expect(sanitizeFilename('a bc.png')).toBe('abc.png');
      expect(sanitizeFilename('../../evil.png')).toBe('../../evil.png');
      expect(sanitizeFilename('a\tb\rc.png')).toBe('abc.png');
      expect(sanitizeFilename(undefined)).toBe('');
      expect(sanitizeFilename('')).toBe('');
    });
  });
});
