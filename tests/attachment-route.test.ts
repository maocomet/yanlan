/**
 * v0.2 Gate 3b · 附件 API 路由与消息关联（chat_backend_test）：
 * - POST /api/v1/attachments：multipart 流式上传 → 201 元数据（无 storage_key / 磁盘路径）；
 *   Idempotency-Key 重放不重复生成资源、同 key 不同请求 → 409；
 * - GET /api/v1/attachments/:id：元数据 + 处理状态 + 可用派生物；
 * - GET /api/v1/attachments/:id/content：200 全量 / Range 206 / 越界·多 Range·start>end 416 /
 *   HEAD Content-Length 正确 / nosniff / 中文文件名 RFC 5987 Content-Disposition；
 * - GET /api/v1/attachments/:id/thumbnail：未生成 → 404 thumbnail_not_available（明确状态）；
 * - DELETE：未引用经可恢复状态机回收并留 tombstone；被 message/generation 引用 409；
 *   已删幂等 204、不存在/越权 404；
 * - 被引用附件保持 ready 且历史字节可读；私有正文 `private, no-store`；
 * - 消息 attachment_ids：content/attachment_ids 至少其一、存在性/状态校验与消息落库+关联同事务、
 *   上传与消息幂等、MessageDto attachments 数组向后兼容；批量消息逐条 attachment_ids。
 * 全部为测试用假字节（不含真实 Secret）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config/types.js';
import {
  ActorRepository,
  AgentProfileRepository,
  AttachmentAssetRepository,
  GenerationAttachmentLinkRepository,
  GenerationRepository,
} from '../src/repository/index.js';
import { buildApp, type BuildAppOptions } from '../src/server/app.js';
import { ulid } from '../src/types/ulid.js';
import { MIN_PNG } from './helpers/image-fixtures.js';
import { countRows, createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

let AUTH: Record<string, string> = { authorization: 'Bearer test-token' };
const BOUNDARY = '----yanlan-gate3b-test-boundary';
const PNG_BYTES = MIN_PNG; // 33 字节 1×1 PNG（image/png；image_meta 派生 ready）

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

/** 100 字节确定性缓冲区（Range 测试；无魔数 → kind='other'）。 */
const RANGE_BYTES = Buffer.from(Array.from({ length: 100 }, (_, i) => i % 256));

function storedFiles(dir: string): string[] {
  const root = fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name);
  const staging = path.join(dir, '.staging');
  const staged = fs.existsSync(staging)
    ? fs.readdirSync(staging, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => `.staging/${entry.name}`)
    : [];
  return [...root, ...staged];
}

function testConfig(partial: Partial<AppConfig> = {}): AppConfig {
  return {
    host: '127.0.0.1',
    port: 4000,
    nodeEnv: 'test',
    logLevel: 'silent',
    logRedact: true,
    maxRequestBodyBytes: 1024 * 1024,
    authToken: 'test-token',
    ...partial,
  };
}

interface PartSpec {
  filename: string;
  contentType: string;
  bytes: Buffer;
  /** 用 RFC 5987 `filename*=UTF-8''<percent>`（中文文件名测试）。 */
  rfc5987?: boolean;
}

/** 构造 multipart/form-data 请求体（单 file 字段）。 */
function multipartBody(spec: PartSpec): Buffer {
  const dispo = spec.rfc5987
    ? `Content-Disposition: form-data; name="file"; filename*=UTF-8''${encodeURIComponent(spec.filename)}`
    : `Content-Disposition: form-data; name="file"; filename="${spec.filename}"`;
  const pre = Buffer.from(`--${BOUNDARY}\r\n${dispo}\r\nContent-Type: ${spec.contentType}\r\n\r\n`, 'utf8');
  const post = Buffer.from(`\r\n--${BOUNDARY}--\r\n`, 'utf8');
  return Buffer.concat([pre, spec.bytes, post]);
}

function multipartBodyMultiple(specs: PartSpec[]): Buffer {
  const chunks: Buffer[] = [];
  for (const spec of specs) {
    chunks.push(Buffer.from(
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="${spec.filename}"\r\nContent-Type: ${spec.contentType}\r\n\r\n`,
      'utf8',
    ), spec.bytes, Buffer.from('\r\n', 'utf8'));
  }
  chunks.push(Buffer.from(`--${BOUNDARY}--\r\n`, 'utf8'));
  return Buffer.concat(chunks);
}

runIfDb('v0.2 Gate 3b · 附件 API 路由与消息关联（chat_backend_test）', () => {
  let t: TestDb;
  let tempDir: string;

  beforeAll(async () => {
    t = await createTestDb(url!);
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yanlan-att-route-'));
  });
  beforeEach(async () => {
    await t.truncateAll();
    for (const f of fs.readdirSync(tempDir)) {
      fs.rmSync(path.join(tempDir, f), { recursive: true, force: true });
    }
    const authApp = await makeApp();
    const setup = await authApp.inject({
      method: 'POST', url: '/api/v1/auth/setup', headers: { authorization: 'Bearer test-token' },
      payload: { username: 'attachment-owner', password: 'correct-horse-battery-9' },
    });
    expect(setup.statusCode).toBe(201);
    const login = await authApp.inject({
      method: 'POST', url: '/api/v1/auth/login',
      payload: { username: 'attachment-owner', password: 'correct-horse-battery-9' },
    });
    expect(login.statusCode).toBe(200);
    const raw = login.headers['set-cookie'];
    const cookie = (Array.isArray(raw) ? raw[0] : raw)?.split(';')[0];
    expect(cookie).toBeTruthy();
    AUTH = { cookie: cookie! };
    await authApp.close();
  });
  afterEach(() => {
    if (tempDir === undefined) return;
    for (const f of fs.readdirSync(tempDir)) {
      fs.rmSync(path.join(tempDir, f), { recursive: true, force: true });
    }
  });
  afterAll(async () => {
    if (tempDir !== undefined) fs.rmSync(tempDir, { recursive: true, force: true });
    await t?.pool.end();
  });

  async function makeApp(
    partial: Partial<AppConfig> = {},
    hooks: Pick<BuildAppOptions, 'attachmentMutationTestHooks' | 'messageAttachmentMutationTestHooks'> = {},
  ) {
    return buildApp({
      config: testConfig({ attachmentDir: tempDir, ...partial }),
      db: t.db,
      logger: false,
      ...hooks,
    });
  }

  function upload(
    app: Awaited<ReturnType<typeof makeApp>>,
    spec: Partial<PartSpec> & { idempotencyKey?: string } = {},
  ) {
    const part: PartSpec = {
      filename: spec.filename ?? 'a.png',
      contentType: spec.contentType ?? 'image/png',
      bytes: spec.bytes ?? PNG_BYTES,
      rfc5987: spec.rfc5987,
    };
    const headers: Record<string, string> = {
      ...AUTH,
      'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
    };
    if (spec.idempotencyKey !== undefined) headers['idempotency-key'] = spec.idempotencyKey;
    return app.inject({ method: 'POST', url: '/api/v1/attachments', headers, payload: multipartBody(part) });
  }

  async function uploadId(app: Awaited<ReturnType<typeof makeApp>>): Promise<string> {
    const res = await upload(app);
    expect(res.statusCode).toBe(201);
    return res.json().attachment.id;
  }

  async function uploadIdByBytes(
    app: Awaited<ReturnType<typeof makeApp>>,
    bytes: Buffer,
    filename: string,
    contentType: string,
    rfc5987?: boolean,
  ): Promise<string> {
    const res = await upload(app, { filename, contentType, bytes, rfc5987 });
    expect(res.statusCode).toBe(201);
    return res.json().attachment.id;
  }

  async function makeActorConv(app: Awaited<ReturnType<typeof makeApp>>) {
    const actor = await new ActorRepository(t.db).create({ slug: `ag-${ulid().slice(0, 8)}`, name: 'T' });
    await new AgentProfileRepository(t.db).upsert({
      agentId: actor.id,
      userManaged: { configuration_state: 'ready' },
    });
    const convRes = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: AUTH,
      payload: { agent_id: actor.id, title: 't' },
    });
    expect(convRes.statusCode).toBe(201);
    return { actor, conversationId: convRes.json().conversation.id };
  }

  /** 取附件 storage_key（测试断言磁盘文件用；客户端 DTO 不暴露它）。 */
  async function storageKeyOf(id: string): Promise<string> {
    const row = await new AttachmentAssetRepository(t.db).findById(id);
    expect(row).toBeDefined();
    return row!.storageKey;
  }

  // ── 上传 ──────────────────────────────────────────────────────
  it('POST /attachments：201 元数据；文件落盘字节一致；DTO 不含 storage_key / 磁盘路径', async () => {
    const app = await makeApp();
    const res = await upload(app);
    expect(res.statusCode).toBe(201);
    const att = res.json().attachment;
    expect(att).toMatchObject({
      original_name: 'a.png',
      mime_type: 'image/png',
      size_bytes: PNG_BYTES.length,
      kind: 'image',
      status: 'ready',
      content_url: `/api/v1/attachments/${att.id}/content`,
      thumbnail_url: null,
    });
    expect(att.derivatives).toContainEqual(expect.objectContaining({ kind: 'image_meta', status: 'ready' }));
    const row = await new AttachmentAssetRepository(t.db).findById(att.id);
    expect(row).toBeDefined();
    const filePath = path.join(tempDir, row!.storageKey);
    expect(fs.existsSync(filePath)).toBe(true);
    expect(fs.readFileSync(filePath)).toEqual(PNG_BYTES);
    // DTO 安全：不暴露 storage_key / 磁盘绝对路径
    expect(JSON.stringify(att)).not.toContain(row!.storageKey);
    expect(JSON.stringify(att)).not.toContain(tempDir);
  });

  it('POST /attachments：0 字节 → 400；伪造声明（PNG 字节声明 mp3）→ 按魔数存为 image/png', async () => {
    const app = await makeApp();
    const empty = await upload(app, { bytes: Buffer.alloc(0) });
    expect(empty.statusCode).toBe(400);
    expect(empty.json().error.code).toBe('validation_error');
    // 伪造声明：魔数优先
    const forged = await upload(app, { filename: 'evil.mp3', contentType: 'audio/mpeg', bytes: PNG_BYTES });
    expect(forged.statusCode).toBe(201);
    expect(forged.json().attachment.mime_type).toBe('image/png');
    expect(forged.json().attachment.kind).toBe('image');
  });

  it('POST /attachments：超过单文件上限 → 413 payload_too_large（不写盘、不插行）', async () => {
    const app = await makeApp({ attachmentMaxFileBytes: 100 });
    const big = Buffer.concat([PNG_BYTES, Buffer.alloc(200, 7)]);
    const res = await upload(app, { bytes: big });
    expect(res.statusCode).toBe(413);
    expect(res.json().error.code).toBe('payload_too_large');
    expect(await countRows(t.pool, 'attachment_asset')).toBe(0);
    expect(storedFiles(tempDir)).toHaveLength(0);
  });

  it('POST /attachments 幂等：同 Idempotency-Key + 同请求 → 重放原 201（不重复生成资源）；不同请求 → 409', async () => {
    const app = await makeApp();
    const key = `idem-${ulid()}`;
    const first = await upload(app, { idempotencyKey: key });
    expect(first.statusCode).toBe(201);
    const firstId = first.json().attachment.id;
    const filesAfter = storedFiles(tempDir).length;

    const retry = await upload(app, { idempotencyKey: key });
    expect(retry.statusCode).toBe(201);
    expect(retry.json().attachment.id).toBe(firstId); // 重放，不重复生成
    expect(storedFiles(tempDir)).toHaveLength(filesAfter);
    expect(await countRows(t.pool, 'attachment_asset')).toBe(1);

    // 同 key 不同请求体（不同文件名）→ 409 conflict
    const conflict = await upload(app, { idempotencyKey: key, filename: 'b.png' });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.code).toBe('conflict');

    // 元数据、请求长度完全相同但真实字节不同 → SHA-256 指纹冲突，不得重放旧附件。
    const changedBytes = Buffer.from(PNG_BYTES);
    changedBytes[changedBytes.length - 1] ^= 1;
    const byteConflict = await upload(app, { idempotencyKey: key, bytes: changedBytes });
    expect(byteConflict.statusCode).toBe(409);
    expect(byteConflict.json().error.code).toBe('conflict');
    expect(await countRows(t.pool, 'attachment_asset')).toBe(1);
  });

  // ── 元数据 ────────────────────────────────────────────────────
  it('GET /attachments/:id：200 元数据 + 处理状态 + 派生物；不存在 → 404 attachment_not_found', async () => {
    const app = await makeApp();
    const id = await uploadId(app);
    const res = await app.inject({ method: 'GET', url: `/api/v1/attachments/${id}`, headers: AUTH });
    expect(res.statusCode).toBe(200);
    const att = res.json().attachment;
    expect(att).toMatchObject({ id, mime_type: 'image/png', status: 'ready', processing_status: 'ready' });
    expect(att.derivatives).toContainEqual(expect.objectContaining({ kind: 'image_meta', status: 'ready' }));
    expect(JSON.stringify(att)).not.toContain('storage_key');

    const nf = await app.inject({ method: 'GET', url: '/api/v1/attachments/nope', headers: AUTH });
    expect(nf.statusCode).toBe(404);
    expect(nf.json().error.code).toBe('attachment_not_found');
  });

  // ── content / Range ───────────────────────────────────────────
  it('GET content：200 全量字节 + nosniff + private cache；HEAD Content-Length 正确', async () => {
    const app = await makeApp();
    const id = await uploadId(app);
    const get = await app.inject({ method: 'GET', url: `/api/v1/attachments/${id}/content`, headers: AUTH });
    expect(get.statusCode).toBe(200);
    expect(get.headers['x-content-type-options']).toBe('nosniff');
    expect(get.headers['cache-control']).toBe('private, no-store');
    expect(get.headers['content-length']).toBe(String(PNG_BYTES.length));
    expect(get.rawPayload).toEqual(PNG_BYTES);

    const head = await app.inject({ method: 'HEAD', url: `/api/v1/attachments/${id}/content`, headers: AUTH });
    expect(head.statusCode).toBe(200);
    expect(head.headers['content-length']).toBe(String(PNG_BYTES.length));
    expect(head.rawPayload.length).toBe(0);
  });

  it('GET content Range：0-0 / 0- / -1 / 后缀 / 末端越界钳制 → 206；内容与 Content-Range 正确', async () => {
    const app = await makeApp();
    // 无魔数 → kind='other'（attachment 下载）；字节序列 0..99
    const id = await uploadIdByBytes(app, RANGE_BYTES, 'range.bin', 'application/octet-stream');

    const cases: Array<{ range: string; start: number; end: number }> = [
      { range: 'bytes=0-0', start: 0, end: 0 },
      { range: 'bytes=0-', start: 0, end: 99 },
      { range: 'bytes=-1', start: 99, end: 99 }, // 末字节
      { range: 'bytes=-10', start: 90, end: 99 },
      { range: 'bytes=10-19', start: 10, end: 19 },
      { range: 'bytes=90-200', start: 90, end: 99 }, // end 越界 → 钳到 size-1
    ];
    for (const c of cases) {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/attachments/${id}/content`,
        headers: { ...AUTH, range: c.range },
      });
      expect(res.statusCode).toBe(206);
      expect(res.headers['content-range']).toBe(`bytes ${c.start}-${c.end}/100`);
      expect(res.headers['content-length']).toBe(String(c.end - c.start + 1));
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.rawPayload).toEqual(RANGE_BYTES.subarray(c.start, c.end + 1));
    }
  });

  it('GET content Range 非法：start>=size / start>end / 空 / 多 Range / 错误单位 → 416 range_not_satisfiable + Content-Range: bytes */100', async () => {
    const app = await makeApp();
    const id = await uploadIdByBytes(app, RANGE_BYTES, 'range.bin', 'application/octet-stream');
    const bad = ['bytes=100-', 'bytes=200-300', 'bytes=50-25', 'bytes=', 'bytes=0-0,1-1', 'items=0-1'];
    for (const range of bad) {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/attachments/${id}/content`,
        headers: { ...AUTH, range },
      });
      expect(res.statusCode).toBe(416);
      expect(res.json().error.code).toBe('range_not_satisfiable');
      expect(res.headers['content-range']).toBe('bytes */100');
    }
  });

  it('GET content：中文文件名 → RFC 5987 Content-Disposition（filename*=UTF-8）+ ASCII 兜底；缺失文件 → 404', async () => {
    const app = await makeApp();
    const id = await uploadIdByBytes(app, PNG_BYTES, '测试.png', 'image/png', true);
    const res = await app.inject({ method: 'GET', url: `/api/v1/attachments/${id}/content`, headers: AUTH });
    expect(res.statusCode).toBe(200);
    const cd = res.headers['content-disposition'] as string;
    expect(cd).toMatch(/^inline;/); // image → inline
    expect(cd).toContain("filename*=UTF-8''%E6%B5%8B%E8%AF%95.png");
    expect(cd).toMatch(/filename="[^"]*\.png"/); // ASCII 兜底仍在
    // 磁盘文件缺失 → 404（不泄漏细节）
    const key = await storageKeyOf(id);
    fs.rmSync(path.join(tempDir, key));
    const missing = await app.inject({ method: 'GET', url: `/api/v1/attachments/${id}/content`, headers: AUTH });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe('attachment_not_found');
  });

  // ── thumbnail ─────────────────────────────────────────────────
  it('GET /attachments/:id/thumbnail：未生成 → 404 thumbnail_not_available（明确状态）', async () => {
    const app = await makeApp();
    const id = await uploadId(app);
    const res = await app.inject({ method: 'GET', url: `/api/v1/attachments/${id}/thumbnail`, headers: AUTH });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('thumbnail_not_available');
  });

  // ── DELETE / 删除语义 ─────────────────────────────────────────
  it('DELETE 未引用 → 204（字节回收 + deleted tombstone）；再次删除 → 204 幂等；不存在 → 404', async () => {
    const app = await makeApp();
    const id = await uploadId(app);
    const key = await storageKeyOf(id);
    expect(fs.existsSync(path.join(tempDir, key))).toBe(true);
    const del = await app.inject({ method: 'DELETE', url: `/api/v1/attachments/${id}`, headers: AUTH });
    expect(del.statusCode).toBe(204);
    expect(await countRows(t.pool, 'attachment_asset')).toBe(1);

    expect(await countRows(t.pool, 'attachment_asset')).toBe(1);
    expect((await new AttachmentAssetRepository(t.db).findById(id))?.status).toBe('deleted');
    expect(fs.existsSync(path.join(tempDir, key))).toBe(false); // 物理回收

    // tombstone 仍在 → 再次 DELETE 204。
    const again = await app.inject({ method: 'DELETE', url: `/api/v1/attachments/${id}`, headers: AUTH });
    expect(again.statusCode).toBe(204);
    const nf = await app.inject({ method: 'DELETE', url: '/api/v1/attachments/nope', headers: AUTH });
    expect(nf.statusCode).toBe(404);
    expect(nf.json().error.code).toBe('attachment_not_found');
  });

  it('DELETE 被消息引用 → 409 attachment_in_use；文件与 ready 状态保持', async () => {
    const app = await makeApp();
    const id = await uploadId(app);
    const { conversationId } = await makeActorConv(app);
    const msgRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: AUTH,
      payload: { content: '看图', attachment_ids: [id] },
    });
    expect(msgRes.statusCode).toBe(201);

    const overview=await app.inject({url:'/api/v1/attachments/storage',headers:AUTH});
    expect(overview.statusCode).toBe(200);
    expect(overview.json().files.find((file:{id:string})=>file.id===id)).toMatchObject({referenced:true,can_delete:false});
    const key = await storageKeyOf(id);
    const del = await app.inject({ method: 'DELETE', url: `/api/v1/attachments/${id}`, headers: AUTH });
    expect(del.statusCode).toBe(409);
    expect(del.json().error.code).toBe('attachment_in_use');
    expect(fs.existsSync(path.join(tempDir, key))).toBe(true); // 文件保留
    // 引用仍存在 → 重复删除稳定冲突
    const again = await app.inject({ method: 'DELETE', url: `/api/v1/attachments/${id}`, headers: AUTH });
    expect(again.statusCode).toBe(409);
    // 字节仍可读（历史会话展示）
    const content = await app.inject({ method: 'GET', url: `/api/v1/attachments/${id}/content`, headers: AUTH });
    expect(content.statusCode).toBe(200);
    expect(content.rawPayload).toEqual(PNG_BYTES);
    // 资源仍 ready，可继续由同一账号绑定
    const rebind = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: AUTH,
      payload: { attachment_ids: [id] },
    });
    expect(rebind.statusCode).toBe(201);
  });

  it('POST /attachments：额外文件在任何 DB 写入前拒绝，不留下资产或暂存字节', async () => {
    const app = await makeApp();
    const res = await app.inject({
      method: 'POST', url: '/api/v1/attachments',
      headers: { ...AUTH, 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
      payload: multipartBodyMultiple([
        { filename: 'first.png', contentType: 'image/png', bytes: PNG_BYTES },
        { filename: 'second.png', contentType: 'image/png', bytes: PNG_BYTES },
      ]),
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('validation_error');
    expect(await countRows(t.pool, 'attachment_asset')).toBe(0);
    expect(storedFiles(tempDir)).toHaveLength(0);
  });

  it('attach-vs-delete：关联先持有 asset 锁时关联提交，删除随后稳定 409', async () => {
    const attachLocked = deferred();
    const deleteAttempting = deferred();
    const releaseAttach = deferred();
    const app = await makeApp({}, {
      messageAttachmentMutationTestHooks: {
        afterAssetLocks: async () => { attachLocked.resolve(); await releaseAttach.promise; },
      },
      attachmentMutationTestHooks: {
        beforeAssetLock: async (operation) => { if (operation === 'delete') deleteAttempting.resolve(); },
      },
    });
    const id = await uploadId(app);
    const { conversationId } = await makeActorConv(app);
    const attachRun = app.inject({
      method: 'POST', url: `/api/v1/conversations/${conversationId}/messages`, headers: AUTH,
      payload: { content: 'race attach wins', attachment_ids: [id] },
    });
    await attachLocked.promise;
    const deleteRun = app.inject({ method: 'DELETE', url: `/api/v1/attachments/${id}`, headers: AUTH });
    await deleteAttempting.promise;
    releaseAttach.resolve();
    const [attached, deleted] = await Promise.all([attachRun, deleteRun]);
    expect(attached.statusCode).toBe(201);
    expect(deleted.statusCode).toBe(409);
    expect(deleted.json().error.code).toBe('attachment_in_use');
    expect((await new AttachmentAssetRepository(t.db).findById(id))?.status).toBe('ready');
    expect(await countRows(t.pool, 'message_attachment')).toBe(1);
  });

  it('attach-vs-delete：删除先持有 asset 锁时删除完成，关联随后 fail-closed', async () => {
    const deleteLocked = deferred();
    const attachAttempting = deferred();
    const releaseDelete = deferred();
    const app = await makeApp({}, {
      attachmentMutationTestHooks: {
        afterAssetLock: async (operation) => {
          if (operation === 'delete') { deleteLocked.resolve(); await releaseDelete.promise; }
        },
      },
      messageAttachmentMutationTestHooks: {
        beforeAssetLocks: async () => { attachAttempting.resolve(); },
      },
    });
    const id = await uploadId(app);
    const { conversationId } = await makeActorConv(app);
    const deleteRun = app.inject({ method: 'DELETE', url: `/api/v1/attachments/${id}`, headers: AUTH });
    await deleteLocked.promise;
    const attachRun = app.inject({
      method: 'POST', url: `/api/v1/conversations/${conversationId}/messages`, headers: AUTH,
      payload: { content: 'race delete wins', attachment_ids: [id] },
    });
    await attachAttempting.promise;
    releaseDelete.resolve();
    const [deleted, attached] = await Promise.all([deleteRun, attachRun]);
    expect(deleted.statusCode).toBe(204);
    expect(attached.statusCode).toBe(404);
    expect(attached.json().error.code).toBe('attachment_not_found');
    expect((await new AttachmentAssetRepository(t.db).findById(id))?.status).toBe('deleted');
    expect(await countRows(t.pool, 'message_attachment')).toBe(0);
  });

  it('DELETE 被 Generation 引用 → 409（不可物理丢失）；文件与元数据 ready 保持', async () => {
    const app = await makeApp();
    const id = await uploadId(app);
    const { actor, conversationId } = await makeActorConv(app);
    const gen = await new GenerationRepository(t.db).create({
      conversationId,
      agentId: actor.id,
      runtimeSnapshot: {},
      systemPromptSnapshot: '',
      status: 'completed',
    });
    const asset = await new AttachmentAssetRepository(t.db).findById(id);
    await new GenerationAttachmentLinkRepository(t.db).create({
      generationId: gen.id,
      attachmentId: id,
      direction: 'input',
      snapshot: { attachment_id: id, sha256: asset!.sha256, mime_type: asset!.mimeType },
    });
    const overview=await app.inject({url:'/api/v1/attachments/storage',headers:AUTH});
    expect(overview.statusCode).toBe(200);
    expect(overview.json().files.find((file:{id:string})=>file.id===id)).toMatchObject({referenced:true,can_delete:false});
    const key = await storageKeyOf(id);
    const del = await app.inject({ method: 'DELETE', url: `/api/v1/attachments/${id}`, headers: AUTH });
    expect(del.statusCode).toBe(409);
    expect(del.json().error.code).toBe('attachment_in_use');
    expect(fs.existsSync(path.join(tempDir, key))).toBe(true); // 不可物理丢失
    expect((await new AttachmentAssetRepository(t.db).findById(id))?.status).toBe('ready');
    // 拒绝删除后字节仍可读
    const content = await app.inject({ method: 'GET', url: `/api/v1/attachments/${id}/content`, headers: AUTH });
    expect(content.statusCode).toBe(200);
  });

  // ── 消息关联 ──────────────────────────────────────────────────
  it('消息 attachment_ids：content + attachments → 201；MessageDto.attachments 元数据数组；旧字段兼容', async () => {
    const app = await makeApp();
    const id = await uploadId(app);
    const { conversationId } = await makeActorConv(app);
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: AUTH,
      payload: { content: '看图', attachment_ids: [id] },
    });
    expect(res.statusCode).toBe(201);
    const msg = res.json().message;
    expect(msg.content).toBe('看图');
    expect(msg.attachments).toHaveLength(1);
    expect(msg.attachments[0]).toMatchObject({
      id,
      mime_type: 'image/png',
      kind: 'image',
      status: 'ready',
      content_url: `/api/v1/attachments/${id}/content`,
    });
    expect(JSON.stringify(msg.attachments[0])).not.toContain('storage_key');
    // 关联行落库
    expect(await countRows(t.pool, 'message_attachment')).toBe(1);
  });

  it('消息纯附件（无 content）：201 且 content=空串；content 与 attachment_ids 同时为空 → 400', async () => {
    const app = await makeApp();
    const id = await uploadId(app);
    const { conversationId } = await makeActorConv(app);
    const attOnly = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: AUTH,
      payload: { attachment_ids: [id] },
    });
    expect(attOnly.statusCode).toBe(201);
    expect(attOnly.json().message.content).toBe('');
    expect(attOnly.json().message.attachments).toHaveLength(1);

    const none = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: AUTH,
      payload: {},
    });
    expect(none.statusCode).toBe(400);
    expect(none.json().error.code).toBe('validation_error');

    const emptyAtt = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: AUTH,
      payload: { content: '   ', attachment_ids: [] },
    });
    expect(emptyAtt.statusCode).toBe(400);
  });

  it('消息 attachment_ids 校验：不存在 → 404 attachment_not_found；软删附件 → 404', async () => {
    const app = await makeApp();
    const id = await uploadId(app);
    const { conversationId } = await makeActorConv(app);
    const nf = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: AUTH,
      payload: { content: 'x', attachment_ids: ['does-not-exist'] },
    });
    expect(nf.statusCode).toBe(404);
    expect(nf.json().error.code).toBe('attachment_not_found');
    // 未引用附件删除完成后不可再绑定；已引用资源的 in_use 语义由独立用例覆盖。
    const deleted = await app.inject({ method: 'DELETE', url: `/api/v1/attachments/${id}`, headers: AUTH });
    expect(deleted.statusCode).toBe(204);
    const softDeleted = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: AUTH,
      payload: { content: 'y', attachment_ids: [id] },
    });
    expect(softDeleted.statusCode).toBe(404);
    expect(softDeleted.json().error.code).toBe('attachment_not_found');
  });

  it('消息幂等：同 Idempotency-Key 重放不重复创建消息 / 关联；消息列表含 attachments', async () => {
    const app = await makeApp();
    const id = await uploadId(app);
    const { conversationId } = await makeActorConv(app);
    const key = `msg-${ulid()}`;
    const payload = { content: '看图', attachment_ids: [id] };
    const headers = { ...AUTH, 'idempotency-key': key };
    const first = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers,
      payload,
    });
    expect(first.statusCode).toBe(201);
    const firstId = first.json().message.id;
    const retry = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers,
      payload,
    });
    expect(retry.statusCode).toBe(201);
    expect(retry.json().message.id).toBe(firstId);
    expect(await countRows(t.pool, 'message')).toBe(1);
    expect(await countRows(t.pool, 'message_attachment')).toBe(1);

    const list = await app.inject({ method: 'GET', url: `/api/v1/conversations/${conversationId}/messages`, headers: AUTH });
    expect(list.statusCode).toBe(200);
    const listed = list.json().messages.find((m: { id: string }) => m.id === firstId);
    expect(listed).toBeDefined();
    expect(listed.attachments).toHaveLength(1);
    expect(listed.attachments[0].id).toBe(id);
  });

  it('批量消息：逐条 attachment_ids 原子写入，seq 连续；纯文本消息 attachments=[] 向后兼容', async () => {
    const app = await makeApp();
    const idA = await uploadId(app);
    const idB = await uploadId(app, { filename: 'b.png', bytes: MIN_PNG });
    const { conversationId } = await makeActorConv(app);
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages:batch`,
      headers: AUTH,
      payload: {
        messages: [
          { content: '纯文本' },
          { content: '图A', attachment_ids: [idA] },
          { attachment_ids: [idB] },
        ],
      },
    });
    expect(res.statusCode).toBe(201);
    const messages = res.json().messages;
    expect(messages).toHaveLength(3);
    expect(messages[0].attachments).toHaveLength(0); // 纯文本 → []
    expect(messages[0].content).toBe('纯文本');
    expect(messages[1].attachments[0].id).toBe(idA);
    expect(messages[2].content).toBe('');
    expect(messages[2].attachments[0].id).toBe(idB);
    expect(await countRows(t.pool, 'message')).toBe(3);
    expect(await countRows(t.pool, 'message_attachment')).toBe(2);
  });

  it('软删会话：附件历史仍可读（消息列表保留 attachments + content 端点可读）', async () => {
    const app = await makeApp();
    const id = await uploadId(app);
    const { actor, conversationId } = await makeActorConv(app);
    await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: AUTH,
      payload: { content: '看图', attachment_ids: [id] },
    });
    // 软删会话
    const delConv = await app.inject({ method: 'DELETE', url: `/api/v1/conversations/${conversationId}`, headers: AUTH });
    expect(delConv.statusCode).toBe(200);
    // 会话详情仍返回 recent_messages 且 attachments 保留
    const detail = await app.inject({ method: 'GET', url: `/api/v1/conversations/${conversationId}`, headers: AUTH });
    expect(detail.statusCode).toBe(200);
    const recent = detail.json().recent_messages;
    expect(recent).toHaveLength(1);
    expect(recent[0].attachments).toHaveLength(1);
    expect(recent[0].attachments[0].id).toBe(id);
    // 附件字节仍可读
    const content = await app.inject({ method: 'GET', url: `/api/v1/attachments/${id}/content`, headers: AUTH });
    expect(content.statusCode).toBe(200);
    expect(content.rawPayload).toEqual(PNG_BYTES);
    void actor;
  });
});
