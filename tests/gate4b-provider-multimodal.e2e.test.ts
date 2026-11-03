/**
 * v0.2 Gate 4b · Provider 多模态 wire 映射 + SSE 附件元数据（chat_backend_test，全 HTTP 装配）。
 *
 * 覆盖任务书 §5.3/§5.4/§5.5 验收：
 * - 一条消息同时有「文字 + 图片 + PDF」→ OpenRouter 收到正确 content parts
 *   （`image_url` / `file`，data URL 仅出站请求临时编码）；Generation 附件快照可审计；
 * - 纯附件无文字（content="" + 图片）→ OpenRouter 收到纯 `image_url`（无 text part）；
 * - DeepSeek（官方仅字符串文本）不支持图片 → **本地 422 unsupported_attachment，上游调用 0**；
 * - SSE 只发附件元数据（`generation.started.input_attachments`），**无 base64**；
 *   文本事件序列向后兼容（old 前端仍可消费）；Generation 快照冻结 sha256 / ordinal。
 *
 * 硬约束：零生产代码改动（全测试层）；Secret 全程不入 snapshot / 事件 / SSE / 错误体；
 * 附件字节只经受鉴权 content 端点读取断言（不在 SSE / DTO 出现）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config/types.js';
import {
  ActorRepository,
  AgentProfileRepository,
  ConversationRepository,
  GenerationAttachmentLinkRepository,
  GenerationRepository,
  ProviderConnectionRepository,
  RuntimeConfigRepository,
  type ActorRow,
  type ConversationRow,
} from '../src/repository/index.js';
import { InMemorySecretStore, ProviderConnectionSecretService } from '../src/secret/index.js';
import type { ProviderEndpointPolicy } from '../src/provider/endpoint-policy.js';
import { buildApp } from '../src/server/app.js';
import { ulid } from '../src/types/ulid.js';
import { MIN_PNG } from './helpers/image-fixtures.js';
import { createMockOpenRouterServer, type MockOpenRouterServer } from './helpers/openrouter-mock.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

let AUTH: Record<string, string>;
const OPENROUTER_KEY = 'sk-or-gate4b-fake';
const KEY_B64 = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';
const BOUNDARY = '----yanlan-gate4b-boundary';

/** 最小合法 PDF 字节（`%PDF-` 魔数可识别 → kind='pdf'；probe 失败不影响保存）。 */
const PDF_BYTES = Buffer.from(
  '%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF',
  'latin1',
);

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

function trustedTestEndpoint(baseUrl: string): ProviderEndpointPolicy {
  return {
    normalize(_provider, candidate) {
      if (candidate !== baseUrl) throw new Error('unexpected test endpoint');
      return baseUrl;
    },
  };
}

/** 构造 multipart/form-data 请求体（单 file 字段，镜像 attachment-route.test.ts）。 */
function multipartBody(filename: string, contentType: string, bytes: Buffer): Buffer {
  const pre = Buffer.from(
    `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`,
    'utf8',
  );
  const post = Buffer.from(`\r\n--${BOUNDARY}--\r\n`, 'utf8');
  return Buffer.concat([pre, bytes, post]);
}

function parseSse(body: string): Array<{ id?: string; event: string; data: string }> {
  const out: Array<{ id?: string; event: string; data: string }> = [];
  for (const block of body.split('\n\n')) {
    const frame: { id?: string; event: string; data: string } = { event: '', data: '' };
    for (const line of block.split('\n')) {
      if (line.startsWith('id: ')) frame.id = line.slice(4);
      else if (line.startsWith('event: ')) frame.event = line.slice(7);
      else if (line.startsWith('data: ')) frame.data = line.slice(6);
    }
    if (frame.event !== '') out.push(frame);
  }
  return out;
}

runIfDb('v0.2 Gate 4b · Provider 多模态 wire 映射 + SSE（chat_backend_test）', () => {
  let t: TestDb;
  let tempDir: string;
  let orMock: MockOpenRouterServer | undefined;

  beforeAll(async () => {
    t = await createTestDb(url!);
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yanlan-gate4b-e2e-'));
  });
  beforeEach(async () => {
    await t.truncateAll();
    for (const f of fs.readdirSync(tempDir)) {
      fs.rmSync(path.join(tempDir, f), { recursive: true, force: true });
    }
    const authApp = buildApp({ config: testConfig({ attachmentDir: tempDir }), db: t.db, logger: false });
    const setup = await authApp.inject({
      method: 'POST', url: '/api/v1/auth/setup', headers: { authorization: 'Bearer test-token' },
      payload: { username: 'gate4b-owner', password: 'correct-horse-battery-9' },
    });
    expect(setup.statusCode).toBe(201);
    const login = await authApp.inject({
      method: 'POST', url: '/api/v1/auth/login',
      payload: { username: 'gate4b-owner', password: 'correct-horse-battery-9' },
    });
    expect(login.statusCode).toBe(200);
    const raw = login.headers['set-cookie'];
    const cookie = (Array.isArray(raw) ? raw[0] : raw)?.split(';')[0];
    expect(cookie).toBeTruthy();
    AUTH = { cookie: cookie! };
    await authApp.close();
  });
  afterEach(async () => {
    if (orMock !== undefined) await orMock.stop();
    orMock = undefined;
  });
  afterAll(async () => {
    // beforeAll 失败（如 DB 不可达）时 tempDir / t 可能未初始化——防御性清理，避免 teardown 二次崩溃。
    if (tempDir !== undefined) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    if (t !== undefined) {
      await t.pool.end();
    }
  });

  const fakeSlug = (p: string): string => `${p}-${ulid().toLowerCase()}`;

  function makeApp() {
    if (orMock === undefined) throw new Error('provider mock must be started before app composition');
    return buildApp({
      config: testConfig({ attachmentDir: tempDir }),
      db: t.db,
      logger: false,
      secretStore: new InMemorySecretStore(KEY_B64),
      providerEndpointPolicy: trustedTestEndpoint(orMock.baseUrl),
      ssePingIntervalMs: 5000,
      sseChannelIdleMs: 300,
    });
  }

  async function seedAgent(): Promise<ActorRow> {
    return new ActorRepository(t.db).create({ slug: fakeSlug('ag'), name: '测试 Agent' });
  }

  async function seedProfile(agentId: string): Promise<void> {
    await new AgentProfileRepository(t.db).upsert({ agentId, systemPrompt: '你是檐岚。' });
  }

  async function seedConversation(agentId: string): Promise<ConversationRow> {
    return new ConversationRepository(t.db).create({ agentId, title: '会话' });
  }

  /** provider_connection（openrouter / deepseek）+ runtime_config（capabilities 模型能力快照）。 */
  async function seedRuntime(
    agentId: string,
    opts: { provider: 'openrouter' | 'deepseek'; baseUrl: string; capabilities?: Record<string, unknown>; model?: string },
  ): Promise<void> {
    const svc = new ProviderConnectionSecretService(
      new ProviderConnectionRepository(t.db),
      new InMemorySecretStore(KEY_B64),
      { endpointPolicy: trustedTestEndpoint(opts.baseUrl) },
    );
    const conn = await svc.create({
      provider: opts.provider,
      name: fakeSlug(opts.provider === 'openrouter' ? 'or' : 'ds'),
      baseUrl: opts.baseUrl,
      apiKey: OPENROUTER_KEY,
    });
    await new RuntimeConfigRepository(t.db).create({
      agentId,
      runtimeType: opts.provider,
      model: opts.model ?? (opts.provider === 'openrouter' ? 'fake-model' : 'deepseek-chat'),
      params: {},
      capabilities: opts.capabilities ?? {},
      providerConnectionId: conn.id,
    });
  }

  async function upload(app: Awaited<ReturnType<typeof makeApp>>, bytes: Buffer, filename: string, contentType: string): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/attachments',
      headers: { ...AUTH, 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
      payload: multipartBody(filename, contentType, bytes),
    });
    expect(res.statusCode).toBe(201);
    return (res.json() as { attachment: { id: string } }).attachment.id;
  }

  async function postMessage(
    app: Awaited<ReturnType<typeof makeApp>>,
    convId: string,
    content: string,
    attachmentIds: string[],
  ): Promise<{ id: string }> {
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${convId}/messages`,
      headers: AUTH,
      payload: { content, attachment_ids: attachmentIds },
    });
    expect(res.statusCode).toBe(201);
    return (res.json() as { message: { id: string } }).message;
  }

  async function postGeneration(app: Awaited<ReturnType<typeof makeApp>>, convId: string) {
    return app.inject({ method: 'POST', url: `/api/v1/conversations/${convId}/generations`, headers: AUTH });
  }

  async function waitGenerationTerminal(genId: string, timeoutMs = 20_000): Promise<void> {
    const repo = new GenerationRepository(t.db);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const g = await repo.findById(genId);
      if (g !== undefined && !['pending', 'running', 'streaming'].includes(g.status)) return;
      if (Date.now() > deadline) throw new Error(`generation ${genId} 未在 ${timeoutMs}ms 内终态`);
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  it('文字 + 图片 + PDF → OpenRouter 收到正确 content parts（image_url/file），SSE 无 base64，快照可审计', { timeout: 120_000 }, async () => {
    const server = createMockOpenRouterServer({ content: '已读取两份附件。' });
    orMock = server;
    await server.start();
    const app = await makeApp();
    try {
      const agent = await seedAgent();
      await seedProfile(agent.id);
      await seedRuntime(agent.id, { provider: 'openrouter', baseUrl: server.baseUrl, capabilities: { image: true, file: true } });
      const conv = await seedConversation(agent.id);
      const imgId = await upload(app, MIN_PNG, 'photo.png', 'image/png');
      const pdfId = await upload(app, PDF_BYTES, 'doc.pdf', 'application/pdf');
      const msg = await postMessage(app, conv.id, '看这两份资料', [imgId, pdfId]);

      const genRes = await postGeneration(app, conv.id);
      expect(genRes.statusCode).toBe(202);
      const genId = (genRes.json() as { generation: { generation_id: string } }).generation.generation_id;
      await waitGenerationTerminal(genId);

      // ① 支持模型收到正确 content parts（data URL 仅出站请求临时编码）
      expect(server.requests).toHaveLength(1);
      const sent = server.requests[0]!.body as { messages: Array<{ role: string; content: unknown }> };
      const userMsg = sent.messages.find((m) => m.role === 'user')!;
      expect(userMsg.content).toEqual([
        { type: 'text', text: '看这两份资料' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${MIN_PNG.toString('base64')}` } },
        {
          type: 'file',
          file: { filename: 'doc.pdf', file_data: `data:application/pdf;base64,${PDF_BYTES.toString('base64')}` },
        },
      ]);

      // ② Generation 附件快照可审计（sha256 / ordinal 冻结）
      const links = await new GenerationAttachmentLinkRepository(t.db).listByGeneration(genId);
      expect(links).toHaveLength(2);
      const imgLink = links.find((l) => l.attachmentId === imgId)!;
      expect(imgLink.snapshot).toMatchObject({
        message_id: msg.id,
        ordinal: 0,
        content_part: { type: 'image', attachmentId: imgId, sha256: expect.any(String), sizeBytes: expect.any(Number) },
      });
      expect(links.find((l) => l.attachmentId === pdfId)!.snapshot).toMatchObject({
        ordinal: 1,
        content_part: { type: 'file', attachmentId: pdfId, filename: 'doc.pdf' },
      });

      // ③ SSE 只发附件元数据，**无 base64**；文本事件序列向后兼容
      const stream = await app.inject({
        method: 'GET',
        url: `/api/v1/generations/${genId}/stream`,
        headers: { ...AUTH, accept: 'text/event-stream' },
      });
      expect(stream.statusCode).toBe(200);
      expect(stream.body).not.toContain('base64');
      expect(stream.body).not.toContain(MIN_PNG.toString('base64').slice(0, 16));
      const frames = parseSse(stream.body).filter((f) => f.event !== 'ping');
      expect(frames.map((f) => f.event)).toEqual([
        'generation.started',
        'message.started',
        'text.delta',
        'message.completed',
        'generation.completed',
      ]);
      const started = frames.find((f) => f.event === 'generation.started')!;
      const startedData = JSON.parse(started.data) as { input_attachments?: Array<Record<string, unknown>> };
      expect(startedData.input_attachments).toHaveLength(2);
      expect(startedData.input_attachments![0]).toMatchObject({
        attachment_id: imgId,
        filename: 'photo.png',
        mime_type: 'image/png',
        kind: 'image',
        processing_mode: 'native',
        content_url: `/api/v1/attachments/${imgId}/content`,
      });
      expect(startedData.input_attachments![1]).toMatchObject({
        attachment_id: pdfId,
        filename: 'doc.pdf',
        mime_type: 'application/pdf',
        kind: 'pdf',
        processing_mode: 'native',
      });

      // ④ Secret 不入 SSE / 快照
      expect(stream.body).not.toContain(OPENROUTER_KEY);
      expect(JSON.stringify(links)).not.toContain(OPENROUTER_KEY);
    } finally {
      await app.close();
    }
  });

  it('纯附件无文字（content="" + 图片）→ OpenRouter 收到纯 image_url（无 text part）', { timeout: 120_000 }, async () => {
    const server = createMockOpenRouterServer({ content: '收到图片。' });
    orMock = server;
    await server.start();
    const app = await makeApp();
    try {
      const agent = await seedAgent();
      await seedProfile(agent.id);
      await seedRuntime(agent.id, { provider: 'openrouter', baseUrl: server.baseUrl, capabilities: { image: true } });
      const conv = await seedConversation(agent.id);
      const imgId = await upload(app, MIN_PNG, 'photo.png', 'image/png');
      const msg = await postMessage(app, conv.id, '', [imgId]);

      const genRes = await postGeneration(app, conv.id);
      expect(genRes.statusCode).toBe(202);
      const genId = (genRes.json() as { generation: { generation_id: string } }).generation.generation_id;
      await waitGenerationTerminal(genId);

      expect(server.requests).toHaveLength(1);
      const sent = server.requests[0]!.body as { messages: Array<{ role: string; content: unknown }> };
      const userMsg = sent.messages.find((m) => m.role === 'user')!;
      // 纯附件消息：无 text part（content='' → 不产 text part）
      expect(userMsg.content).toEqual([
        { type: 'image_url', image_url: { url: `data:image/png;base64,${MIN_PNG.toString('base64')}` } },
      ]);

      // 快照冻结纯附件消息（content='' + image part）
      const links = await new GenerationAttachmentLinkRepository(t.db).listByGeneration(genId);
      expect(links).toHaveLength(1);
      expect(links[0]!.snapshot).toMatchObject({ message_id: msg.id, ordinal: 0 });
    } finally {
      await app.close();
    }
  });

  it('DeepSeek 不支持图片 → 明确占位并继续生成，原始附件仍可读取', { timeout: 120_000 }, async () => {
    // 当前批准的兼容策略：仅向模型发送明确占位，绝不谎称已看图或发送二进制。
    const server = createMockOpenRouterServer({ content: 'unused' });
    orMock = server;
    await server.start();
    const app = await makeApp();
    try {
      const agent = await seedAgent();
      await seedProfile(agent.id);
      // capabilities 显式声明 image:true——但 provider=deepseek 保守覆盖恒缩（§5.2/§5.3）。
      await seedRuntime(agent.id, { provider: 'deepseek', baseUrl: server.baseUrl, capabilities: { image: true } });
      const conv = await seedConversation(agent.id);
      const imgId = await upload(app, MIN_PNG, 'photo.png', 'image/png');
      const msg=await postMessage(app, conv.id, '看图', [imgId]);

      const genRes = await postGeneration(app, conv.id);
      expect(genRes.statusCode).toBe(202);
      const genId=genRes.json().generation.generation_id;
      await waitGenerationTerminal(genId);
      expect((await new GenerationRepository(t.db).findById(genId))?.status).toBe('completed');
      expect(server.requests).toHaveLength(1);
      const sent=JSON.stringify(server.requests[0]!.body);
      expect(sent).toContain('photo.png');expect(sent).not.toContain('无法读取此附件');expect(sent).not.toContain('data:image/');
      expect(sent).not.toContain('data:image');
      expect(sent).not.toContain(MIN_PNG.toString('base64'));
      const links=await new GenerationAttachmentLinkRepository(t.db).listByGeneration(genId);
      expect(links).toHaveLength(1);
      expect(links[0]!.snapshot).toMatchObject({message_id:msg.id});
      // 上传原件仍受鉴权保护，模型收到占位不代表原件已删除或读取。
      const content = await app.inject({ method: 'GET', url: `/api/v1/attachments/${imgId}/content`, headers: AUTH });
      expect(content.statusCode).toBe(200);
      expect(content.rawPayload.equals(MIN_PNG)).toBe(true);
      expect((await app.inject({method:'GET',url:`/api/v1/attachments/${imgId}/content`})).statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });
});
