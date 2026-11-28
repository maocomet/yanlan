import { sanitizeStderr } from '../cc-worker/stderr.js';
import { isAbsolute } from 'node:path';
import type { RuntimeToolDeclaration } from '../runtime/types.js';
import { PrivateToolRuntimeClient, PrivateToolRuntimeClientError } from './private-client.js';

export const MCP_PROTOCOL_VERSIONS = ['2025-06-18', '2024-11-05'] as const;
type RpcId = string | number | null;
type InitializationState = 'new' | 'awaiting_initialized' | 'initialized';
interface RpcRequest { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown }
interface RpcResponse { jsonrpc: '2.0'; id: RpcId; result?: unknown; error?: { code: number; message: string; data?: unknown } }

export interface McpBridgeBackend {
  list(signal?: AbortSignal): Promise<RuntimeToolDeclaration[]>;
  call(toolCallId: string, toolName: string, args: unknown, signal?: AbortSignal): Promise<{ status: 'completed' | 'failed'; result?: unknown; error?: { code: string; message: string } }>;
}

export class McpStdioBridge {
  private initializationState: InitializationState = 'new';
  private readonly pending = new Map<string, AbortController>();

  constructor(private readonly backend: McpBridgeBackend) {}

  async dispatch(raw: unknown): Promise<RpcResponse | undefined> {
    const request = object(raw) as RpcRequest | undefined;
    const hasId = request !== undefined && Object.prototype.hasOwnProperty.call(request, 'id');
    const id = rpcId(request?.id);
    const method = typeof request?.method === 'string' ? request.method : undefined;
    if (request?.jsonrpc !== '2.0' || method === undefined) return error(id, -32600, 'Invalid Request');
    if (!hasId) {
      this.notification(method, object(request.params));
      return undefined;
    }
    if (id === null) return error(null, -32600, 'Request id must be a string or number');
    if (method === 'initialize') return this.initialize(id, object(request.params));
    if (this.initializationState !== 'initialized') return error(id, -32002, 'Server not initialized');
    if (method === 'tools/list') {
      try {
        const tools = await this.backend.list();
        return ok(id, { tools: tools.map(toMcpTool) });
      } catch (cause) { return backendError(id, cause); }
    }
    if (method === 'tools/call') return this.call(id, object(request.params));
    return error(id, -32601, 'Method not found');
  }

  private notification(method: string, params: Record<string, unknown> | undefined): void {
    if (method === 'notifications/initialized') {
      if (this.initializationState === 'awaiting_initialized') this.initializationState = 'initialized';
      return;
    }
    if (method === 'notifications/cancelled') {
      const cancelledId = rpcId(params?.requestId);
      if (this.initializationState === 'initialized' && cancelledId !== null) this.pending.get(rpcIdKey(cancelledId))?.abort();
    }
  }

  private initialize(id: RpcId, params: Record<string, unknown> | undefined): RpcResponse {
    if (this.initializationState !== 'new') return error(id, -32600, 'Initialize request already received');
    const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '';
    if (requested === '') return error(id, -32602, 'Invalid protocol version');
    const negotiated = (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested) ? requested : MCP_PROTOCOL_VERSIONS[0];
    this.initializationState = 'awaiting_initialized';
    return ok(id, {
      protocolVersion: negotiated,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'yanlan-mcp-bridge', version: '0.2-gate7-r2' },
    });
  }

  private async call(id: Exclude<RpcId, null>, params: Record<string, unknown> | undefined): Promise<RpcResponse> {
    const name = typeof params?.name === 'string' ? params.name : '';
    if (name === '' || name.length > 128) return error(id, -32602, 'Invalid tool name');
    const controller = new AbortController();
    const key = rpcIdKey(id);
    if (this.pending.has(key)) return error(id, -32600, 'Request id is already in flight');
    this.pending.set(key, controller);
    try {
      const result = await this.backend.call(`mcp:${key}`, name, params?.arguments, controller.signal);
      const value = result.status === 'completed' ? result.result : result.error;
      return ok(id, {
        content: [{ type: 'text', text: safeJson(value) }],
        ...(result.status === 'failed' ? { isError: true } : {}),
      });
    } catch (cause) { return backendError(id, cause); }
    finally { this.pending.delete(key); }
  }
}

export interface RunMcpBridgeOptions {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  errorOutput?: NodeJS.WritableStream;
  maxLineBytes?: number;
}

/** Newline-delimited JSON-RPC. Stdout is protocol-only; diagnostics use sanitized stderr. */
export async function runMcpBridge(bridge: McpStdioBridge, options: RunMcpBridgeOptions = {}): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const errorOutput = options.errorOutput ?? process.stderr;
  const max = options.maxLineBytes ?? 512 * 1024;
  let buffered = Buffer.alloc(0);
  const pending = new Set<Promise<void>>();
  const dispatch = (request: unknown): void => {
    const task = bridge.dispatch(request).then((response) => {
      if (response !== undefined) output.write(`${JSON.stringify(response)}\n`);
    }, () => {
      errorOutput.write(`${sanitizeStderr('yanlan-mcp-bridge internal error')}\n`);
      output.write(`${JSON.stringify(error(rpcId(object(request)?.id), -32603, 'Internal error'))}\n`);
    }).finally(() => pending.delete(task));
    pending.add(task);
  };
  for await (const chunk of input) {
    buffered = Buffer.concat([buffered, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)]);
    if (buffered.byteLength > max && !buffered.includes(0x0a)) {
      output.write(`${JSON.stringify(error(null, -32700, 'JSON-RPC message too large'))}\n`);
      buffered = Buffer.alloc(0);
      continue;
    }
    let newline: number;
    while ((newline = buffered.indexOf(0x0a)) >= 0) {
      const line = buffered.subarray(0, newline);
      buffered = buffered.subarray(newline + 1);
      if (line.byteLength === 0) continue;
      if (line.byteLength > max) { output.write(`${JSON.stringify(error(null, -32700, 'JSON-RPC message too large'))}\n`); continue; }
      let request: unknown;
      try { request = JSON.parse(line.toString('utf8')) as unknown; }
      catch { output.write(`${JSON.stringify(error(null, -32700, 'Parse error'))}\n`); continue; }
      dispatch(request);
    }
  }
  if (buffered.byteLength > 0) output.write(`${JSON.stringify(error(null, -32700, 'Truncated JSON-RPC message'))}\n`);
  await Promise.allSettled([...pending]);
}

export function createMcpBridgeFromEnv(env: NodeJS.ProcessEnv = process.env, argv = process.argv.slice(2)): McpStdioBridge {
  const socketArg = argv.indexOf('--socket');
  const socketPath = socketArg >= 0 ? argv[socketArg + 1] : env.YANLAN_TOOL_RUNTIME_SOCKET;
  const token = env.YANLAN_TOOL_RUNTIME_TOKEN;
  const generationId = env.YANLAN_GENERATION_ID;
  const agentId = env.YANLAN_AGENT_ID;
  if (socketPath === undefined || socketPath === '' || token === undefined || token.length < 16 || generationId === undefined || agentId === undefined) {
    throw new Error('yanlan-mcp-bridge configuration missing');
  }
  if ((process.platform !== 'win32' && !isAbsolute(socketPath)) || !/^[0-9A-HJKMNP-TV-Z]{26}$/u.test(generationId) || !/^[0-9A-HJKMNP-TV-Z]{26}$/u.test(agentId)) {
    throw new Error('yanlan-mcp-bridge context is invalid');
  }
  return new McpStdioBridge(new PrivateToolRuntimeClient({ socketPath, serviceToken: token, generationId, agentId }));
}

function toMcpTool(tool: RuntimeToolDeclaration): Record<string, unknown> {
  return {
    name: tool.name,
    ...(tool.description === undefined ? {} : { description: tool.description }),
    inputSchema: tool.parameters ?? { type: 'object', additionalProperties: false },
    ...(tool.read_only_hint === undefined ? {} : { annotations: { readOnlyHint: tool.read_only_hint } }),
  };
}
function backendError(id: RpcId, cause: unknown): RpcResponse {
  if (cause instanceof PrivateToolRuntimeClientError) {
    const code = cause.code === 'approval_required' ? -32003 : cause.code === 'provider_overloaded' ? -32029 : -32001;
    return error(id, code, cause.message, { code: cause.code });
  }
  return error(id, -32000, 'Backend unavailable');
}
function ok(id: RpcId, result: unknown): RpcResponse { return { jsonrpc: '2.0', id, result }; }
function error(id: RpcId, code: number, message: string, data?: unknown): RpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } };
}
function rpcId(value: unknown): RpcId { return typeof value === 'string' || typeof value === 'number' || value === null ? value : null; }
function rpcIdKey(id: Exclude<RpcId, null>): string { return typeof id === 'number' ? `n:${id}` : `s:${id}`; }
function object(value: unknown): Record<string, unknown> | undefined { return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined; }
function safeJson(value: unknown): string { try { return JSON.stringify(value ?? null); } catch { return 'null'; } }
