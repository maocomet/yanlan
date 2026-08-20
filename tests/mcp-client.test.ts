/**
 * 6.4 MCP initialize 最小客户端契约测试（fake MCP 端点，本地 HTTP；不依赖真实 MCP server / token / DB）。
 * 覆盖：ok JSON / ok SSE / error-rpc / 401 / timeout / Bearer 头 / 无 token 无 Authorization / signal 已 aborted。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { McpClientService, McpError, mcpInitialize } from '../src/mcp/index.js';
import { createMockMcpServer, type MockMcpServer } from './helpers/mcp-mock.js';

const TOKEN = 'tok-6e4-secret';

describe('6.4 · MCP initialize 客户端（fake 端点）', () => {
  let mock: MockMcpServer | undefined;

  afterEach(async () => {
    if (mock !== undefined) {
      await mock.stop();
      mock = undefined;
    }
  });

  async function startMock(opts: Parameters<typeof createMockMcpServer>[0] = {}): Promise<MockMcpServer> {
    mock = createMockMcpServer(opts);
    await mock.start();
    return mock;
  }

  it('ok（application/json）：返回 result + MCP 协议头 + Bearer 头（token 只进请求头）', async () => {
    const m = await startMock({ expectAuth: `Bearer ${TOKEN}` });
    const result = await mcpInitialize({ url: m.baseUrl, authToken: TOKEN });
    expect(result.serverInfo).toMatchObject({ name: 'fake-mcp' });
    expect(result.protocolVersion).toBe('2025-03-26');
    const req = m.requests[0];
    expect(req.headers['mcp-protocol-version']).toBe('2025-03-26');
    expect(req.headers.accept).toBe('application/json, text/event-stream');
    expect(req.headers['content-type']).toBe('application/json');
    expect(req.headers.authorization).toBe(`Bearer ${TOKEN}`);
    const body = req.body as { jsonrpc: string; method: string; params: { protocolVersion: string } };
    expect(body.jsonrpc).toBe('2.0');
    expect(body.method).toBe('initialize');
    expect(body.params.protocolVersion).toBe('2025-03-26');
  });

  it('ok（text/event-stream）：兼容 SSE data 帧', async () => {
    const m = await startMock({ defaultScenario: 'ok-sse' });
    const result = await mcpInitialize({ url: m.baseUrl });
    expect(result.serverInfo?.name).toBe('fake-mcp');
  });

  it('无 token → 无 Authorization 头', async () => {
    const m = await startMock();
    await mcpInitialize({ url: m.baseUrl });
    expect(m.requests[0].headers.authorization).toBeUndefined();
  });

  it('error-rpc（JSON-RPC error）→ McpError', async () => {
    const m = await startMock({ defaultScenario: 'error-rpc' });
    await expect(mcpInitialize({ url: m.baseUrl })).rejects.toMatchObject({
      name: 'McpError',
      kind: 'mcp_error',
    });
  });

  it('HTTP 401 → McpError（不泄漏 token）', async () => {
    const m = await startMock({ defaultScenario: 'error-http' });
    const e = await mcpInitialize({ url: m.baseUrl, authToken: TOKEN }).catch((x) => x);
    expect(e).toBeInstanceOf(McpError);
    expect(String(e.message)).not.toContain(TOKEN);
  });

  it('超时 → McpError timeout（不等过久）', async () => {
    const m = await startMock({ defaultScenario: 'timeout', delayMs: 2000 });
    const started = Date.now();
    await expect(mcpInitialize({ url: m.baseUrl, timeoutMs: 300 })).rejects.toMatchObject({ kind: 'timeout' });
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it('signal 已 aborted → 立即失败（不等超时）', async () => {
    const m = await startMock({ defaultScenario: 'timeout', delayMs: 2000 });
    const ac = new AbortController();
    ac.abort();
    const started = Date.now();
    await expect(mcpInitialize({ url: m.baseUrl, signal: ac.signal, timeoutMs: 5000 })).rejects.toBeInstanceOf(McpError);
    expect(Date.now() - started).toBeLessThan(1500);
  });
});

describe('6.5 · McpClientService（tools/list / tools/call / session / 404 重试）', () => {
  let mock: MockMcpServer | undefined;

  afterEach(async () => {
    if (mock !== undefined) {
      await mock.stop();
      mock = undefined;
    }
  });

  async function startMock(opts: Parameters<typeof createMockMcpServer>[0] = {}): Promise<MockMcpServer> {
    mock = createMockMcpServer(opts);
    await mock.start();
    return mock;
  }

  function methods(): string[] {
    return (mock?.requests ?? []).map((r) => (r.body as { method?: string }).method ?? '?');
  }

  it('listTools 单页：归一化工具 + MCP 协议头 + Bearer 头 + 先 initialize 再 tools/list', async () => {
    const m = await startMock({ expectAuth: 'Bearer tok' });
    const client = new McpClientService();
    const tools = await client.listTools({ id: 's1', url: m.baseUrl }, 'tok');
    expect(tools.map((t) => t.name)).toEqual(['t_alpha', 't_beta']);
    const listReq = m.requests.find((r) => (r.body as { method?: string }).method === 'tools/list')!;
    expect(listReq.headers['mcp-protocol-version']).toBe('2025-03-26');
    expect(listReq.headers.accept).toBe('application/json, text/event-stream');
    expect(listReq.headers.authorization).toBe('Bearer tok');
    expect((listReq.body as { method?: string }).method).toBe('tools/list');
    expect(methods()).toEqual(['initialize', 'tools/list']);
  });

  it('listTools 多页 cursor：循环读取 nextCursor 直至结束（不接受只读第一页）', async () => {
    const m = await startMock({
      toolsPages: [
        { tools: [{ name: 'a' }, { name: 'b' }], nextCursor: '1' },
        { tools: [{ name: 'c' }] },
      ],
    });
    const tools = await new McpClientService().listTools({ id: 's1', url: m.baseUrl }, undefined);
    expect(tools.map((t) => t.name)).toEqual(['a', 'b', 'c']);
    const lists = m.requests.filter((r) => (r.body as { method?: string }).method === 'tools/list');
    expect(lists).toHaveLength(2);
    expect((lists[1].body as { params?: { cursor?: string } }).params?.cursor).toBe('1');
  });

  it('listTools 最大页数防护（确认 9）', async () => {
    const m = await startMock({
      toolsPages: [
        { tools: [{ name: 'a' }], nextCursor: '1' },
        { tools: [{ name: 'b' }], nextCursor: '2' },
        { tools: [{ name: 'c' }] },
      ],
    });
    await expect(new McpClientService({ maxPages: 2 }).listTools({ id: 's1', url: m.baseUrl }, undefined)).rejects.toMatchObject(
      { kind: 'invalid_response' },
    );
  });

  it('listTools 最大工具数防护（确认 9）', async () => {
    const m = await startMock({ toolsPages: [{ tools: [{ name: 'a' }, { name: 'b' }, { name: 'c' }, { name: 'd' }] }] });
    await expect(new McpClientService({ maxTools: 3 }).listTools({ id: 's1', url: m.baseUrl }, undefined)).rejects.toMatchObject({
      kind: 'invalid_response',
    });
  });

  it('listTools 重复 cursor 防护（确认 9，防死循环）', async () => {
    const m = await startMock({ toolsPages: [{ tools: [{ name: 'a' }], nextCursor: '0' }] });
    await expect(new McpClientService().listTools({ id: 's1', url: m.baseUrl }, undefined)).rejects.toMatchObject({
      kind: 'invalid_response',
    });
  });

  it('listTools nextCursor 非字符串 → invalid_response', async () => {
    const m = await startMock({ toolsNextCursorOverride: 123 });
    await expect(new McpClientService().listTools({ id: 's1', url: m.baseUrl }, undefined)).rejects.toMatchObject({
      kind: 'invalid_response',
    });
  });

  it('tools/list 工具项缺 name → invalid_response（fail-closed，不静默丢弃）', async () => {
    const m = await startMock({ toolsPages: [{ tools: [{ name: 'ok' }, { description: 'no name' }] }] });
    await expect(new McpClientService().listTools({ id: 's1', url: m.baseUrl }, undefined)).rejects.toMatchObject({
      kind: 'invalid_response',
    });
  });

  it('session：initialize 捕获 Mcp-Session-Id 并在 tools/list 携带（确认 3）', async () => {
    const m = await startMock({ requireSession: 'sid-1' });
    const tools = await new McpClientService().listTools({ id: 's1', url: m.baseUrl }, undefined);
    expect(tools.length).toBe(2);
    const listReq = m.requests.find((r) => (r.body as { method?: string }).method === 'tools/list')!;
    expect(listReq.headers['mcp-session-id']).toBe('sid-1');
  });

  it('404 → 清 session → re-initialize → 原请求重试一次成功（确认 3）', async () => {
    const m = await startMock({ invalidateFirstToolsList: true });
    const tools = await new McpClientService().listTools({ id: 's1', url: m.baseUrl }, undefined);
    expect(tools.map((t) => t.name)).toEqual(['t_alpha', 't_beta']);
    expect(methods().filter((x) => x === 'initialize')).toHaveLength(2);
    expect(methods().filter((x) => x === 'tools/list')).toHaveLength(2);
  });

  it('重试仍 404 → 抛 McpError（不无限重试，最多一次）', async () => {
    const m = await startMock({ toolsListAlways404: true });
    await expect(new McpClientService().listTools({ id: 's1', url: m.baseUrl }, undefined)).rejects.toBeInstanceOf(McpError);
    const lists = methods().filter((x) => x === 'tools/list');
    expect(lists.length).toBe(2); // 首次 + 重试一次；第三次不会发生
  });

  it('callTool：成功 / isError / error-rpc / timeout / signal abort', async () => {
    const m = await startMock();
    const ok = await new McpClientService().callTool({ id: 's1', url: m.baseUrl }, undefined, 't1', { q: 1 });
    expect(ok).toMatchObject({ content: [{ type: 'text', text: 'ok' }] });
    expect((m.requests[m.requests.length - 1].body as { method?: string }).method).toBe('tools/call');

    const m2 = await startMock({ callIsError: true });
    const isErr = await new McpClientService().callTool({ id: 's2', url: m2.baseUrl }, undefined, 't1', {});
    expect(isErr.isError).toBe(true);
    await m2.stop();

    const m3 = await startMock({ callFault: 'error-rpc' });
    await expect(new McpClientService().callTool({ id: 's3', url: m3.baseUrl }, undefined, 't1', {})).rejects.toMatchObject({
      kind: 'mcp_error',
    });
    await m3.stop();

    const m4 = await startMock({ callFault: 'timeout', delayMs: 2000 });
    const t0 = Date.now();
    await expect(new McpClientService({ timeoutMs: 300 }).callTool({ id: 's4', url: m4.baseUrl }, undefined, 't1', {})).rejects.toMatchObject({
      kind: 'timeout',
    });
    expect(Date.now() - t0).toBeLessThan(1500);
    await m4.stop();

    const ac = new AbortController();
    ac.abort();
    const m5 = await startMock({ callFault: 'timeout', delayMs: 2000 });
    await expect(
      new McpClientService({ timeoutMs: 5000 }).callTool({ id: 's5', url: m5.baseUrl }, undefined, 't1', {}, ac.signal),
    ).rejects.toBeInstanceOf(McpError);
    await m5.stop();
  });
});
