/**
 * 7.3 ExternalRuntimeConfig Secret persistence adapter（chat_backend_test，5.7/6.3/6.4 模式镜像）：
 * encrypt → BYTEA 密文不透明文 / auth_token_ref=`external:sk_<id>` 唯一不可变 / decrypt 往返 /
 * enabled=0 撤销门禁（resolveAuthTokenByRef undefined + OrThrow provider_unconfigured）/ 换 token=新建配置 /
 * listAll / testConnection（方案 A 零网络：ref 格式 + 解密 + enabled）/ validate / name 唯一 409。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ExternalRuntimeConfigRepository } from '../src/repository/index.js';
import { ExternalRuntimeSecretService, EXTERNAL_RUNTIME_REF_PREFIX } from '../src/external-runtime/index.js';
import { createSecretStore, SECRET_VERSION_PREFIX, type SecretStore } from '../src/secret/index.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

const KEY_B64 = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';
const KEY_B64_OTHER = 'ZmUyZGM5OGI3NjU0MzIxMGFmZWRjYjk4NzY1NDMyMTA=';
const FAKE_TOKEN = 'external-test-token-7b3f';

runIfDb('7.3 · ExternalRuntimeConfig Secret persistence adapter（chat_backend_test）', () => {
  let t: TestDb;
  let secretStore: SecretStore;

  beforeAll(async () => {
    t = await createTestDb(url!);
    secretStore = createSecretStore(KEY_B64);
  });
  beforeEach(async () => {
    await t.truncateAll();
  });
  afterAll(async () => {
    await t?.pool.end();
  });

  function makeService(store: SecretStore = secretStore): ExternalRuntimeSecretService {
    return new ExternalRuntimeSecretService(new ExternalRuntimeConfigRepository(t.db), store);
  }

  it('create：encrypt → auth_token_ciphertext(BYTEA) 不透明文；auth_token_ref=external:sk_<id>；decrypt 往返', async () => {
    const svc = makeService();
    const c = await svc.create({ name: 'External 主', baseUrl: 'http://127.0.0.1:9999/v1', authToken: FAKE_TOKEN });
    expect(c.authTokenRef).toBe(`${EXTERNAL_RUNTIME_REF_PREFIX}:${SECRET_VERSION_PREFIX}${c.id}`);
    expect(c.authTokenCiphertext).toBeInstanceOf(Buffer);
    expect(c.authTokenCiphertext!.toString('utf8')).not.toContain(FAKE_TOKEN);
    expect(c.status).toBe('unknown');
    expect(c.enabled).toBe(1);
    expect(c.capabilities).toEqual({});
    expect(await svc.getDecryptedAuthToken(c)).toBe(FAKE_TOKEN);
    expect(await svc.resolveAuthTokenByRef(c.authTokenRef)).toBe(FAKE_TOKEN);
  });

  it('resolveAuthTokenByRef / OrThrow：enabled=1 → token；enabled=0 → undefined / provider_unconfigured', async () => {
    const svc = makeService();
    const c = await svc.create({ name: 'T', baseUrl: 'http://127.0.0.1:9999', authToken: FAKE_TOKEN });
    expect(await svc.resolveAuthTokenByRef(c.authTokenRef)).toBe(FAKE_TOKEN);
    expect(await svc.resolveAuthTokenByRef('external:sk_nonexistent')).toBeUndefined();
    expect(await svc.resolveAuthTokenByRef('badref')).toBeUndefined();
    // 非 external 前缀 → undefined（openrouter:sk_<id> 不落到 external 配置行）
    expect(await svc.resolveAuthTokenByRef(`openrouter:sk_${c.id}`)).toBeUndefined();
    await svc.update(c.id, { enabled: false });
    expect(await svc.resolveAuthTokenByRef(c.authTokenRef)).toBeUndefined();
    await expect(svc.resolveAuthTokenByRefOrThrow(c.authTokenRef)).rejects.toThrow(/已禁用/);
  });

  it('换 token = 新建配置（无 updateAuthToken）；旧 ref 解析旧 token；撤销不影响新配置', async () => {
    const svc = makeService();
    const c1 = await svc.create({ name: 'A', baseUrl: 'http://127.0.0.1:9999', authToken: 'tok-A' });
    const c2 = await svc.create({ name: 'B', baseUrl: 'http://127.0.0.1:9999', authToken: 'tok-B' });
    expect(c1.authTokenRef).not.toBe(c2.authTokenRef);
    expect(await svc.resolveAuthTokenByRef(c1.authTokenRef)).toBe('tok-A');
    expect(await svc.resolveAuthTokenByRef(c2.authTokenRef)).toBe('tok-B');
    await svc.update(c1.id, { enabled: false });
    expect(await svc.resolveAuthTokenByRef(c1.authTokenRef)).toBeUndefined();
    expect(await svc.resolveAuthTokenByRef(c2.authTokenRef)).toBe('tok-B');
    // 历史保留（软撤销，不物理删除）
    expect(await new ExternalRuntimeConfigRepository(t.db).findById(c1.id)).toBeDefined();
  });

  it('listAll：name 升序全量', async () => {
    const svc = makeService();
    await svc.create({ name: 'B', baseUrl: 'http://x', authToken: 'k' });
    await svc.create({ name: 'A', baseUrl: 'http://x', authToken: 'k' });
    expect((await svc.listAll()).map((r) => r.name)).toEqual(['A', 'B']);
  });

  it('testConnection（方案 A，零网络）：全通过 → ok；ref 错 / 禁用 / 解密失败 → error', async () => {
    const repo = new ExternalRuntimeConfigRepository(t.db);
    const svc = makeService();
    const c = await svc.create({ name: 'T', baseUrl: 'http://127.0.0.1:9', authToken: FAKE_TOKEN });
    expect((await svc.testConnection(c.id)).result.status).toBe('ok');
    expect((await repo.findById(c.id))?.status).toBe('ok');

    // 禁用 → error
    const c2 = await svc.create({ name: 'T2', baseUrl: 'http://127.0.0.1:9', authToken: FAKE_TOKEN });
    await svc.update(c2.id, { enabled: false });
    expect((await svc.testConnection(c2.id)).result.status).toBe('error');

    // 非法 ref（格式不符）→ error
    const c3 = await svc.create({ name: 'T3', baseUrl: 'http://127.0.0.1:9', authToken: FAKE_TOKEN });
    await repo.update(c3.id, { authTokenRef: 'external:badref' });
    expect((await svc.testConnection(c3.id)).result.status).toBe('error');

    // 解密失败（用不同主密钥的服务测同一行）→ error
    const svcOther = makeService(createSecretStore(KEY_B64_OTHER));
    expect((await svcOther.testConnection(c.id)).result.status).toBe('error');
  });

  it('validate：name 空 / base_url 非 http(s) / auth_token 空 → 400 validation_error', async () => {
    const svc = makeService();
    await expect(svc.create({ name: ' ', baseUrl: 'http://x', authToken: 'k' })).rejects.toThrow(/name/);
    await expect(svc.create({ name: 'x', baseUrl: 'not-a-url', authToken: 'k' })).rejects.toThrow(/base_url 非法/);
    await expect(svc.create({ name: 'x', baseUrl: 'ftp://x', authToken: 'k' })).rejects.toThrow(/base_url 非法/);
    await expect(svc.create({ name: 'x', baseUrl: 'http://x', authToken: '  ' })).rejects.toThrow(/auth_token/);
  });

  it('update：name / base_url / capabilities / status / enabled 可改；不含 auth_token', async () => {
    const svc = makeService();
    const c = await svc.create({ name: 'U', baseUrl: 'http://127.0.0.1:9', authToken: FAKE_TOKEN });
    const updated = await svc.update(c.id, {
      name: 'U2',
      baseUrl: 'http://127.0.0.1:8/v1',
      capabilities: { streaming: true },
      status: 'ok',
      enabled: false,
    });
    expect(updated!.name).toBe('U2');
    expect(updated!.baseUrl).toBe('http://127.0.0.1:8/v1');
    expect(updated!.capabilities).toEqual({ streaming: true });
    expect(updated!.status).toBe('ok');
    expect(updated!.enabled).toBe(0);
    // 密文未动（Secret version 不可变）
    expect(updated!.authTokenCiphertext!.toString('utf8')).toBe(c.authTokenCiphertext!.toString('utf8'));
    await expect(svc.update(c.id, { baseUrl: 'bad' })).rejects.toThrow(/base_url 非法/);
  });

  it('name 唯一 → 409 conflict', async () => {
    const svc = makeService();
    await svc.create({ name: 'DUP', baseUrl: 'http://x', authToken: 'k' });
    await expect(svc.create({ name: 'DUP', baseUrl: 'http://x', authToken: 'k' })).rejects.toThrow(/已存在/);
  });
});
