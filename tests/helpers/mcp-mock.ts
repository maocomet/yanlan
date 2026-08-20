import http, { type IncomingMessage, type ServerResponse } from 'node:http';

/**
 * 6.4 / 6.5 Fake MCP Server（本地 HTTP，streamable-http）。
 * 不依赖真实 MCP server / 真实 token；用于 McpServerSecretService 连接测试、McpClientService
 * （tools/list / tools/call / session / 404 重试）与 DB 端到端测试。
 *
 * 场景（defaultScenario，initialize 握手用，兼容 6.4）：
 * - ok：200 application/json，JSON-RPC `result`（serverInfo / protocolVersion / capabilities）；
 * - ok-sse：200 text/event-stream，`event: message` + `data: {jsonrpc…}`（兼容 SSE 响应形态）；
 * - error-rpc：200 application/json，JSON-RPC `error`；
 * - error-http：401（认证失败，可带 expectAuth 校验）；
 * - timeout：不响应（客户端超时）。
 *
 * 6.5 方法感知：
 * - `tools/list`：按 `toolsPages` 分页（cursor → nextCursor 循环）；`invalidateFirstToolsList` 使
 *   首个 tools/list 返回 404（模拟会话失效 → 客户端 re-initialize 重试一次）；
 * - `tools/call`：返回 `callResult`（缺省 `{ content:[{type:'text',text:'ok'}] }`）；`callIsError`
 *   → `{ content:[...], isError:true }`；`callFault` → error-rpc / timeout；
 * - `requireSession`：initialize 下发该会话 id，tools/list / tools/call 必须携带 `Mcp-Session-Id`
 *   否则 404（断言客户端携带会话头）。
 * 记录每次请求（url / headers / body），供 Bearer / 会话头断言。
 */
export type McpMockScenario = 'ok' | 'ok-sse' | 'error-rpc' | 'error-http' | 'timeout';

export interface McpMockToolsPage {
  tools: Array<{ name: string; description?: string; inputSchema?: unknown; annotations?: unknown }>;
  nextCursor?: string;
}

export interface MockMcpServer {
  baseUrl: string;
  port: number;
  requests: Array<{ url: string; headers: Record<string, string>; body: unknown }>;
  start(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * 9.0 MCP「写」fake 工具（仅测试桩扩展，零生产代码）：`echo_write`——
 * 接受任意 JSON（`tools/call` 的 `params.arguments`），回写 tool_call 结果
 * `{ content:[{ type:'text', text: JSON.stringify({ echoed }) }] }`。
 * 用于端到端证明「经 MCP 写入允许的数据 → 结果回灌同一 Generation」（增量②）。
 * 显式注入 `callResult` / `callIsError` / `callFault` 时优先走既有失败注入路径（不 echo）。
 */
export const ECHO_WRITE_TOOL_NAME = 'echo_write';
export const ECHO_WRITE_TOOL: McpMockToolsPage['tools'][number] = {
  name: ECHO_WRITE_TOOL_NAME,
  description: '接受任意 JSON 回写 tool_call 结果',
  inputSchema: { type: 'object' },
};

export interface McpMockOptions {
  defaultScenario?: McpMockScenario;
  /** 校验 Authorization（如 'Bearer tok-x'）；不匹配 → 401。 */
  expectAuth?: string;
  /** 响应前延迟（ms，超时测试用：让连接保持打开直至客户端超时）。 */
  delayMs?: number;
  /** 6.5：initialize 下发该会话 id；tools/list / tools/call 必须携带，否则 404。 */
  requireSession?: string;
  /** 6.5：首个 tools/list 一律 404（模拟会话失效/服务重启），重 initialize 后放行。 */
  invalidateFirstToolsList?: boolean;
  /** 6.5：tools/list 一律 404（验证"重试仍 404 → 抛错，不无限重试"）。 */
  toolsListAlways404?: boolean;
  /** 6.5：覆盖每页 nextCursor（畸形 cursor 测试用）。 */
  toolsNextCursorOverride?: unknown;
  /** 6.5：tools/list 分页配置（缺省单页 2 个工具）。 */
  toolsPages?: McpMockToolsPage[];
  /** 6.5：tools/call 返回（缺省 `{ content:[{type:'text',text:'ok'}] }`）。 */
  callResult?: unknown;
  /** 6.5：tools/call 返回 isError=true（MCP 工具自身报错）。 */
  callIsError?: boolean;
  /** 6.5：tools/call 协议故障（error-rpc / timeout）。 */
  callFault?: 'error-rpc' | 'timeout';
  /** 6.6：tools/call 一律 404（模拟会话未初始化/永久失效——re-initialize 后仍 404，验证不无限重试）。 */
  callAlways404?: boolean;
}

const RESULT_OK = {
  protocolVersion: '2025-03-26',
  capabilities: { tools: {} },
  serverInfo: { name: 'fake-mcp', version: '0.1.0' },
};

function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let buf = '';
    req.on('data', (c: Buffer) => (buf += c.toString('utf8')));
    req.on('end', () => {
      try {
        resolve(JSON.parse(buf));
      } catch (err) {
        reject(err as Error);
      }
    });
    req.on('error', reject);
  });
}

function rpcOk(res: ServerResponse, result: unknown): void {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result }));
}

function rpcError(res: ServerResponse, message: string, code = -32600): void {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code, message } }));
}

export function createMockMcpServer(opts: McpMockOptions = {}): MockMcpServer {
  const scenario = opts.defaultScenario ?? 'ok';
  const expectAuth = opts.expectAuth;
  const delayMs = opts.delayMs ?? 0;
  const toolsPages = opts.toolsPages ?? [{ tools: [{ name: 't_alpha', description: 'alpha 工具' }, { name: 't_beta' }] }];
  const requests: MockMcpServer['requests'] = [];
  let server: http.Server | undefined;
  let port = 0;
  let toolsListCount = 0;

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = (await readJson(req).catch(() => undefined)) ?? {};
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === 'string') headers[k] = v;
    }
    requests.push({ url: req.url ?? '/', headers, body });
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));

    if (expectAuth !== undefined && headers.authorization !== expectAuth) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'unauthorized' } }));
      return;
    }
    if (scenario === 'error-http') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'bad credentials' }));
      return;
    }
    if (scenario === 'timeout') return; // 不响应，等待客户端超时（兼容 6.4 initialize 超时测试）

    const method = (body as { method?: unknown }).method;
    if (method === 'initialize') {
      if (scenario === 'error-rpc') {
        rpcError(res, 'invalid request');
        return;
      }
      if (scenario === 'ok-sse') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: RESULT_OK })}\n\n`);
        res.end();
        return;
      }
      if (opts.requireSession !== undefined) {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': opts.requireSession });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: RESULT_OK }));
        return;
      }
      rpcOk(res, RESULT_OK);
      return;
    }
    if (method === 'tools/list') {
      toolsListCount += 1;
      if (opts.toolsListAlways404 === true) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'session not found' }));
        return;
      }
      if (opts.invalidateFirstToolsList === true && toolsListCount === 1) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'session not found' }));
        return;
      }
      if (opts.requireSession !== undefined && headers['mcp-session-id'] !== opts.requireSession) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'session required' }));
        return;
      }
      const cursor = (body as { params?: { cursor?: unknown } }).params?.cursor;
      const idx = typeof cursor === 'string' && cursor !== '' ? Number(cursor) : 0;
      const page = toolsPages[idx];
      if (page === undefined) {
        rpcError(res, 'invalid cursor', -32602);
        return;
      }
      const nextCursor =
        opts.toolsNextCursorOverride !== undefined
          ? opts.toolsNextCursorOverride
          : page.nextCursor ?? (idx + 1 < toolsPages.length ? String(idx + 1) : undefined);
      const result: Record<string, unknown> = { tools: page.tools };
      if (nextCursor !== undefined) result.nextCursor = nextCursor;
      rpcOk(res, result);
      return;
    }
    if (method === 'tools/call') {
      if (opts.callAlways404 === true) {
        // 6.6：会话未初始化/永久失效——tools/call 一律 404（客户端 re-initialize 重试一次后仍失败 → mcp_error）。
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'session not initialized' }));
        return;
      }
      if (opts.requireSession !== undefined && headers['mcp-session-id'] !== opts.requireSession) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'session required' }));
        return;
      }
      if (opts.callFault === 'timeout') return; // 不响应
      if (opts.callFault === 'error-rpc') {
        rpcError(res, 'tool call failed', -32000);
        return;
      }
      if (opts.callIsError === true) {
        rpcOk(res, { content: [{ type: 'text', text: 'tool boom' }], isError: true });
        return;
      }
      // 9.0 echo_write（仅测试桩扩展）：接受任意 JSON 回写 tool_call 结果；显式失败注入覆盖时不 echo。
      const callParams = (body as { params?: { name?: unknown; arguments?: unknown } }).params;
      if (
        callParams?.name === ECHO_WRITE_TOOL_NAME &&
        opts.callResult === undefined &&
        opts.callIsError !== true &&
        opts.callFault === undefined
      ) {
        let echoed: unknown = callParams?.arguments;
        if (typeof echoed === 'string') {
          try {
            echoed = JSON.parse(echoed);
          } catch {
            /* 保留原文（防御） */
          }
        }
        rpcOk(res, { content: [{ type: 'text', text: JSON.stringify({ echoed }) }] });
        return;
      }
      rpcOk(res, opts.callResult ?? { content: [{ type: 'text', text: 'ok' }] });
      return;
    }
    // 未知方法 → invalid request
    rpcError(res, 'unknown method', -32601);
  }

  return {
    baseUrl: '',
    port: 0,
    requests,
    async start(): Promise<void> {
      server = http.createServer((req, res) => {
        void handle(req, res);
      });
      await new Promise<void>((resolve, reject) => {
        server!.once('error', reject);
        server!.listen(0, '127.0.0.1', () => {
          const addr = server!.address() as { port: number };
          port = addr.port;
          this.port = port;
          this.baseUrl = `http://127.0.0.1:${port}`;
          resolve();
        });
      });
    },
    async stop(): Promise<void> {
      if (server !== undefined) {
        await new Promise<void>((resolve) => {
          server!.closeAllConnections?.();
          server!.close(() => resolve());
        });
        server = undefined;
      }
    },
  };
}
