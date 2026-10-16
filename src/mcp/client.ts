/**
 * 6.4 / 6.5 MCP streamable-http 协议客户端。
 *
 * 6.4：最小 initialize 握手（连接测试用）。
 * 6.5 加法扩展（确认 3 / 9）：
 * - 低层 `mcpRequest`（JSON-RPC POST，JSON / SSE 响应兼容，捕获响应头 `Mcp-Session-Id`，HTTP 状态带
 *   `McpError.status`）；
 * - `tools/list`（cursor 分页循环：最大页数 / 最大工具数 / 重复 cursor 防护 / nextCursor 非法防御）；
 * - `tools/call`（结果归一化）；
 * - `McpClientService`：进程内存会话缓存（`serverId → { sessionId, protocolVersion }`，不持久化）；
 *   404 → 清 session → re-initialize → 原请求**最多重试一次**（确认 3）。
 *
 * initialize 请求（MCP 2025-03-26 streamable-http）：
 * - `POST {url}`，JSON-RPC 2.0 `initialize`，`params: { protocolVersion, capabilities, clientInfo }`；
 * - 头：`Content-Type: application/json`、`Accept: application/json, text/event-stream`、
 *   `MCP-Protocol-Version`、`Authorization: Bearer <token>`（auth_type=bearer，Key 只进请求头）、
 *   `Mcp-Session-Id`（存在会话时）；
 * - 响应兼容两种：`application/json`（单 JSON-RPC 响应）与 `text/event-stream`（SSE 帧内 data 行）；
 * - 失败统一 `McpError`（kind：mcp_error / timeout / invalid_response；**不泄漏 token**）。
 */

/** MCP 协议版本（2025-03-26，streamable-http；确认 3：不在本阶段升级 2026-07-28）。 */
export const MCP_PROTOCOL_VERSION = '2025-03-26';

/** initialize 默认超时（ms）。 */
export const MCP_INITIALIZE_TIMEOUT_MS = 15_000;

/** 6.5 单工具调用默认超时（ms；顺序书 §12 #2 候选 30s）。 */
export const MCP_TOOL_TIMEOUT_MS = 30_000;

/** tools/list 分页最大页数（确认 9：循环读取 nextCursor 直至结束，防死循环）。 */
export const MCP_LIST_TOOLS_MAX_PAGES = 100;

/** tools/list 最大工具总数（确认 9：防超大 server 打爆快照/内存）。 */
export const MCP_LIST_TOOLS_MAX_ITEMS = 500;

/** MCP 客户端错误（统一信封；message 已脱敏，不含 token；status 为 HTTP 状态，供 404-session 判定）。 */
export class McpError extends Error {
  constructor(
    message: string,
    readonly kind: 'mcp_error' | 'timeout' | 'invalid_response' = 'mcp_error',
    /** 6.5：非 2xx 的 HTTP 状态（仅 mcp_error；timeout/invalid_response 无）。 */
    readonly status?: number,
  ) {
    super(message);
    this.name = 'McpError';
  }
}

/** initialize 结果（`result` 的常用子集）。 */
export interface McpInitializeResult {
  serverInfo?: { name?: string; version?: string };
  protocolVersion?: string;
  capabilities?: Record<string, unknown>;
  [k: string]: unknown;
}

/** initialize 参数。 */
export interface McpInitializeParams {
  url: string;
  authToken?: string;
  headers?: Record<string,string>;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** 测试注入自定义 AbortSignal（连接测试超时/取消用）。 */
  signal?: AbortSignal;
}

// ── 6.5 tools/list / tools/call 类型 ─────────────────────────────

/** MCP 原始工具声明（tools/list 返回项；6.5 归一化进 ToolRegistry / cached_tools）。 */
export interface McpToolDefinition {
  name: string;
  description?: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
  annotations?: unknown;
  [k: string]: unknown;
}

/** tools/list 单页结果（result 形态；字段需防御性校验）。 */
export interface McpListToolsResult {
  tools?: unknown;
  nextCursor?: unknown;
  [k: string]: unknown;
}

/** tools/call 结果（MCP 协议 result：content 数组 + isError + structuredContent）。 */
export interface McpCallResult {
  content?: unknown;
  isError?: boolean;
  structuredContent?: unknown;
  [k: string]: unknown;
}

/** 低层 JSON-RPC 请求参数。 */
export interface McpRequestParams {
  url: string;
  method: 'initialize' | 'tools/list' | 'tools/call';
  params?: unknown;
  authToken?: string;
  headers?: Record<string,string>;
  sessionId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

/** 低层 JSON-RPC 响应（result + 响应头捕获的会话 id）。 */
export interface McpRequestResult {
  result: unknown;
  sessionId?: string;
}

/** 从 SSE 文本提取首个 `data:` 行内容（MCP streamable-http SSE 形态；兼容 \r\n / \n）。 */
function extractSseData(text: string): string | undefined {
  for (const block of text.split('\n\n')) {
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('data: ')) dataLines.push(line.slice('data: '.length));
      else if (line.startsWith('data:')) dataLines.push(line.slice('data:'.length).replace(/^ /, ''));
    }
    if (dataLines.length > 0) return dataLines.join('\n');
  }
  return undefined;
}

/** 解析 JSON-RPC 响应体（JSON 对象或 SSE data 帧）→ `result`；含 error → 抛 McpError。 */
function parseRpcResult(raw: string): unknown {
  let data: unknown;
  try {
    data = JSON.parse(raw) as unknown;
  } catch {
    throw new McpError('MCP 响应不是合法 JSON', 'invalid_response');
  }
  const rpc = data as { result?: unknown; error?: { code?: unknown; message?: unknown } };
  if (rpc.error !== undefined) {
    throw new McpError('MCP 服务器返回协议错误', 'mcp_error');
  }
  if (rpc.result === undefined) {
    throw new McpError('MCP 响应缺少 result', 'invalid_response');
  }
  const result = rpc.result;
  if (result === null || typeof result !== 'object') {
    throw new McpError('MCP result 非法', 'invalid_response');
  }
  return result;
}

/**
 * 低层 JSON-RPC 请求（initialize / tools/list / tools/call 共用）：
 * - `signal` 贯通（abort 中断 in-flight）+ 独立超时；fetch 抛错统一 McpError（不泄漏原始 / token）；
 * - 非 2xx → `McpError(kind='mcp_error', status=res.status)`（404 供会话失效判定）；
 * - 捕获响应头 `Mcp-Session-Id` 返回（会话状态由 McpClientService 维护）。
 */
export async function mcpRequest(params: McpRequestParams): Promise<McpRequestResult> {
  const url = params.url.trim();
  if (url === '') throw new McpError('MCP server url 为空', 'invalid_response');
  const controller = new AbortController();
  const onExternalAbort = (): void => controller.abort();
  if (params.signal !== undefined) params.signal.addEventListener('abort', onExternalAbort, { once: true });
  if (params.signal?.aborted === true) controller.abort();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs ?? MCP_INITIALIZE_TIMEOUT_MS);
  const fetchImpl = params.fetchImpl ?? fetch;

  const headers: Record<string, string> = {
    ...params.headers,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
  };
  if (params.authToken !== undefined && params.authToken !== '') {
    headers.Authorization = `Bearer ${params.authToken}`;
  }
  if (params.sessionId !== undefined && params.sessionId !== '') {
    headers['Mcp-Session-Id'] = params.sessionId;
  }

  let body: Record<string, unknown>;
  if (params.method === 'initialize') {
    body = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'yanlan-backend', version: '0.1.0' },
      },
    };
  } else {
    body = { jsonrpc: '2.0', id: 1, method: params.method, params: params.params ?? {} };
  }

  try {
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch {
      // 连接失败 / AbortError（超时或取消）→ 统一错误（不泄漏原始 / token）
      throw new McpError(controller.signal.aborted ? 'MCP 连接超时或已取消' : '无法连接 MCP server', 'timeout');
    }
    if (!res.ok) {
      throw new McpError(`MCP server 返回 HTTP ${res.status}`, 'mcp_error', res.status);
    }
    const sessionId = res.headers.get('Mcp-Session-Id') ?? undefined;
    const ct = res.headers.get('content-type') ?? '';
    let raw = '';
    try {
      raw = await res.text();
    } catch {
      throw new McpError('MCP 响应体读取失败', 'invalid_response');
    }
    const payload = ct.includes('text/event-stream') ? (extractSseData(raw) ?? '') : raw;
    if (payload.trim() === '') {
      throw new McpError('MCP 响应为空', 'invalid_response');
    }
    return { result: parseRpcResult(payload), sessionId };
  } finally {
    clearTimeout(timer);
    if (params.signal !== undefined) params.signal.removeEventListener('abort', onExternalAbort);
  }
}

/**
 * 执行 MCP initialize 握手（连接测试核心；6.4 API 兼容）。失败抛 `McpError`（不泄漏 token）。
 * 6.5 的会话捕获/透传由 McpClientService 使用 `mcpRequest({method:'initialize'})` 完成，本函数保持 6.4 签名。
 */
export async function mcpInitialize(params: McpInitializeParams): Promise<McpInitializeResult> {
  const { result } = await mcpRequest({
    url: params.url,
    method: 'initialize',
    authToken: params.authToken,
    headers: params.headers,
    timeoutMs: params.timeoutMs,
    signal: params.signal,
    fetchImpl: params.fetchImpl,
  });
  return result as McpInitializeResult;
}

// ── 6.5 McpClientService：会话 + 404 重试一次 ─────────────────────

/** MCP server 端点（发现/执行时由 handler 解析；authToken 单独经 SecretStore 解密传入）。 */
export interface McpServerEndpoint {
  id: string;
  url: string;
}

export interface McpClientServiceOptions {
  resolveHeaders?: (serverId:string)=>Promise<Record<string,string>>;
  fetchImpl?: typeof fetch;
  /** 单次 JSON-RPC 请求超时（ms）；缺省 MCP_TOOL_TIMEOUT_MS（30s）。 */
  timeoutMs?: number;
  /** tools/list 分页最大页数；缺省 MCP_LIST_TOOLS_MAX_PAGES（100）。 */
  maxPages?: number;
  /** tools/list 最大工具数；缺省 MCP_LIST_TOOLS_MAX_ITEMS（500）。 */
  maxTools?: number;
}

/**
 * MCP 客户端会话服务（确认 3：session 仅进程内存，不持久化）：
 * - 每个 server 一个会话（initialize 捕获 `Mcp-Session-Id` + 协商 protocolVersion）；
 * - `listTools` / `callTool` 携带会话；收到 **404** → 清 session → re-initialize →
 *   原请求**最多重试一次**（会话失效/过期恢复）；
 * - 失败统一抛 `McpError`（timeout / mcp_error / invalid_response）。
 */
export class McpClientService {
  private readonly sessions = new Map<string, { sessionId?: string; protocolVersion?: string }>();
  private readonly opts: {
    resolveHeaders?: (serverId:string)=>Promise<Record<string,string>>;
    fetchImpl?: typeof fetch;
    timeoutMs: number;
    maxPages: number;
    maxTools: number;
  };

  constructor(opts: McpClientServiceOptions = {}) {
    this.opts = {
      fetchImpl: opts.fetchImpl,
      resolveHeaders: opts.resolveHeaders,
      timeoutMs: opts.timeoutMs ?? MCP_TOOL_TIMEOUT_MS,
      maxPages: opts.maxPages ?? MCP_LIST_TOOLS_MAX_PAGES,
      maxTools: opts.maxTools ?? MCP_LIST_TOOLS_MAX_ITEMS,
    };
  }

  /** 清除会话（刷新 / 404 重试 / server 删除时调用）。 */
  clearSession(serverId: string): void {
    this.sessions.delete(serverId);
  }

  /** server 删除时清理会话（同 clearSession；语义命名供 discovery 使用）。 */
  disposeServer(serverId: string): void {
    this.sessions.delete(serverId);
  }

  /** 当前协商的 MCP 协议版本（initialize 捕获；未初始化 → undefined）。 */
  getProtocolVersion(serverId: string): string | undefined {
    return this.sessions.get(serverId)?.protocolVersion;
  }

  /** 确保会话已初始化（已存在 → no-op；否则 initialize 并捕获会话/版本）。 */
  async ensureInitialized(server: McpServerEndpoint, authToken: string | undefined, signal?: AbortSignal): Promise<void> {
    const existing = this.sessions.get(server.id);
    if (existing !== undefined) return;
    const res = await mcpRequest({
      url: server.url,
      method: 'initialize',
      authToken,
      headers: await this.opts.resolveHeaders?.(server.id),
      signal,
      timeoutMs: this.opts.timeoutMs,
      fetchImpl: this.opts.fetchImpl,
    });
    const result = res.result as { protocolVersion?: unknown } | undefined;
    const protocolVersion = typeof result?.protocolVersion === 'string' ? result.protocolVersion : undefined;
    this.sessions.set(server.id, { sessionId: res.sessionId, protocolVersion });
  }

  /**
   * tools/list：cursor 分页循环读取 nextCursor 直至结束（确认 9，**不接受只读第一页**）：
   * - 最大页数 `maxPages` / 最大工具数 `maxTools`（超限 → invalid_response）；
   * - 重复 cursor → invalid_response（防死循环）；
   * - nextCursor 非 string → invalid_response；
   * - 非法工具项（非对象 / 缺 name）→ invalid_response（fail-closed，不静默丢弃）。
   */
  async listTools(
    server: McpServerEndpoint,
    authToken: string | undefined,
    signal?: AbortSignal,
  ): Promise<McpToolDefinition[]> {
    return this.withSessionRetry(server, authToken, signal, async (sessionId) => {
      let cursor: string | undefined;
      const tools: McpToolDefinition[] = [];
      const seenCursors = new Set<string>();
      let pages = 0;
      for (;;) {
        pages += 1;
        if (pages > this.opts.maxPages) throw new McpError('tools/list 页数超限', 'invalid_response');
        const params: Record<string, unknown> = {};
        if (cursor !== undefined) {
          if (seenCursors.has(cursor)) throw new McpError('tools/list cursor 重复', 'invalid_response');
          seenCursors.add(cursor);
          params.cursor = cursor;
        }
        const { result } = await mcpRequest({
          url: server.url,
          method: 'tools/list',
          params,
          authToken,
      headers: await this.opts.resolveHeaders?.(server.id),
          sessionId,
          signal,
          timeoutMs: this.opts.timeoutMs,
          fetchImpl: this.opts.fetchImpl,
        });
        const page = result as McpListToolsResult;
        if (!Array.isArray(page.tools)) throw new McpError('tools/list 响应缺少 tools 数组', 'invalid_response');
        for (const item of page.tools) {
          if (tools.length >= this.opts.maxTools) throw new McpError('tools/list 工具数超限', 'invalid_response');
          if (typeof item !== 'object' || item === null) {
            throw new McpError('tools/list 工具项非法（非对象）', 'invalid_response');
          }
          const name = (item as { name?: unknown }).name;
          if (typeof name !== 'string' || name === '') {
            throw new McpError('tools/list 工具项非法（缺 name）', 'invalid_response');
          }
          const t = item as McpToolDefinition;
          const decl: McpToolDefinition = { name };
          if (typeof t.description === 'string') decl.description = t.description;
          if (t.inputSchema !== undefined) decl.inputSchema = t.inputSchema;
          if (t.outputSchema !== undefined) decl.outputSchema = t.outputSchema;
          if (t.annotations !== undefined) decl.annotations = t.annotations;
          tools.push(decl);
        }
        const next = page.nextCursor;
        if (next === undefined || next === null || next === '') break;
        if (typeof next !== 'string') throw new McpError('tools/list nextCursor 非法', 'invalid_response');
        cursor = next;
      }
      return tools;
    });
  }

  /** tools/call：调用 MCP 工具，返回协议 result（content / isError / structuredContent）。 */
  async callTool(
    server: McpServerEndpoint,
    authToken: string | undefined,
    name: string,
    args: unknown,
    signal?: AbortSignal,
  ): Promise<McpCallResult> {
    return this.withSessionRetry(server, authToken, signal, async (sessionId) => {
      const params: Record<string, unknown> = { name };
      if (typeof args === 'object' && args !== null) params.arguments = args;
      const { result } = await mcpRequest({
        url: server.url,
        method: 'tools/call',
        params,
        authToken,
      headers: await this.opts.resolveHeaders?.(server.id),
        sessionId,
        signal,
        timeoutMs: this.opts.timeoutMs,
        fetchImpl: this.opts.fetchImpl,
      });
      if (result === null || typeof result !== 'object') throw new McpError('tools/call 响应非法', 'invalid_response');
      return result as McpCallResult;
    });
  }

  /**
   * 会话失效恢复（确认 3）：首次请求 404 → 清 session → re-initialize → 原请求重试**一次**；
   * 重试仍 404 → 抛 McpError（不无限重试）。非 404 错误原样上抛。
   */
  private async withSessionRetry<T>(
    server: McpServerEndpoint,
    authToken: string | undefined,
    signal: AbortSignal | undefined,
    fn: (sessionId: string | undefined) => Promise<T>,
  ): Promise<T> {
    await this.ensureInitialized(server, authToken, signal);
    const session = this.sessions.get(server.id)!;
    try {
      return await fn(session.sessionId);
    } catch (err) {
      if (err instanceof McpError && err.status === 404) {
        this.sessions.delete(server.id);
        await this.ensureInitialized(server, authToken, signal);
        const retried = this.sessions.get(server.id)!;
        return await fn(retried.sessionId);
      }
      throw err;
    }
  }
}
