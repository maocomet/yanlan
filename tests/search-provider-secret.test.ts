/**
 * 6.3 SearchProviderConfig Secret persistence adapter（chat_backend_test，5.7 provider_connection 模式镜像）：
 * encrypt → BYTEA 密文不透明文 / key_ref=`tavily:sk_<id>` 唯一不可变 / decrypt 往返 /
 * enabled=0 撤销门禁（resolveApiKeyByRef undefined + OrThrow provider_unconfigured）/ 换 Key=新建配置 /
 * listEnabledFirst 确定性首个 / testConnection 方案 A（ref 格式 + 解密 + enabled，零真实搜索）。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SearchProviderConfigRepository } from '../src/repository/index.js';
import { SearchProviderSecretService } from '../src/search/index.js';
import { createSecretStore, SECRET_VERSION_PREFIX, type SecretStore } from '../src/secret/index.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

const KEY_B64 = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';
const KEY_B64_OTHER = 'ZmUyZGM5OGI3NjU0MzIxMGFmZWRjYjk4NzY1NDMyMTA=';
const FAKE_KEY = 'tvly-test-1234567890abcdef';

runIfDb('6.3 · SearchProviderConfig Secret persistence adapter（chat_backend_test）', () => {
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

  function makeService(store: SecretStore = secretStore): SearchProviderSecretService {
    return new SearchProviderSecretService(new SearchProviderConfigRepository(t.db), store);
  }

  it('create：encrypt → api_key_ciphertext(BYTEA) 不透明文；key_ref=tavily:sk_<id>；decrypt 往返', async () => {
    const svc = makeService();
    const c = await svc.create({ provider: 'tavily', name: 'Tavily 主', apiKey: FAKE_KEY, defaultMaxResults: 5 });
    expect(c.apiKeyRef).toBe(`tavily:${SECRET_VERSION_PREFIX}${c.id}`);
    expect(c.apiKeyCiphertext).toBeInstanceOf(Buffer);
    expect(c.apiKeyCiphertext!.toString('utf8')).not.toContain(FAKE_KEY);
    expect(c.status).toBe('untested');
    expect(c.enabled).toBe(1);
    expect(c.defaultMaxResults).toBe(5);
    expect(await svc.getDecryptedApiKey(c)).toBe(FAKE_KEY);
  });

  it('resolveApiKeyByRef / OrThrow：enabled=1 → Key；enabled=0 → undefined / provider_unconfigured', async () => {
    const svc = makeService();
    const c = await svc.create({ provider: 'tavily', name: 'T', apiKey: FAKE_KEY });
    expect(await svc.resolveApiKeyByRef(c.apiKeyRef)).toBe(FAKE_KEY);
    expect(await svc.resolveApiKeyByRef('tavily:sk_nonexistent')).toBeUndefined();
    expect(await svc.resolveApiKeyByRef('badref')).toBeUndefined();
    await svc.update(c.id, { enabled: false });
    expect(await svc.resolveApiKeyByRef(c.apiKeyRef)).toBeUndefined();
    await expect(svc.resolveApiKeyByRefOrThrow(c.apiKeyRef)).rejects.toThrow(/已禁用/);
  });

  it('换 Key = 新建配置（无 updateApiKey）；旧 ref 解析旧 Key；撤销不影响新配置', async () => {
    const svc = makeService();
    const c1 = await svc.create({ provider: 'tavily', name: 'A', apiKey: 'tvly-key-A' });
    const c2 = await svc.create({ provider: 'tavily', name: 'B', apiKey: 'tvly-key-B' });
    expect(c1.apiKeyRef).not.toBe(c2.apiKeyRef);
    expect(await svc.resolveApiKeyByRef(c1.apiKeyRef)).toBe('tvly-key-A');
    expect(await svc.resolveApiKeyByRef(c2.apiKeyRef)).toBe('tvly-key-B');
    await svc.update(c1.id, { enabled: false });
    expect(await svc.resolveApiKeyByRef(c1.apiKeyRef)).toBeUndefined();
    expect(await svc.resolveApiKeyByRef(c2.apiKeyRef)).toBe('tvly-key-B');
    // 历史保留（软撤销，不物理删除）
    expect(await new SearchProviderConfigRepository(t.db).findById(c1.id)).toBeDefined();
  });

  it('listEnabledFirst：确定性首个（name 升序）；disabled 不进', async () => {
    const svc = makeService();
    const a = await svc.create({ provider: 'tavily', name: 'A', apiKey: 'k' });
    const b = await svc.create({ provider: 'tavily', name: 'B', apiKey: 'k' });
    await svc.update(b.id, { enabled: false });
    expect((await svc.listEnabledFirst())?.id).toBe(a.id);
    expect((await svc.listEnabled()).map((r) => r.id)).toEqual([a.id]);
  });

  it('testConnection（方案 A，零真实搜索）：全通过 → ok；ref 错 / 禁用 / 解密失败 → error', async () => {
    const repo = new SearchProviderConfigRepository(t.db);
    const svc = makeService();
    const c = await svc.create({ provider: 'tavily', name: 'T', apiKey: FAKE_KEY });
    expect((await svc.testConnection(c.id)).result.status).toBe('ok');
    expect((await repo.findById(c.id))?.status).toBe('ok');

    // 禁用 → error
    const c2 = await svc.create({ provider: 'tavily', name: 'T2', apiKey: FAKE_KEY });
    await svc.update(c2.id, { enabled: false });
    expect((await svc.testConnection(c2.id)).result.status).toBe('error');

    // 非法 ref（格式不符）→ error
    const c3 = await svc.create({ provider: 'tavily', name: 'T3', apiKey: FAKE_KEY });
    await repo.update(c3.id, { apiKeyRef: 'tavily:badref' });
    expect((await svc.testConnection(c3.id)).result.status).toBe('error');

    // 解密失败（用不同主密钥的服务测同一行）→ error
    const svcOther = makeService(createSecretStore(KEY_B64_OTHER));
    expect((await svcOther.testConnection(c.id)).result.status).toBe('error');
  });

  it('validate：provider 非 tavily / api_key 空 / name 空 → 400 validation_error', async () => {
    const svc = makeService();
    await expect(svc.create({ provider: 'openrouter' as never, name: 'x', apiKey: 'k' })).rejects.toThrow(/unsupported/);
    await expect(svc.create({ provider: 'tavily', name: 'x', apiKey: '  ' })).rejects.toThrow(/api_key/);
    await expect(svc.create({ provider: 'tavily', name: ' ', apiKey: 'k' })).rejects.toThrow(/name/);
  });
});
