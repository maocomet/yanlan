/**
 * 6.4 MCP Server auth Secret persistence adapter（chat_backend_test，5.7/6.3 模式镜像）：
 * create（bearer 加密 / none 无 token）/ decrypt 往返 / auth_token_ref=mcp:sk_<id> 唯一不可变 /
 * enabled=0 撤销门禁（resolveAuthTokenByRef undefined + OrThrow provider_unconfigured）/ 换 token=新建 server /
 * testConnection（fake MCP 端点：ok / error / enabled=0 fail-closed 不发连接）/ validate 400 / name 唯一 409。
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MCPServerRepository } from '../src/repository/index.js';
import { McpServerSecretService } from '../src/mcp/index.js';
import { createSecretStore, SECRET_VERSION_PREFIX, type SecretStore } from '../src/secret/index.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';
import { createMockMcpServer, type MockMcpServer } from './helpers/mcp-mock.js';

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

const KEY_B64 = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';
const FAKE_TOKEN = 'tok-6e4-fake';

runIfDb('6.4 · MCP Server auth Secret adapter（chat_backend_test）', () => {
  let t: TestDb;
  let secretStore: SecretStore;
  let mock: MockMcpServer | undefined;

  beforeAll(async () => {
    t = await createTestDb(url!);
    secretStore = createSecretStore(KEY_B64);
  });
  beforeEach(async () => {
    await t.truncateAll();
  });
  afterEach(async () => {
    if (mock !== undefined) {
      await mock.stop();
      mock = undefined;
    }
  });
  afterAll(async () => {
    await t?.pool.end();
  });

  function makeService(): McpServerSecretService {
    return new McpServerSecretService(new MCPServerRepository(t.db), secretStore, { timeoutMs: 2000 });
  }

  it('create（bearer）：encrypt → auth_token_ciphertext(BYTEA) 不透明文；auth_token_ref=mcp:sk_<id>；decrypt 往返', async () => {
    const svc = makeService();
    const s = await svc.create({ name: 'MCP-A', url: 'http://127.0.0.1:9', authType: 'bearer', authToken: FAKE_TOKEN });
    expect(s.authTokenRef).toBe(`mcp:${SECRET_VERSION_PREFIX}${s.id}`);
    expect(s.authTokenCiphertext).toBeInstanceOf(Buffer);
    expect(s.authTokenCiphertext!.toString('utf8')).not.toContain(FAKE_TOKEN);
    expect(s.status).toBe('disconnected');
    expect(s.enabled).toBe(1);
    expect(await svc.getDecryptedAuthToken(s)).toBe(FAKE_TOKEN);
    expect(await svc.resolveAuthTokenByRef(s.authTokenRef!)).toBe(FAKE_TOKEN);
  });

  it('create（none）：无 auth_token_ref / ciphertext；resolveAuthTokenByRef → undefined', async () => {
    const svc = makeService();
    const s = await svc.create({ name: 'MCP-NONE', url: 'http://127.0.0.1:9', authType: 'none' });
    expect(s.authTokenRef).toBeNull();
    expect(s.authTokenCiphertext).toBeNull();
    expect(await svc.getDecryptedAuthToken(s)).toBeUndefined();
  });

  it('enabled=0 撤销门禁：resolveAuthTokenByRef undefined + OrThrow provider_unconfigured', async () => {
    const svc = makeService();
    const s = await svc.create({ name: 'MCP-R', url: 'http://127.0.0.1:9', authType: 'bearer', authToken: FAKE_TOKEN });
    await svc.update(s.id, { enabled: false });
    expect(await svc.resolveAuthTokenByRef(s.authTokenRef!)).toBeUndefined();
    await expect(svc.resolveAuthTokenByRefOrThrow(s.authTokenRef!)).rejects.toThrow(/已禁用/);
    expect(await svc.resolveAuthTokenByRef('mcp:sk_nonexistent')).toBeUndefined();
  });

  it('换 token = 新建 server（无 updateAuthToken）；旧 ref 解析旧 token；撤销不影响新 server', async () => {
    const svc = makeService();
    const a = await svc.create({ name: 'A', url: 'http://127.0.0.1:9', authType: 'bearer', authToken: 'tok-A' });
    const b = await svc.create({ name: 'B', url: 'http://127.0.0.1:9', authType: 'bearer', authToken: 'tok-B' });
    expect(a.authTokenRef).not.toBe(b.authTokenRef);
    expect(await svc.resolveAuthTokenByRef(a.authTokenRef!)).toBe('tok-A');
    expect(await svc.resolveAuthTokenByRef(b.authTokenRef!)).toBe('tok-B');
    await svc.update(a.id, { enabled: false });
    expect(await svc.resolveAuthTokenByRef(a.authTokenRef!)).toBeUndefined();
    expect(await svc.resolveAuthTokenByRef(b.authTokenRef!)).toBe('tok-B');
  });

  it('testConnection：fake ok → connected；error → error；enabled=0 → fail-closed 不发连接', async () => {
    mock = createMockMcpServer({ expectAuth: `Bearer ${FAKE_TOKEN}` });
    await mock.start();
    const svc = makeService();
    const s = await svc.create({ name: 'MCP-T', url: mock.baseUrl, authType: 'bearer', authToken: FAKE_TOKEN });
    const ok = await svc.testConnection(s.id);
    expect(ok.result.status).toBe('connected');
    expect((await new MCPServerRepository(t.db).findById(s.id))?.status).toBe('connected');
    expect(mock.requests).toHaveLength(1);

    // error（error-rpc）→ status error
    const s2 = await svc.create({ name: 'MCP-T2', url: mock.baseUrl, authType: 'bearer', authToken: FAKE_TOKEN });
    // 临时让 mock 场景为 error-rpc：重建 mock 覆盖
    await mock.stop();
    mock = createMockMcpServer({ defaultScenario: 'error-rpc' });
    await mock.start();
    const repo = new MCPServerRepository(t.db);
    await repo.update(s2.id, { url: mock.baseUrl });
    const err = await svc.testConnection(s2.id);
    expect(err.result.status).toBe('error');

    // enabled=0 → fail-closed 不发连接
    const s3 = await svc.create({ name: 'MCP-T3', url: mock.baseUrl, authType: 'none' });
    await svc.update(s3.id, { enabled: false });
    const reqBefore = mock.requests.length;
    const disabled = await svc.testConnection(s3.id);
    expect(disabled.result.status).toBe('error');
    expect(disabled.result.detail).toContain('已禁用');
    expect(mock.requests.length).toBe(reqBefore); // 未发起连接
  });

  it('validate：url/transport 非法、bearer 缺 token、oauth 携带 token 均 fail-closed', async () => {
    const svc = makeService();
    await expect(svc.create({ name: 'x', url: 'not-a-url' })).rejects.toThrow(/url 非法/);
    await expect(svc.create({ name: 'x', url: 'http://x', transport: 'stdio' })).rejects.toThrow(/transport 仅支持/);
    await expect(svc.create({ name: 'x', url: 'http://x', authType: 'bearer' })).rejects.toThrow(/auth_token 必填/);
    await expect(svc.create({ name: 'x', url: 'http://x', authType: 'oauth', authToken: 'not-accepted' })).rejects.toThrow(/不接受 auth_token/);
    await expect(svc.create({ name: 'oauth', url: 'http://x', authType: 'oauth' })).resolves.toMatchObject({ authType: 'oauth', authTokenRef: null });
  });

  it('name 唯一 → 409 conflict', async () => {
    const svc = makeService();
    await svc.create({ name: 'DUP', url: 'http://127.0.0.1:9' });
    await expect(svc.create({ name: 'DUP', url: 'http://127.0.0.1:9' })).rejects.toThrow(/已存在/);
  });
});
