/**
 * v0.2 Gate 3 · AttachmentService 数据面集成测试（chat_backend_test）：
 * - 上传 → 落行 + 派生（图片 image_meta / PDF pdf_text / 音频 audio_meta+audio_transcript）；
 * - 魔数 MIME 为准（伪造声明 / 双扩展名 / 路径穿越文件名不影响存储 key 与 kind）；
 * - 0 字节拒绝；图片像素 / PDF 页数 / 音频时长 / 总存储量超限 → 413 payload_too_large，临时文件与行不残留；
 * - 删除：引用 fail-closed；未引用使用 delete_pending → deleted 补偿状态机；并发 attach/delete 共用资产锁；
 * - owner + ready 双重读取门禁、字节级幂等、用户锁配额串行、审计回滚与恢复通知语义。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AttachmentService, AttachmentStorage, sanitizeFilename } from '../src/attachment/index.js';
import type { AttachmentMutationTestHooks, AttachmentServiceDeps } from '../src/attachment/index.js';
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
  UserAccountRepository,
} from '../src/repository/index.js';
import { ulid } from '../src/types/ulid.js';
import { MIN_PNG } from './helpers/image-fixtures.js';
import { MIN_PDF, MIN_WAV } from './helpers/attachment-fixtures.js';
import { countRows, createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

const PNG_BYTES = MIN_PNG;

function storedFiles(dir: string): string[] {
  const root = fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name);
  const staging = path.join(dir, '.staging');
  const staged = fs.existsSync(staging)
    ? fs.readdirSync(staging, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => `.staging/${entry.name}`)
    : [];
  return [...root, ...staged];
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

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
  let ownerUserId: string;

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
    ownerUserId = (await new UserAccountRepository(t.db).create({
      username: 'attachment-owner', passwordHash: 'test-only-hash',
    })).id;
    for (const f of fs.readdirSync(dir)) {
      fs.rmSync(path.join(dir, f), { recursive: true, force: true });
    }
    storage = new AttachmentStorage(dir);
  });
  afterEach(() => {
    if (dir === undefined) return;
    for (const f of fs.readdirSync(dir)) {
      fs.rmSync(path.join(dir, f), { recursive: true, force: true });
    }
  });
  afterAll(async () => {
    if (dir !== undefined) fs.rmSync(dir, { recursive: true, force: true });
    await t?.pool.end();
  });

  function makeService(
    limits: AttachmentLimits = makeLimits(),
    extras: Pick<AttachmentServiceDeps, 'syncNotifier' | 'testHooks'> = {},
  ) {
    const service = new AttachmentService({
      tx: new TransactionManager(t.db),
      assetRepo,
      derivativeRepo,
      messageAttachmentRepo,
      generationAttachmentLinkRepo: generationLinkRepo,
      storage,
      limits,
      ...extras,
    });
    const upload = service.uploadStream.bind(service);
    service.uploadStream = ((input) => upload({
      ...input,
      ownerUserId,
      scope: `${ownerUserId}:attachment-service-test`,
      serializeResponse: (asset, derivatives) => ({ attachment_id: asset.id, derivatives: derivatives.length }),
    })) as typeof service.uploadStream;
    const remove = service.delete.bind(service);
    service.delete = ((id) => remove(id, { ownerUserId })) as typeof service.delete;
    const find = service.findById.bind(service);
    service.findById = ((id) => find(id, ownerUserId)) as typeof service.findById;
    const read = service.readContent.bind(service);
    service.readContent = ((id) => read(id, ownerUserId)) as typeof service.readContent;
    const stat = service.stat.bind(service);
    service.stat = ((id) => stat(id, ownerUserId)) as typeof service.stat;
    const open = service.openContent.bind(service);
    service.openContent = ((id, range) => open(id, ownerUserId, range)) as typeof service.openContent;
    return service;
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

  describe('Gate 8 · 字节幂等、配额锁与发布恢复', () => {
    it('完全相同请求重放不重复资产、派生、审计、配额或同步通知', async () => {
      let bumps = 0;
      const svc = makeService(makeLimits(), { syncNotifier: { bump: () => { bumps += 1; } } });
      const input = { filename: 'same.png', stream: Readable.from([PNG_BYTES]), idempotencyKey: 'same-upload' };
      const first = await svc.uploadStream(input);
      const auditBefore = await countRows(t.pool, 'audit_log');
      const second = await svc.uploadStream({ ...input, stream: Readable.from([PNG_BYTES]) });

      expect(second).toMatchObject({ created: false, replayed: true });
      expect(second.asset.id).toBe(first.asset.id);
      expect(await countRows(t.pool, 'attachment_asset')).toBe(1);
      expect(await countRows(t.pool, 'attachment_derivative')).toBe(1);
      expect(await countRows(t.pool, 'idempotency_record')).toBe(1);
      expect(await countRows(t.pool, 'audit_log')).toBe(auditBefore);
      expect(bumps).toBe(1);
      expect(storedFiles(dir)).toHaveLength(1);
    });

    it('上传事务审计/提交失败时资产、派生、幂等、审计全部回滚且零通知', async () => {
      let bumps = 0;
      const hooks: AttachmentMutationTestHooks = {
        beforeCommit: async (operation) => { if (operation === 'upload') throw new Error('synthetic upload audit failure'); },
      };
      const svc = makeService(makeLimits(), { testHooks: hooks, syncNotifier: { bump: () => { bumps += 1; } } });
      await expect(svc.uploadStream({
        filename: 'rollback.png', stream: Readable.from([PNG_BYTES]), idempotencyKey: 'rollback-upload',
      })).rejects.toThrow('synthetic upload audit failure');
      expect(await countRows(t.pool, 'attachment_asset')).toBe(0);
      expect(await countRows(t.pool, 'attachment_derivative')).toBe(0);
      expect(await countRows(t.pool, 'idempotency_record')).toBe(0);
      expect(await countRows(t.pool, 'audit_log')).toBe(0);
      expect(storedFiles(dir)).toHaveLength(0);
      expect(bumps).toBe(0);
    });

    it('DB commit 后发布失败保留 pending，reconciler 成功且重复恢复不重复通知', async () => {
      let failedBumps = 0;
      const failing = makeService(makeLimits(), {
        testHooks: { beforePublish: async () => { throw new Error('synthetic publish failure'); } },
        syncNotifier: { bump: () => { failedBumps += 1; } },
      });
      await expect(failing.uploadStream({ filename: 'pending.png', stream: Readable.from([PNG_BYTES]) }))
        .rejects.toThrow('synthetic publish failure');
      const [pending] = await assetRepo.listByStatus('pending_publish');
      expect(pending).toBeDefined();
      expect(storage.hasUploadTemp(pending!.storageKey)).toBe(true);
      expect(await failing.readContent(pending!.id)).toBe('not_found');
      expect(failedBumps).toBe(0);

      let recoveredBumps = 0;
      const recovery = makeService(makeLimits(), { syncNotifier: { bump: () => { recoveredBumps += 1; } } });
      expect(await recovery.reconcilePending()).toMatchObject({ published: 1, failed: 0 });
      expect((await assetRepo.findById(pending!.id))?.status).toBe('ready');
      expect(storage.hasFinal(pending!.storageKey)).toBe(true);
      expect(recoveredBumps).toBe(1);
      expect(await recovery.reconcilePending()).toMatchObject({ published: 0, failed: 0 });
      expect(recoveredBumps).toBe(1);
    });

    it('并发上传在剩余配额只够一个时经用户行锁串行，恰好一个成功', async () => {
      const firstLocked = deferred();
      const secondAttemptingLock = deferred();
      const releaseFirst = deferred();
      let bumps = 0;
      const first = makeService({ ...makeLimits(), totalStorageBytes: PNG_BYTES.length }, {
        testHooks: { afterUserLock: async () => { firstLocked.resolve(); await releaseFirst.promise; } },
        syncNotifier: { bump: () => { bumps += 1; } },
      });
      const second = makeService({ ...makeLimits(), totalStorageBytes: PNG_BYTES.length }, {
        testHooks: { beforeUserLock: async () => { secondAttemptingLock.resolve(); } },
        syncNotifier: { bump: () => { bumps += 1; } },
      });
      const firstRun = first.uploadStream({ filename: 'first.png', stream: Readable.from([PNG_BYTES]) });
      await firstLocked.promise;
      const secondRun = second.uploadStream({ filename: 'second.png', stream: Readable.from([PNG_BYTES]) });
      await secondAttemptingLock.promise;
      releaseFirst.resolve();
      const results = await Promise.allSettled([firstRun, secondRun]);
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
      expect(rejected?.reason).toMatchObject({ code: 'payload_too_large' });
      expect(await countRows(t.pool, 'attachment_asset')).toBe(1);
      expect(storedFiles(dir)).toHaveLength(1);
      expect(bumps).toBe(1);
    });
  });

  describe('上传拒绝：0 字节与各类超限（413）', () => {
    it('0 字节 → validation_error；临时文件清理、不插行', async () => {
      const svc = makeService();
      await expect(
        svc.uploadStream({ filename: 'empty.png', stream: Readable.from([]) }),
      ).rejects.toMatchObject({ code: 'validation_error' });
      expect(storedFiles(dir)).toHaveLength(0);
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
      expect(storedFiles(dir)).toHaveLength(0);
      expect(await countRows(t.pool, 'attachment_asset')).toBe(0);
    });

    it('PDF 页数超限 → 413', async () => {
      const svc = makeService({ ...makeLimits(), maxPdfPages: 1 }); // MIN_PDF 2 页 > 1
      await expect(
        svc.uploadStream({ filename: 'many.pdf', stream: Readable.from([MIN_PDF]) }),
      ).rejects.toMatchObject({ code: 'payload_too_large' });
      expect(storedFiles(dir)).toHaveLength(0);
      expect(await countRows(t.pool, 'attachment_asset')).toBe(0);
    });

    it('音频时长超限 → 413', async () => {
      const svc = makeService({ ...makeLimits(), maxAudioSeconds: 10 });
      await expect(
        svc.uploadStream({ filename: 'long.wav', stream: Readable.from([longWav(20)]) }),
      ).rejects.toMatchObject({ code: 'payload_too_large' });
      expect(storedFiles(dir)).toHaveLength(0);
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
      expect(storedFiles(dir)).toHaveLength(1);
      expect(await countRows(t.pool, 'attachment_asset')).toBe(1);
    });
  });

  describe('删除：delete_pending 状态机 / 被引用 fail-closed', () => {
    it('未引用 → 字节删除、元数据保留 deleted tombstone', async () => {
      const svc = makeService();
      const { asset } = await svc.uploadStream({ filename: 'a.png', stream: Readable.from([PNG_BYTES]) });
      const result = await svc.delete(asset.id);
      expect(result.status).toBe('deleted');
      expect((await assetRepo.findById(asset.id))?.status).toBe('deleted');
      expect(await countRows(t.pool, 'attachment_asset')).toBe(1);
      expect(fs.existsSync(storage.resolvePath(asset.storageKey))).toBe(false);
    });

    it('被 message 引用 → 409 语义（in_use），资源保持 ready', async () => {
      const svc = makeService();
      const { asset } = await svc.uploadStream({ filename: 'a.png', stream: Readable.from([PNG_BYTES]) });
      const { msg } = await makeConversationAndMessage();
      await messageAttachmentRepo.create({ messageId: msg.id, attachmentId: asset.id, ordinal: 0 });

      const result = await svc.delete(asset.id);
      expect(result.status).toBe('in_use');
      const row = await assetRepo.findById(asset.id);
      expect(row!.status).toBe('ready');
      expect(fs.existsSync(storage.resolvePath(row!.storageKey))).toBe(true);
      expect(await countRows(t.pool, 'message_attachment')).toBe(1);
    });

    it('被 generation_attachment_link 引用 → in_use（历史快照保留）', async () => {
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
      expect(result.status).toBe('in_use');
      const row = await assetRepo.findById(asset.id);
      expect(row!.status).toBe('ready');
      expect(fs.existsSync(storage.resolvePath(row!.storageKey))).toBe(true);
      expect(await countRows(t.pool, 'generation_attachment_link')).toBe(1);
    });

    it('delete 持有 asset 锁时引用已存在 → in_use 且不删除文件', async () => {
      const svc = makeService();
      const { asset } = await svc.uploadStream({ filename: 'race.png', stream: Readable.from([PNG_BYTES]) });
      const { msg } = await makeConversationAndMessage();

      await messageAttachmentRepo.create({ messageId: msg.id, attachmentId: asset.id, ordinal: 0 });
      const result = await svc.delete(asset.id);
      expect(result.status).toBe('in_use');
      const row = await assetRepo.findById(asset.id);
      expect(row).toBeDefined();
      expect(row!.status).toBe('ready');
      expect(fs.existsSync(storage.resolvePath(row!.storageKey))).toBe(true);
      expect(await countRows(t.pool, 'message_attachment')).toBe(1);
    });

    it('删除幂等与不存在：not_found / already_deleted', async () => {
      const svc = makeService();
      expect(await svc.delete('no-such-id')).toEqual({ status: 'not_found' });
      const { asset } = await svc.uploadStream({ filename: 'a.png', stream: Readable.from([PNG_BYTES]) });
      const { msg } = await makeConversationAndMessage();
      await messageAttachmentRepo.create({ messageId: msg.id, attachmentId: asset.id, ordinal: 0 });
      expect((await svc.delete(asset.id)).status).toBe('in_use');
      expect((await svc.delete(asset.id)).status).toBe('in_use');
    });

    it('错误用户对读取和删除均 fail-closed', async () => {
      const svc = makeService();
      const { asset } = await svc.uploadStream({ filename: 'private.png', stream: Readable.from([PNG_BYTES]) });
      const other = await new UserAccountRepository(t.db).findById(ownerUserId);
      expect(other).toBeDefined();
      const raw = new AttachmentService({
        tx: new TransactionManager(t.db), assetRepo, derivativeRepo, messageAttachmentRepo,
        generationAttachmentLinkRepo: generationLinkRepo, storage, limits: makeLimits(),
      });
      expect(await raw.findById(asset.id, 'wrong-user')).toBeUndefined();
      expect(await raw.readContent(asset.id, 'wrong-user')).toBe('not_found');
      expect(await raw.delete(asset.id, { ownerUserId: 'wrong-user' })).toEqual({ status: 'not_found' });
      expect((await assetRepo.findById(asset.id))?.status).toBe('ready');
      expect(storage.hasFinal(asset.storageKey)).toBe(true);
    });

    it('文件隔离失败保留不可读 delete_pending，reconciler 可恢复且只通知一次', async () => {
      const uploader = makeService();
      const { asset } = await uploader.uploadStream({ filename: 'recover-delete.png', stream: Readable.from([PNG_BYTES]) });
      let bumps = 0;
      const failing = makeService(makeLimits(), {
        testHooks: { beforeDeleteFile: async () => { throw new Error('synthetic file failure'); } },
        syncNotifier: { bump: () => { bumps += 1; } },
      });
      expect((await failing.delete(asset.id)).status).toBe('delete_pending');
      expect((await assetRepo.findById(asset.id))?.status).toBe('delete_pending');
      expect(await failing.readContent(asset.id)).toBe('not_found');
      expect(storage.hasFinal(asset.storageKey)).toBe(true);
      expect(bumps).toBe(1);

      const recovery = makeService(makeLimits(), { syncNotifier: { bump: () => { bumps += 1; } } });
      expect(await recovery.reconcilePending()).toMatchObject({ deleted: 1, failed: 0 });
      expect((await assetRepo.findById(asset.id))?.status).toBe('deleted');
      expect(storage.hasFinal(asset.storageKey)).toBe(false);
      expect(bumps).toBe(1);
    });

    it('delete_complete 审计/事务失败回滚 DB 并恢复文件，且不会发第二次通知', async () => {
      const uploader = makeService();
      const { asset } = await uploader.uploadStream({ filename: 'audit-delete.png', stream: Readable.from([PNG_BYTES]) });
      let bumps = 0;
      const failing = makeService(makeLimits(), {
        testHooks: {
          beforeCommit: async (operation) => {
            if (operation === 'delete_complete') throw new Error('synthetic delete audit failure');
          },
        },
        syncNotifier: { bump: () => { bumps += 1; } },
      });
      await expect(failing.delete(asset.id)).rejects.toThrow('synthetic delete audit failure');
      expect((await assetRepo.findById(asset.id))?.status).toBe('delete_pending');
      expect(storage.hasFinal(asset.storageKey)).toBe(true);
      expect(storage.listManagedStaging().filter((name) => name.endsWith('.delete'))).toHaveLength(0);
      expect(bumps).toBe(1);
      const completedAudits = await t.pool.query(
        `SELECT count(*)::int AS count FROM audit_log WHERE action = 'attachment.delete_completed'`,
      );
      expect(completedAudits.rows[0]?.count).toBe(0);

      const recovery = makeService(makeLimits(), { syncNotifier: { bump: () => { bumps += 1; } } });
      expect(await recovery.reconcilePending()).toMatchObject({ deleted: 1, failed: 0 });
      expect((await assetRepo.findById(asset.id))?.status).toBe('deleted');
      expect(bumps).toBe(1);
    });

    it('并发双删除共享 asset 行锁，只有一个调用推进状态和清理', async () => {
      const uploader = makeService();
      const { asset } = await uploader.uploadStream({ filename: 'double-delete.png', stream: Readable.from([PNG_BYTES]) });
      const firstLocked = deferred();
      const secondAttempting = deferred();
      const releaseFirst = deferred();
      let bumps = 0;
      const first = makeService(makeLimits(), {
        testHooks: {
          afterAssetLock: async (operation) => {
            if (operation === 'delete') { firstLocked.resolve(); await releaseFirst.promise; }
          },
        },
        syncNotifier: { bump: () => { bumps += 1; } },
      });
      const second = makeService(makeLimits(), {
        testHooks: {
          beforeAssetLock: async (operation) => { if (operation === 'delete') secondAttempting.resolve(); },
        },
        syncNotifier: { bump: () => { bumps += 1; } },
      });
      const firstRun = first.delete(asset.id);
      await firstLocked.promise;
      const secondRun = second.delete(asset.id);
      await secondAttempting.promise;
      releaseFirst.resolve();
      const [firstResult, secondResult] = await Promise.all([firstRun, secondRun]);
      expect([firstResult.status, secondResult.status]).toContain('deleted');
      expect(['delete_pending', 'already_deleted']).toContain(secondResult.status);
      expect((await assetRepo.findById(asset.id))?.status).toBe('deleted');
      expect(storage.hasFinal(asset.storageKey)).toBe(false);
      expect(bumps).toBe(1);
      const completedAudits = await t.pool.query(
        `SELECT count(*)::int AS count FROM audit_log WHERE action = 'attachment.delete_completed'`,
      );
      expect(completedAudits.rows[0]?.count).toBe(1);
    });
  });

  describe('资源访问语义（owner + ready 双重门禁）', () => {
    it('readContent：不存在 id / 缺盘 → not_found（不泄漏细节）', async () => {
      const svc = makeService();
      expect(await svc.readContent('no-such')).toBe('not_found');
      const { asset } = await svc.uploadStream({ filename: 'a.png', stream: Readable.from([PNG_BYTES]) });
      fs.rmSync(storage.resolvePath(asset.storageKey)); // 模拟磁盘缺失
      expect(await svc.readContent(asset.id)).toBe('not_found');
    });

    it('readContent：被引用删除拒绝后仍可读；未引用删除后不可读', async () => {
      const svc = makeService();
      // 被引用删除 fail-closed
      const { asset } = await svc.uploadStream({ filename: 'a.png', stream: Readable.from([PNG_BYTES]) });
      const { msg } = await makeConversationAndMessage();
      await messageAttachmentRepo.create({ messageId: msg.id, attachmentId: asset.id, ordinal: 0 });
      expect((await svc.delete(asset.id)).status).toBe('in_use');
      const read = await svc.readContent(asset.id);
      expect(read).not.toBe('not_found');
      expect((read as { asset: { mimeType: string } }).asset.mimeType).toBe('image/png');
      expect(await collect((read as { stream: NodeJS.ReadableStream }).stream)).toEqual(PNG_BYTES);

      // 未引用删除后状态不再 ready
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
