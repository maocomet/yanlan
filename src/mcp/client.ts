/**
 * 6.4 / 6.5 / 2026-07-28 MCP HTTP 协议客户端（兼容 stateful streamable-http 与 Google Workspace stateless/MRTR）。
 *
 * - Legacy stateful（2025-03-26）：initialize 握手捕获 `Mcp-Session-Id` + 404 单次重连重试；
 * - Stateless / MRTR（2026-07-28）：`server/discover` 发现，每次 `tools/list` / `tools/call` 携带
 *   `params._meta`（protocolVersion, clientInfo, clientCapabilities）与可选 top-level `requestState`/`inputResponses`，
 *   不维护 session，不在网络/超时失败时重试 `tools/call`（避免重复发信等副作用）。
 */

import { detectOAuthProviderProfile } from './oauth-config.js';

export const MCP_PROTOCOL_VERSION = '2025-03-26';
export const MCP_STATELESS_PROTOCOL_VERSION = '2026-07-28';
export const YANLAN_MCP_CLIENT_INFO = { name: 'Yanlan', version: '0.4.0' } as const;

export const MCP_INITIALIZE_TIMEOUT_MS = 15_000;
export const MCP_TOOL_TIMEOUT_MS = 30_000;
export const MCP_LIST_TOOLS_MAX_PAGES = 100;
export const MCP_LIST_TOOLS_MAX_ITEMS = 500;

export type McpProtocolMode = 'stateful' | 'stateless';

export class McpError extends Error {
  constructor(
    message: string,
    readonly kind: 'mcp_error' | 'timeout' | 'invalid_response' = 'mcp_error',
    readonly status?: number,
    readonly rpcCode?: number,
  ) {
    super(message);
    this.name = 'McpError';
  }
}

export interface McpInitializeResult {
  serverInfo?: { name?: string; version?: string };
  protocolVersion?: string;
  capabilities?: Record<string, unknown>;
  instructions?: string;
  [k: string]: unknown;
}

export interface McpDiscoverResult {
  _meta?: Record<string, unknown>;
  capabilities?: Record<string, unknown>;
  instructions?: string;
  supportedVersions?: string[];
  resultType?: string;
  [k: string]: unknown;
}

export interface McpProbeResult {
  protocolMode: McpProtocolMode;
  protocolVersion: string;
  serverInfo?: { name?: string; version?: string };
  instructions?: string;
}

export interface McpInitializeParams {
  url: string;
  authToken?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  supportsElicitation?: boolean;
}

export interface McpToolDefinition {
  name: string;
  description?: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
  annotations?: unknown;
  [k: string]: unknown;
}

export interface McpListToolsResult {
  tools?: unknown;
  nextCursor?: unknown;
  [k: string]: unknown;
}

export interface McpCallResult {
  content?: unknown;
  isError?: boolean;
  structuredContent?: unknown;
  resultType?: string;
  inputRequests?: unknown;
  requestState?: unknown;
  _meta?: unknown;
  [k: string]: unknown;
}

export interface McpRequestParams {
  url: string;
  method: 'initialize' | 'server/discover' | 'tools/list' | 'tools/call';
  params?: unknown;
  protocolVersion?: string;
  supportsElicitation?: boolean;
  authToken?: string;
  headers?: Record<string, string>;
  sessionId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export interface McpRequestResult {
  result: unknown;
  sessionId?: string;
}

export function buildStatelessMeta(supportsElicitation: boolean): Record<string, unknown> {
  return {
    'io.modelcontextprotocol/protocolVersion': MCP_STATELESS_PROTOCOL_VERSION,
    'io.modelcontextprotocol/clientInfo': { ...YANLAN_MCP_CLIENT_INFO },
    'io.modelcontextprotocol/clientCapabilities': supportsElicitation
      ? { elicitation: { form: {} } }
      : {},
  };
}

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

function parseRpcResult(raw: string): unknown {
  let data: unknown;
  try {
    data = JSON.parse(raw) as unknown;
  } catch {
    throw new McpError('MCP 响应不是合法 JSON', 'invalid_response');
  }
  const rpc = data as { result?: unknown; error?: { code?: unknown; message?: unknown } };
  if (rpc.error !== undefined) {
    const code = typeof rpc.error?.code === 'number' ? rpc.error.code : undefined;
    throw new McpError('MCP 服务器返回协议错误', 'mcp_error', undefined, code);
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

export async function mcpRequest(params: McpRequestParams): Promise<McpRequestResult> {
  const url = params.url.trim();
  if (url === '') throw new McpError('MCP server url 为空', 'invalid_response');
  const controller = new AbortController();
  const onExternalAbort = (): void => controller.abort();
  if (params.signal !== undefined) params.signal.addEventListener('abort', onExternalAbort, { once: true });
  if (params.signal?.aborted === true) controller.abort();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs ?? MCP_INITIALIZE_TIMEOUT_MS);
  const fetchImpl = params.fetchImpl ?? fetch;

  const protocolVersion = params.protocolVersion
    ?? (params.method === 'server/discover' ? MCP_STATELESS_PROTOCOL_VERSION : MCP_PROTOCOL_VERSION);

  const headers: Record<string, string> = {
    ...params.headers,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'MCP-Protocol-Version': protocolVersion,
  };
  if (protocolVersion === MCP_STATELESS_PROTOCOL_VERSION) {
    // Routing headers describe this RPC, including continuation requests.
    for (const key of Object.keys(headers)) {
      if (['mcp-method', 'mcp-name'].includes(key.toLowerCase())) delete headers[key];
    }
    headers['Mcp-Method'] = params.method;
    if (params.method === 'tools/call' && params.params && typeof params.params === 'object' &&
        'name' in params.params && typeof params.params.name === 'string') {
      headers['Mcp-Name'] = params.params.name;
    }
  }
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
  } else if (params.method === 'server/discover') {
    body = {
      jsonrpc: '2.0',
      id: 1,
      method: 'server/discover',
      params: {
        _meta: buildStatelessMeta(params.supportsElicitation ?? true),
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

export async function mcpDiscover(params: McpInitializeParams): Promise<McpDiscoverResult> {
  const { result } = await mcpRequest({
    url: params.url,
    method: 'server/discover',
    protocolVersion: MCP_STATELESS_PROTOCOL_VERSION,
    supportsElicitation: params.supportsElicitation ?? true,
    authToken: params.authToken,
    headers: params.headers,
    timeoutMs: params.timeoutMs,
    signal: params.signal,
    fetchImpl: params.fetchImpl,
  });
  return result as McpDiscoverResult;
}

function extractStatelessServerInfo(result: McpDiscoverResult): { name?: string; version?: string } | undefined {
  const meta = result._meta;
  if (meta && typeof meta === 'object') {
    const info = (meta as Record<string, unknown>)['io.modelcontextprotocol/serverInfo'];
    if (info && typeof info === 'object') {
      const rec = info as { name?: unknown; version?: unknown };
      return {
        ...(typeof rec.name === 'string' ? { name: rec.name } : {}),
        ...(typeof rec.version === 'string' ? { version: rec.version } : {}),
      };
    }
  }
  return undefined;
}

/** Auto-detects stateless 2026-07-28 (`server/discover`) vs legacy stateful (`initialize`). */
export async function mcpProbe(params: McpInitializeParams): Promise<McpProbeResult> {
  if (detectOAuthProviderProfile(params.url) === 'google_workspace') {
    const discovered = await mcpDiscover(params);
    return {
      protocolMode: 'stateless',
      protocolVersion: MCP_STATELESS_PROTOCOL_VERSION,
      serverInfo: extractStatelessServerInfo(discovered),
      ...(typeof discovered.instructions === 'string' ? { instructions: discovered.instructions } : {}),
    };
  }
  try {
    const init = await mcpInitialize(params);
    return {
      protocolMode: 'stateful',
      protocolVersion: typeof init.protocolVersion === 'string' ? init.protocolVersion : MCP_PROTOCOL_VERSION,
      ...(init.serverInfo ? { serverInfo: init.serverInfo } : {}),
      ...(typeof init.instructions === 'string' ? { instructions: init.instructions } : {}),
    };
  } catch (err) {
    if (err instanceof McpError && err.rpcCode === -32601) {
      const discovered = await mcpDiscover(params);
      return {
        protocolMode: 'stateless',
        protocolVersion: MCP_STATELESS_PROTOCOL_VERSION,
        serverInfo: extractStatelessServerInfo(discovered),
        ...(typeof discovered.instructions === 'string' ? { instructions: discovered.instructions } : {}),
      };
    }
    throw err;
  }
}

export interface McpServerEndpoint {
  id: string;
  url: string;
}

export interface McpClientServiceOptions {
  resolveHeaders?: (serverId: string) => Promise<Record<string, string>>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxPages?: number;
  maxTools?: number;
}

export interface McpCallToolOptions {
  supportsElicitation?: boolean;
  requestState?: string;
  inputResponses?: Record<string, unknown>;
}

interface SessionState {
  mode: McpProtocolMode;
  sessionId?: string;
  protocolVersion?: string;
  serverInfo?: { name?: string; version?: string };
}

export class McpClientService {
  private readonly sessions = new Map<string, SessionState>();
  private readonly opts: {
    resolveHeaders?: (serverId: string) => Promise<Record<string, string>>;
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

  clearSession(serverId: string): void {
    this.sessions.delete(serverId);
  }

  disposeServer(serverId: string): void {
    this.sessions.delete(serverId);
  }

  getProtocolVersion(serverId: string): string | undefined {
    return this.sessions.get(serverId)?.protocolVersion;
  }

  getProtocolMode(serverId: string): McpProtocolMode | undefined {
    return this.sessions.get(serverId)?.mode;
  }

  getServerInfo(serverId: string): { name?: string; version?: string } | undefined {
    return this.sessions.get(serverId)?.serverInfo;
  }

  async ensureInitialized(server: McpServerEndpoint, authToken: string | undefined, signal?: AbortSignal): Promise<void> {
    const existing = this.sessions.get(server.id);
    if (existing !== undefined) return;
    const headers = await this.opts.resolveHeaders?.(server.id);
    if (detectOAuthProviderProfile(server.url) === 'google_workspace') {
      const { result } = await mcpRequest({
        url: server.url,
        method: 'server/discover',
        protocolVersion: MCP_STATELESS_PROTOCOL_VERSION,
        supportsElicitation: true,
        authToken,
        headers,
        signal,
        timeoutMs: this.opts.timeoutMs,
        fetchImpl: this.opts.fetchImpl,
      });
      this.sessions.set(server.id, {
        mode: 'stateless',
        protocolVersion: MCP_STATELESS_PROTOCOL_VERSION,
        serverInfo: extractStatelessServerInfo(result as McpDiscoverResult),
      });
      return;
    }

    try {
      const res = await mcpRequest({
        url: server.url,
        method: 'initialize',
        authToken,
        headers,
        signal,
        timeoutMs: this.opts.timeoutMs,
        fetchImpl: this.opts.fetchImpl,
      });
      const result = res.result as McpInitializeResult | undefined;
      const protocolVersion = typeof result?.protocolVersion === 'string' ? result.protocolVersion : undefined;
      this.sessions.set(server.id, {
        mode: 'stateful',
        sessionId: res.sessionId,
        protocolVersion,
        serverInfo: result?.serverInfo,
      });
    } catch (err) {
      if (err instanceof McpError && err.rpcCode === -32601) {
        const res = await mcpRequest({
          url: server.url,
          method: 'server/discover',
          protocolVersion: MCP_STATELESS_PROTOCOL_VERSION,
          supportsElicitation: true,
          authToken,
          headers,
          signal,
          timeoutMs: this.opts.timeoutMs,
          fetchImpl: this.opts.fetchImpl,
        });
        this.sessions.set(server.id, {
          mode: 'stateless',
          protocolVersion: MCP_STATELESS_PROTOCOL_VERSION,
          serverInfo: extractStatelessServerInfo(res.result as McpDiscoverResult),
        });
        return;
      }
      throw err;
    }
  }

  async listTools(
    server: McpServerEndpoint,
    authToken: string | undefined,
    signal?: AbortSignal,
  ): Promise<McpToolDefinition[]> {
    return this.withSessionRetry(server, authToken, signal, async (session) => {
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
        if (session.mode === 'stateless') {
          params._meta = buildStatelessMeta(true);
        }
        const { result } = await mcpRequest({
          url: server.url,
          method: 'tools/list',
          params,
          protocolVersion: session.mode === 'stateless' ? MCP_STATELESS_PROTOCOL_VERSION : MCP_PROTOCOL_VERSION,
          authToken,
          headers: await this.opts.resolveHeaders?.(server.id),
          sessionId: session.mode === 'stateful' ? session.sessionId : undefined,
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

  async callTool(
    server: McpServerEndpoint,
    authToken: string | undefined,
    name: string,
    args: unknown,
    signal?: AbortSignal,
    opts?: McpCallToolOptions,
  ): Promise<McpCallResult> {
    await this.ensureInitialized(server, authToken, signal);
    const session = this.sessions.get(server.id)!;

    const sendCall = async (activeSession: SessionState): Promise<McpCallResult> => {
      const params: Record<string, unknown> = { name };
      if (typeof args === 'object' && args !== null) params.arguments = args;
      if (opts?.requestState !== undefined) {
        params.requestState = opts.requestState;
      }
      if (opts?.inputResponses !== undefined) {
        params.inputResponses = opts.inputResponses;
      }
      if (activeSession.mode === 'stateless') {
        params._meta = buildStatelessMeta(opts?.supportsElicitation ?? false);
      }
      const { result } = await mcpRequest({
        url: server.url,
        method: 'tools/call',
        params,
        protocolVersion: activeSession.mode === 'stateless' ? MCP_STATELESS_PROTOCOL_VERSION : MCP_PROTOCOL_VERSION,
        authToken,
        headers: await this.opts.resolveHeaders?.(server.id),
        sessionId: activeSession.mode === 'stateful' ? activeSession.sessionId : undefined,
        signal,
        timeoutMs: this.opts.timeoutMs,
        fetchImpl: this.opts.fetchImpl,
      });
      if (result === null || typeof result !== 'object') throw new McpError('tools/call 响应非法', 'invalid_response');
      return result as McpCallResult;
    };

    if (session.mode === 'stateless' || opts?.requestState !== undefined) {
      return sendCall(session);
    }

    try {
      return await sendCall(session);
    } catch (err) {
      if (err instanceof McpError && err.status === 404) {
        this.sessions.delete(server.id);
        await this.ensureInitialized(server, authToken, signal);
        const retried = this.sessions.get(server.id)!;
        return await sendCall(retried);
      }
      throw err;
    }
  }

  private async withSessionRetry<T>(
    server: McpServerEndpoint,
    authToken: string | undefined,
    signal: AbortSignal | undefined,
    fn: (session: SessionState) => Promise<T>,
  ): Promise<T> {
    await this.ensureInitialized(server, authToken, signal);
    const session = this.sessions.get(server.id)!;
    if (session.mode === 'stateless') {
      return fn(session);
    }
    try {
      return await fn(session);
    } catch (err) {
      if (err instanceof McpError && err.status === 404) {
        this.sessions.delete(server.id);
        await this.ensureInitialized(server, authToken, signal);
        const retried = this.sessions.get(server.id)!;
        return await fn(retried);
      }
      throw err;
    }
  }
}
