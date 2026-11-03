/**
 * 7.1 Avatar 资源与状态服务（chat_backend_test）：
 * POST 上传（base64 → 写盘 + 元数据 + checksum）/ 大小超限拒绝（413）/ 非法输入 400 /
 * checksum 去重（200 + 既有 id，不重复写盘）/ GET 列表游标分页（active 元数据）/ DELETE 软删
 * （未使用 204、已使用 409 avatar_in_use、已删幂等 204、不存在 404）/ GET /agents/:id/avatar
 * （有 → 状态+资源元数据、无 → null）/ GET /avatar-assets/:id/content（mime_type + 字节回显 +
 * Cache-Control；deleted 可读；文件缺失 404）。
 * 测试用临时目录（AVATAR_DATA_DIR → os.tmpdir 下），beforeEach 清理。
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import type { AppConfig } from '../src/config/types.js';
import {
  ActorRepository,
  DeviceSessionRepository,
  AgentAvatarHistoryRepository,
  AgentAvatarStateRepository,
  AvatarAssetRepository,
  AuditLogRepository,
  UserAccountRepository,
} from '../src/repository/index.js';
import { AvatarService, AvatarStorage, type AvatarMutationTestHooks } from '../src/avatar/index.js';
import { TransactionManager } from '../src/db/db.js';
import { APP_SYNC_NOTIFIER, buildApp } from '../src/server/app.js';
import { ulid } from '../src/types/ulid.js';
import { countRows, createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';
import { IMAGE_FIXTURES, MIN_PNG } from './helpers/image-fixtures.js';

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

const AUTH = { authorization: 'Bearer test-token' };

/** 完整最小合法 PNG（8.0 8-1 正式校验：魔数 + IHDR 含 width/height；不含真实 Secret）。 */
const PNG_BYTES = MIN_PNG;

function b64(buf: Buffer): string {
  return buf.toString('base64');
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

runIfDb('7.1 · Avatar 资源与状态服务（chat_backend_test）', () => {
  let t: TestDb;
  let tempDir: string;

  beforeAll(async () => {
    t = await createTestDb(url!);
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yanlan-avatar-'));
  });
  beforeEach(async () => {
    await t.truncateAll();
    // 清空测试存储目录（保留目录本身）
    for (const f of fs.readdirSync(tempDir)) {
      fs.rmSync(path.join(tempDir, f), { force: true });
    }
  });
  afterEach(async () => {
    if (tempDir === undefined) return;
    for (const f of fs.readdirSync(tempDir)) {
      fs.rmSync(path.join(tempDir, f), { force: true });
    }
  });
  afterAll(async () => {
    if (tempDir !== undefined) fs.rmSync(tempDir, { recursive: true, force: true });
    await t?.pool.end();
  });

  async function makeApp(maxBytes?: number, avatarMutationTestHooks?: AvatarMutationTestHooks) {
    return buildApp({
      config: testConfig({ avatarDataDir: tempDir }),
      db: t.db,
      logger: false,
      avatarMaxUploadBytes: maxBytes,
      avatarMutationTestHooks,
    });
  }

  async function upload(app: Awaited<ReturnType<typeof makeApp>>, overrides: Record<string, unknown> = {}) {
    return app.inject({
      method: 'POST',
      url: '/api/v1/avatar-assets',
      headers: AUTH,
      payload: { data_base64: b64(PNG_BYTES), original_name: 'a.png', mime_type: 'image/png', ...overrides },
    });
  }

  async function seedAccount(): Promise<string> {
    const row = await new UserAccountRepository(t.db).create({ username: 'gate75-user', passwordHash: 'test-only-hash' });
    return row.id;
  }

  it('allows a logged-in user to select only the requested partner avatar with history and isolation',async()=>{
    const app=await makeApp();const uid=await seedAccount();
    await new DeviceSessionRepository(t.db).create({userId:uid,tokenHash:createHash('sha256').update('fictional-avatar-session').digest('hex'),expiresAt:new Date(Date.now()+60000)});
    const first=await new ActorRepository(t.db).create({slug:'manual-one',name:'first'}),second=await new ActorRepository(t.db).create({slug:'manual-two',name:'second'});
    const uploadResult=await upload(app);const assetId=uploadResult.json().avatar_asset.id;
    const changed=await app.inject({method:'PUT',url:`/api/v1/agents/${first.id}/avatar`,headers:{cookie:'yanlan_session=fictional-avatar-session'},payload:{avatar_asset_id:assetId}});
    expect(changed.statusCode,changed.body).toBe(200);expect(changed.json().avatar.avatar_asset_id).toBe(assetId);
    expect((await new AgentAvatarStateRepository(t.db).getByAgent(second.id))).toBeUndefined();
    expect((await new UserAccountRepository(t.db).getPrimary())?.avatarAssetId).toBeNull();
    expect((await t.pool.query('select reason from agent_avatar_history where agent_id=$1',[first.id])).rows).toEqual([{reason:'user_selected'}]);
    const invalid=await app.inject({method:'PUT',url:`/api/v1/agents/${first.id}/avatar`,headers:{cookie:'yanlan_session=fictional-avatar-session'},payload:{avatar_asset_id:'missing'}});expect(invalid.statusCode).toBe(404);
    const unauthorized=await app.inject({method:'PUT',url:`/api/v1/agents/${first.id}/avatar`,payload:{avatar_asset_id:assetId}});expect(unauthorized.statusCode).toBe(401);
    expect((await new AgentAvatarStateRepository(t.db).getByAgent(first.id))?.avatarAssetId).toBe(assetId);
    await app.close();
  });

  it('POST 上传 → 201；磁盘文件存在且字节一致 + 元数据行（checksum / status / width·height 由 8.0 填充）；storage_key 不外泄', async () => {
    const app = await makeApp();
    const res = await upload(app);
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.avatar_asset).toMatchObject({
      original_name: 'a.png',
      mime_type: 'image/png',
      size_bytes: PNG_BYTES.length,
      width: 1,
      height: 1,
      status: 'active',
    });
    expect(body.avatar_asset.checksum_sha256).toMatch(/^[0-9a-f]{64}$/);
    const row = await new AvatarAssetRepository(t.db).findById(body.avatar_asset.id);
    expect(row).toBeDefined();
    expect(row!.storageKey).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}\.png$/);
    const filePath = path.join(tempDir, row!.storageKey);
    expect(fs.existsSync(filePath)).toBe(true);
    expect(fs.readFileSync(filePath)).toEqual(PNG_BYTES);
    // DB 只存元数据不存字节；storage_key 不暴露给客户端
    expect(JSON.stringify(body)).not.toContain(row!.storageKey);
  });

  it('POST 超过大小上限 → 413 payload_too_large（不写盘、不插行）', async () => {
    const app = await makeApp(100); // 注入小上限（2MB 候选由父进程复核）
    const big = Buffer.alloc(200, 1);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/avatar-assets',
      headers: AUTH,
      payload: { data_base64: big.toString('base64'), original_name: 'big.bin', mime_type: 'application/octet-stream' },
    });
    expect(res.statusCode).toBe(413);
    expect(res.json().error.code).toBe('payload_too_large');
    expect(fs.readdirSync(tempDir)).toHaveLength(0);
    expect(await countRows(t.pool, 'avatar_asset')).toBe(0);
  });

  it('POST 空 data_base64 / 非法 base64 / 非法 mime → 400', async () => {
    const app = await makeApp();
    const empty = await app.inject({
      method: 'POST', url: '/api/v1/avatar-assets', headers: AUTH,
      payload: { data_base64: '', mime_type: 'image/png' },
    });
    expect(empty.statusCode).toBe(400);
    const badB64 = await app.inject({
      method: 'POST', url: '/api/v1/avatar-assets', headers: AUTH,
      payload: { data_base64: '!!!not-base64!!!', mime_type: 'image/png' },
    });
    expect(badB64.statusCode).toBe(400);
    const badMime = await app.inject({
      method: 'POST', url: '/api/v1/avatar-assets', headers: AUTH,
      payload: { data_base64: b64(PNG_BYTES), mime_type: 'image' },
    });
    expect(badMime.statusCode).toBe(400);
  });

  it('8.0（8-1）：4 格式合法魔数 + 尺寸解析 → 201，width/height 填充正确', async () => {
    const app = await makeApp();
    for (const f of IMAGE_FIXTURES) {
      const res = await app.inject({
        method: 'POST', url: '/api/v1/avatar-assets', headers: AUTH,
        payload: { data_base64: b64(f.bytes), original_name: `a.${f.mimeType.split('/')[1]}`, mime_type: f.mimeType },
      });
      expect(res.statusCode).toBe(201);
      expect(res.json().avatar_asset).toMatchObject({
        mime_type: f.mimeType,
        width: f.width,
        height: f.height,
        status: 'active',
      });
    }
  });

  it('8.0（8-1）：非法魔数（非图片字节声明 image/png）→ 400 validation_error（不写盘不插行）', async () => {
    const app = await makeApp();
    const res = await app.inject({
      method: 'POST', url: '/api/v1/avatar-assets', headers: AUTH,
      payload: { data_base64: b64(Buffer.from('not an image at all')), original_name: 'a.png', mime_type: 'image/png' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('validation_error');
    expect(fs.readdirSync(tempDir)).toHaveLength(0);
    expect(await countRows(t.pool, 'avatar_asset')).toBe(0);
  });

  it('8.0（8-1）：魔数与声明不一致（PNG 字节声明 image/jpeg）→ 400 validation_error', async () => {
    const app = await makeApp();
    const res = await app.inject({
      method: 'POST', url: '/api/v1/avatar-assets', headers: AUTH,
      payload: { data_base64: b64(MIN_PNG), original_name: 'a.png', mime_type: 'image/jpeg' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('validation_error');
    expect(fs.readdirSync(tempDir)).toHaveLength(0);
    expect(await countRows(t.pool, 'avatar_asset')).toBe(0);
  });

  it('8.0（8-1）：尺寸解析失败（7.1 旧 16 字节假 PNG 头）→ 400 validation_error', async () => {
    const app = await makeApp();
    const oldFakeHeader = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    ]);
    const res = await app.inject({
      method: 'POST', url: '/api/v1/avatar-assets', headers: AUTH,
      payload: { data_base64: b64(oldFakeHeader), original_name: 'a.png', mime_type: 'image/png' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('validation_error');
  });

  it('8.0（8-1）：SVG（XML 风险）拒绝 → 400 validation_error', async () => {
    const app = await makeApp();
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    const res = await app.inject({
      method: 'POST', url: '/api/v1/avatar-assets', headers: AUTH,
      payload: { data_base64: b64(svg), original_name: 'a.svg', mime_type: 'image/svg+xml' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('validation_error');
    expect(fs.readdirSync(tempDir)).toHaveLength(0);
  });

  it('8.0（8-1）：超限 413 优先于白名单（大小上限在魔数/白名单前，7.1 语义不变）', async () => {
    const app = await makeApp(100);
    const big = Buffer.alloc(200, 0x89); // 填充非 PNG 字节，但大小检查先触发 → 仍 413
    const res = await app.inject({
      method: 'POST', url: '/api/v1/avatar-assets', headers: AUTH,
      payload: { data_base64: big.toString('base64'), original_name: 'big.png', mime_type: 'image/png' },
    });
    expect(res.statusCode).toBe(413);
    expect(res.json().error.code).toBe('payload_too_large');
  });

  it('POST checksum 去重 → 200 + 既有 id + deduped；不重复写盘 / 插行', async () => {
    const app = await makeApp();
    const first = await upload(app);
    expect(first.statusCode).toBe(201);
    const firstId = first.json().avatar_asset.id;
    const filesAfterFirst = fs.readdirSync(tempDir).length;
    const second = await upload(app); // 同字节
    expect(second.statusCode).toBe(200);
    const body = second.json();
    expect(body.deduped).toBe(true);
    expect(body.avatar_asset.id).toBe(firstId);
    expect(fs.readdirSync(tempDir)).toHaveLength(filesAfterFirst);
    expect(await countRows(t.pool, 'avatar_asset')).toBe(1);
  });

  it('GET 列表游标分页：active 元数据（不含文件字节）；next_cursor 翻页无重复', async () => {
    const app = await makeApp();
    for (let i = 0; i < 3; i += 1) {
      const buf = Buffer.concat([PNG_BYTES, Buffer.from([i])]);
      const res = await app.inject({
        method: 'POST', url: '/api/v1/avatar-assets', headers: AUTH,
        payload: { data_base64: b64(buf), original_name: `a${i}.png`, mime_type: 'image/png' },
      });
      expect(res.statusCode).toBe(201);
    }
    const page1 = await app.inject({ method: 'GET', url: '/api/v1/avatar-assets?limit=2', headers: AUTH });
    expect(page1.statusCode).toBe(200);
    const b1 = page1.json();
    expect(b1.avatar_assets).toHaveLength(2);
    expect(b1.next_cursor).toBeTruthy();
    expect(JSON.stringify(b1)).not.toContain('data_base64');
    const page2 = await app.inject({
      method: 'GET',
      url: `/api/v1/avatar-assets?limit=2&cursor=${encodeURIComponent(b1.next_cursor)}`,
      headers: AUTH,
    });
    expect(page2.statusCode).toBe(200);
    const b2 = page2.json();
    expect(b2.avatar_assets).toHaveLength(1);
    expect(b2.next_cursor).toBeNull();
    const ids = [...b1.avatar_assets.map((a: { id: string }) => a.id), ...b2.avatar_assets.map((a: { id: string }) => a.id)];
    expect(new Set(ids).size).toBe(3);
  });

  it('DELETE 未使用 → 204（status=deleted、列表不含）；再次删除 → 204 幂等；不存在 → 404', async () => {
    const app = await makeApp();
    const up = await upload(app);
    const id = up.json().avatar_asset.id;
    const del = await app.inject({ method: 'DELETE', url: `/api/v1/avatar-assets/${id}`, headers: AUTH });
    expect(del.statusCode).toBe(204);
    const row = await new AvatarAssetRepository(t.db).findById(id);
    expect(row!.status).toBe('deleted');
    const list = await app.inject({ method: 'GET', url: '/api/v1/avatar-assets', headers: AUTH });
    expect(list.json().avatar_assets).toHaveLength(0);
    const delAgain = await app.inject({ method: 'DELETE', url: `/api/v1/avatar-assets/${id}`, headers: AUTH });
    expect(delAgain.statusCode).toBe(204); // 幂等（本关选择，见报告）
    const nf = await app.inject({ method: 'DELETE', url: '/api/v1/avatar-assets/nope', headers: AUTH });
    expect(nf.statusCode).toBe(404);
  });

  it('DELETE 已使用（被 agent_avatar_state 引用）→ 409 avatar_in_use；状态保持 active', async () => {
    const app = await makeApp();
    const up = await upload(app);
    const id = up.json().avatar_asset.id;
    const actor = await new ActorRepository(t.db).create({ slug: `ag-${ulid().slice(0, 8)}`, name: 'T' });
    await new AgentAvatarStateRepository(t.db).upsertByAgent({
      agentId: actor.id,
      avatarAssetId: id,
      changedBy: 'system',
    });
    const del = await app.inject({ method: 'DELETE', url: `/api/v1/avatar-assets/${id}`, headers: AUTH });
    expect(del.statusCode).toBe(409);
    expect(del.json().error.code).toBe('avatar_in_use');
    const row = await new AvatarAssetRepository(t.db).findById(id);
    expect(row!.status).toBe('active');
  });

  it('GET /agents/:id/avatar：无状态 → null；有 → 状态 + 关联资源元数据', async () => {
    const app = await makeApp();
    const actor = await new ActorRepository(t.db).create({ slug: `ag-${ulid().slice(0, 8)}`, name: 'T' });
    const none = await app.inject({ method: 'GET', url: `/api/v1/agents/${actor.id}/avatar`, headers: AUTH });
    expect(none.statusCode).toBe(200);
    expect(none.json().avatar).toBeNull();
    const up = await upload(app);
    const assetId = up.json().avatar_asset.id;
    await new AgentAvatarStateRepository(t.db).upsertByAgent({
      agentId: actor.id,
      avatarAssetId: assetId,
      changedBy: 'ai',
      changedAt: new Date('2026-08-20T00:00:00Z'),
    });
    const res = await app.inject({ method: 'GET', url: `/api/v1/agents/${actor.id}/avatar`, headers: AUTH });
    expect(res.statusCode).toBe(200);
    const avatar = res.json().avatar;
    expect(avatar.agent_id).toBe(actor.id);
    expect(avatar.avatar_asset_id).toBe(assetId);
    expect(avatar.changed_by).toBe('ai');
    expect(avatar.changed_at).toBe('2026-08-20T00:00:00.000Z');
    expect(avatar.asset).toMatchObject({ id: assetId, mime_type: 'image/png' });
  });

  it('service.setCurrentAvatar（7.2 用）：按 agent 覆盖 state + 写 history 同事务；再次调用覆盖且 history append', async () => {
    const app = await makeApp();
    const up = await upload(app);
    const assetId = up.json().avatar_asset.id;
    const actor = await new ActorRepository(t.db).create({ slug: `ag-${ulid().slice(0, 8)}`, name: 'T' });
    const service = new AvatarService({
      tx: new TransactionManager(t.db),
      assetRepo: new AvatarAssetRepository(t.db),
      stateRepo: new AgentAvatarStateRepository(t.db),
      historyRepo: new AgentAvatarHistoryRepository(t.db),
      storage: new AvatarStorage(tempDir),
    });
    await service.setCurrentAvatar({
      agentId: actor.id,
      avatarAssetId: assetId,
      changedBy: 'ai',
      reason: 'set_my_avatar',
    });
    const state = await new AgentAvatarStateRepository(t.db).getByAgent(actor.id);
    expect(state).toMatchObject({ agentId: actor.id, avatarAssetId: assetId, changedBy: 'ai' });
    let history = await new AgentAvatarHistoryRepository(t.db).listByAgent(actor.id);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ agentId: actor.id, avatarAssetId: assetId, changedBy: 'ai', reason: 'set_my_avatar' });
    // 再次调用 → state 覆盖 + history 追加（同事务）
    await service.setCurrentAvatar({ agentId: actor.id, avatarAssetId: assetId, changedBy: 'system', reason: 'manual' });
    const state2 = await new AgentAvatarStateRepository(t.db).getByAgent(actor.id);
    expect(state2!.changedBy).toBe('system');
    history = await new AgentAvatarHistoryRepository(t.db).listByAgent(actor.id);
    expect(history).toHaveLength(2);
    const sysRow = history.find((h) => h.changedBy === 'system' && h.reason === 'manual');
    expect(sysRow).toBeDefined();
    expect(sysRow).toMatchObject({ agentId: actor.id, avatarAssetId: assetId });
  });

  it('GET /avatar-assets/:id/content：mime_type + Cache-Control + 字节回显；deleted 仍可读；文件缺失 → 404', async () => {
    const app = await makeApp();
    const up = await upload(app);
    const id = up.json().avatar_asset.id;
    const res = await app.inject({ method: 'GET', url: `/api/v1/avatar-assets/${id}/content`, headers: AUTH });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('image/png');
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.rawPayload).toEqual(PNG_BYTES);
    // 软删后内容仍可读（历史头像可显示）
    await app.inject({ method: 'DELETE', url: `/api/v1/avatar-assets/${id}`, headers: AUTH });
    const deleted = await app.inject({ method: 'GET', url: `/api/v1/avatar-assets/${id}/content`, headers: AUTH });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.rawPayload).toEqual(PNG_BYTES);
    // 文件缺失 → 404
    const row = await new AvatarAssetRepository(t.db).findById(id);
    fs.rmSync(path.join(tempDir, row!.storageKey));
    const missing = await app.inject({ method: 'GET', url: `/api/v1/avatar-assets/${id}/content`, headers: AUTH });
    expect(missing.statusCode).toBe(404);
    const nf = await app.inject({ method: 'GET', url: '/api/v1/avatar-assets/nope/content', headers: AUTH });
    expect(nf.statusCode).toBe(404);
  });

  it('Gate 7.5 本人头像：认证设置/读取/幂等移除、同步通知、审计与删除引用约束', async () => {
    const app = await makeApp();
    const accountId = await seedAccount();
    const up = await upload(app);
    const assetId = up.json().avatar_asset.id as string;
    expect((await app.inject({ method: 'GET', url: '/api/v1/me/avatar' })).statusCode).toBe(401);
    const notifier = (app as unknown as Record<symbol, unknown>)[APP_SYNC_NOTIFIER] as { currentSeq(): number };
    const before = notifier.currentSeq();
    const put = await app.inject({ method: 'PUT', url: '/api/v1/me/avatar', headers: AUTH, payload: { avatar_asset_id: assetId } });
    expect(put.statusCode).toBe(200);
    expect(put.json().avatar).toMatchObject({ avatar_asset_id: assetId, avatar_asset: { id: assetId } });
    expect(put.body).not.toContain('storage_key');
    expect(notifier.currentSeq()).toBe(before + 1);
    const repeat = await app.inject({ method: 'PUT', url: '/api/v1/me/avatar', headers: AUTH, payload: { avatar_asset_id: assetId } });
    expect(repeat.statusCode).toBe(200);
    expect(notifier.currentSeq()).toBe(before + 1);
    const blocked = await app.inject({ method: 'DELETE', url: `/api/v1/avatar-assets/${assetId}`, headers: AUTH });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error.code).toBe('avatar_in_use');
    const audits = await new AuditLogRepository(t.db).listByTarget('user_account', accountId);
    expect(audits.filter((a) => a.action === 'user.avatar_set')).toHaveLength(1);
    const remove = await app.inject({ method: 'DELETE', url: '/api/v1/me/avatar', headers: AUTH });
    expect(remove.statusCode).toBe(204);
    expect(notifier.currentSeq()).toBe(before + 2);
    const removeAgain = await app.inject({ method: 'DELETE', url: '/api/v1/me/avatar', headers: AUTH });
    expect(removeAgain.statusCode).toBe(204);
    expect(notifier.currentSeq()).toBe(before + 2);
    expect((await app.inject({ method: 'GET', url: '/api/v1/me/avatar', headers: AUTH })).json().avatar).toBeNull();
    expect((await app.inject({ method: 'DELETE', url: `/api/v1/avatar-assets/${assetId}`, headers: AUTH })).statusCode).toBe(204);
    await app.close();
  });

  it('Gate 7.5 本人头像：不存在/已删除资源拒绝且不改变现值', async () => {
    const app = await makeApp();
    await seedAccount();
    const missing = await app.inject({ method: 'PUT', url: '/api/v1/me/avatar', headers: AUTH, payload: { avatar_asset_id: 'missing' } });
    expect(missing.statusCode).toBe(404);
    const up = await upload(app);
    const assetId = up.json().avatar_asset.id as string;
    await app.inject({ method: 'DELETE', url: `/api/v1/avatar-assets/${assetId}`, headers: AUTH });
    const inactive = await app.inject({ method: 'PUT', url: '/api/v1/me/avatar', headers: AUTH, payload: { avatar_asset_id: assetId } });
    expect(inactive.statusCode).toBe(404);
    expect((await new UserAccountRepository(t.db).getPrimary())?.avatarAssetId).toBeNull();
    await app.close();
  });

  it('Gate 7.5 本人头像：并发更新保持合法引用，审计失败时事务回滚且不通知', async () => {
    const app = await makeApp();
    const accountId = await seedAccount();
    const firstId = (await upload(app, { original_name: 'first.png' })).json().avatar_asset.id as string;
    const jpeg = IMAGE_FIXTURES.find((fixture) => fixture.mimeType === 'image/jpeg')!;
    const secondId = (await upload(app, { data_base64: b64(jpeg.bytes), original_name: 'second.jpg', mime_type: jpeg.mimeType })).json().avatar_asset.id as string;
    const notifier = (app as unknown as Record<symbol, unknown>)[APP_SYNC_NOTIFIER] as { currentSeq(): number };
    const before = notifier.currentSeq();
    const results = await Promise.all([firstId, secondId].map((avatar_asset_id) => app.inject({
      method: 'PUT', url: '/api/v1/me/avatar', headers: AUTH, payload: { avatar_asset_id },
    })));
    expect(results.every((result) => result.statusCode === 200)).toBe(true);
    expect([firstId, secondId]).toContain((await new UserAccountRepository(t.db).getPrimary())?.avatarAssetId);
    expect((await new AuditLogRepository(t.db).listByTarget('user_account', accountId)).filter((a) => a.action === 'user.avatar_set')).toHaveLength(2);
    expect(notifier.currentSeq()).toBe(before + 2);

    await app.inject({ method: 'DELETE', url: '/api/v1/me/avatar', headers: AUTH });
    const beforeFailure = notifier.currentSeq();
    const auditFailure = vi.spyOn(AuditLogRepository.prototype, 'create').mockRejectedValueOnce(new Error('injected audit failure'));
    const failed = await app.inject({ method: 'PUT', url: '/api/v1/me/avatar', headers: AUTH, payload: { avatar_asset_id: firstId } });
    auditFailure.mockRestore();
    expect(failed.statusCode).toBe(500);
    expect((await new UserAccountRepository(t.db).getPrimary())?.avatarAssetId).toBeNull();
    expect(notifier.currentSeq()).toBe(beforeFailure);
    await app.close();
  });

  it('Gate 7.5 R1：本人 PUT 与 DELETE 由 avatar_asset 行锁确定性串行，提交后不产生 deleted 引用', async () => {
    let releaseSet!: () => void;
    let reportSetLocked!: () => void;
    const setMayCommit = new Promise<void>((resolve) => { releaseSet = resolve; });
    const setLocked = new Promise<void>((resolve) => { reportSetLocked = resolve; });
    let reportDeleteAttempted!: () => void;
    const deleteAttempted = new Promise<void>((resolve) => { reportDeleteAttempted = resolve; });
    let deleteLockReached = false;
    const app = await makeApp(undefined, {
      beforeAssetLock: async (operation) => { if (operation === 'soft_delete') reportDeleteAttempted(); },
      afterAssetLock: async (operation) => {
        if (operation === 'user_set') { reportSetLocked(); await setMayCommit; }
        if (operation === 'soft_delete') deleteLockReached = true;
      },
    });
    await seedAccount();
    const assetId = (await upload(app)).json().avatar_asset.id as string;
    const notifier = (app as unknown as Record<symbol, unknown>)[APP_SYNC_NOTIFIER] as { currentSeq(): number };
    const before = notifier.currentSeq();
    const setting = app.inject({ method: 'PUT', url: '/api/v1/me/avatar', headers: AUTH, payload: { avatar_asset_id: assetId } });
    await setLocked;
    const deleting = app.inject({ method: 'DELETE', url: `/api/v1/avatar-assets/${assetId}`, headers: AUTH });
    await deleteAttempted;
    expect(deleteLockReached).toBe(false);
    releaseSet();
    const [put, del] = await Promise.all([setting, deleting]);
    expect(put.statusCode).toBe(200);
    expect(del.statusCode).toBe(409);
    expect(del.json().error.code).toBe('avatar_in_use');
    expect((await new UserAccountRepository(t.db).getPrimary())?.avatarAssetId).toBe(assetId);
    expect((await new AvatarAssetRepository(t.db).findById(assetId))?.status).toBe('active');
    expect(notifier.currentSeq()).toBe(before + 1);
    await app.close();
  });

  it('Gate 7.5 R1：助手 set 与 DELETE 由同一资源锁串行；state/history 提交后只通知一次', async () => {
    let releaseSet!: () => void;
    let reportSetLocked!: () => void;
    const setMayCommit = new Promise<void>((resolve) => { releaseSet = resolve; });
    const setLocked = new Promise<void>((resolve) => { reportSetLocked = resolve; });
    let reportDeleteAttempted!: () => void;
    const deleteAttempted = new Promise<void>((resolve) => { reportDeleteAttempted = resolve; });
    let deleteLockReached = false;
    const notifier = { bump: vi.fn() };
    const service = new AvatarService({
      tx: new TransactionManager(t.db),
      assetRepo: new AvatarAssetRepository(t.db),
      stateRepo: new AgentAvatarStateRepository(t.db),
      historyRepo: new AgentAvatarHistoryRepository(t.db),
      userAccountRepo: new UserAccountRepository(t.db),
      storage: new AvatarStorage(tempDir),
      syncNotifier: notifier as never,
      testHooks: {
        beforeAssetLock: async (operation) => { if (operation === 'soft_delete') reportDeleteAttempted(); },
        afterAssetLock: async (operation) => {
          if (operation === 'agent_set') { reportSetLocked(); await setMayCommit; }
          if (operation === 'soft_delete') deleteLockReached = true;
        },
      },
    });
    const asset = await new AvatarAssetRepository(t.db).create({ storageKey: 'race.png', originalName: 'race.png', mimeType: 'image/png', sizeBytes: 1, checksumSha256: 'b'.repeat(64), status: 'active' });
    const actor = await new ActorRepository(t.db).create({ slug: `race-${ulid().slice(0, 8)}`, name: 'Race' });
    const setting = service.setCurrentAvatar({ agentId: actor.id, avatarAssetId: asset.id, changedBy: 'ai', reason: 'set_my_avatar' });
    await setLocked;
    const deleting = service.softDelete(asset.id);
    await deleteAttempted;
    expect(deleteLockReached).toBe(false);
    releaseSet();
    const [, result] = await Promise.all([setting, deleting]);
    expect(result.status).toBe('in_use');
    expect((await new AgentAvatarStateRepository(t.db).getByAgent(actor.id))?.avatarAssetId).toBe(asset.id);
    expect(await new AgentAvatarHistoryRepository(t.db).listByAgent(actor.id)).toHaveLength(1);
    expect((await new AvatarAssetRepository(t.db).findById(asset.id))?.status).toBe('active');
    expect(notifier.bump).toHaveBeenCalledTimes(1);
  });

  it('Gate 7.5 R1：软删除审计失败回滚资源状态且不发送 sync.updated', async () => {
    const app = await makeApp();
    const assetId = (await upload(app)).json().avatar_asset.id as string;
    const notifier = (app as unknown as Record<symbol, unknown>)[APP_SYNC_NOTIFIER] as { currentSeq(): number };
    const before = notifier.currentSeq();
    const auditFailure = vi.spyOn(AuditLogRepository.prototype, 'create').mockRejectedValueOnce(new Error('injected delete audit failure'));
    const failed = await app.inject({ method: 'DELETE', url: `/api/v1/avatar-assets/${assetId}`, headers: AUTH });
    auditFailure.mockRestore();
    expect(failed.statusCode).toBe(500);
    expect((await new AvatarAssetRepository(t.db).findById(assetId))?.status).toBe('active');
    expect(notifier.currentSeq()).toBe(before);
    await app.close();
  });

  it('Gate 7.5 approval：AI 头像 state/history/audit 同事务，commit 后通知一次；审计失败全回滚', async () => {
    const notifier = { bump: vi.fn() };
    const service = new AvatarService({
      tx: new TransactionManager(t.db),
      assetRepo: new AvatarAssetRepository(t.db),
      stateRepo: new AgentAvatarStateRepository(t.db),
      historyRepo: new AgentAvatarHistoryRepository(t.db),
      userAccountRepo: new UserAccountRepository(t.db),
      storage: new AvatarStorage(tempDir),
      syncNotifier: notifier as never,
      auditAgentChanges: true,
    });
    const asset = await new AvatarAssetRepository(t.db).create({ storageKey: 'approval.png', originalName: 'approval.png', mimeType: 'image/png', sizeBytes: 1, checksumSha256: 'c'.repeat(64), status: 'active' });
    const actor = await new ActorRepository(t.db).create({ slug: `approval-${ulid().slice(0, 8)}`, name: 'Approval' });
    await service.setCurrentAvatar({ agentId: actor.id, avatarAssetId: asset.id, changedBy: 'ai', reason: 'set_my_avatar' });
    expect(await new AgentAvatarStateRepository(t.db).getByAgent(actor.id)).toMatchObject({ avatarAssetId: asset.id, changedBy: 'ai' });
    expect(await new AgentAvatarHistoryRepository(t.db).listByAgent(actor.id)).toHaveLength(1);
    expect(await new AuditLogRepository(t.db).listByTarget('agent_avatar_state', actor.id)).toEqual([
      expect.objectContaining({ actor: 'ai', actorAgentId: actor.id, action: 'agent.avatar_set' }),
    ]);
    expect(notifier.bump).toHaveBeenCalledTimes(1);

    const failedActor = await new ActorRepository(t.db).create({ slug: `approval-fail-${ulid().slice(0, 8)}`, name: 'Approval fail' });
    const failure = vi.spyOn(AuditLogRepository.prototype, 'create').mockRejectedValueOnce(new Error('injected agent avatar audit failure'));
    await expect(service.setCurrentAvatar({ agentId: failedActor.id, avatarAssetId: asset.id, changedBy: 'ai', reason: 'set_my_avatar' })).rejects.toThrow('injected agent avatar audit failure');
    failure.mockRestore();
    expect(await new AgentAvatarStateRepository(t.db).getByAgent(failedActor.id)).toBeUndefined();
    expect(await new AgentAvatarHistoryRepository(t.db).listByAgent(failedActor.id)).toHaveLength(0);
    expect(await new AuditLogRepository(t.db).listByTarget('agent_avatar_state', failedActor.id)).toHaveLength(0);
    expect(notifier.bump).toHaveBeenCalledTimes(1);
  });
});
