import http from 'node:http';
import { isAbsolute } from 'node:path';
import { sanitizeStderr } from '../cc-worker/stderr.js';
import type { BridgeToolCallResult } from '../mcp-bridge/generation-registry.js';
import type { RuntimeToolDeclaration } from '../runtime/types.js';

export const KIRO_MCP_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const;

type RpcId = string | number | null;
type InitState = 'new' | 'awaiting_initialized' | 'initialized';

interface RpcResponse {
  jsonrpc: '2.0';
  id: RpcId;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface KiroBridgeClientBackend {
  list(signal?: AbortSignal): Promise<RuntimeToolDeclaration[]>;
  call(toolName: string, args: unknown, signal?: AbortSignal): Promise<BridgeToolCallResult>;
}

export class KiroBridgeBackendError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

export class UdsKiroBridgeClient implements KiroBridgeClientBackend {
  constructor(
    private readonly opts: {
      socketPath: string;
      handleId: string;
      token: string;
      timeoutMs?: number;
      maxResponseBytes?: number;
    },
  ) {}

  async list(signal?: AbortSignal): Promise<RuntimeToolDeclaration[]> {
    const res = (await this.post('/v1/kiro-bridge/list', {}, signal, 30_000)) as { tools?: unknown };
    if (!Array.isArray(res.tools)) {
      throw new KiroBridgeBackendError('invalid_response', 'invalid tools/list payload');
    }
    return res.tools as RuntimeToolDeclaration[];
  }

  call(toolName: string, args: unknown, signal?: AbortSignal): Promise<BridgeToolCallResult> {
    return this.post(
      '/v1/kiro-bridge/call',
      { tool_name: toolName, arguments: args },
      signal,
      this.opts.timeoutMs ?? 180_000,
    ) as Promise<BridgeToolCallResult>;
  }

  private post(
    path: string,
    extra: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs = 30_000,
  ): Promise<unknown> {
    const body = Buffer.from(JSON.stringify({ handle_id: this.opts.handleId, ...extra }), 'utf8');
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          socketPath: this.opts.socketPath,
          path,
          method: 'POST',
          signal,
          headers: {
            Authorization: `Bearer ${this.opts.token}`,
            'Content-Type': 'application/json',
            'Content-Length': String(body.byteLength),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          const maxBytes = this.opts.maxResponseBytes ?? 512 * 1024;
          res.on('data', (chunk: Buffer) => {
            size += chunk.byteLength;
            if (size > maxBytes) {
              req.destroy(new Error('bridge response too large'));
            } else {
              chunks.push(chunk);
            }
          });
          res.on('end', () => {
            let parsed: unknown;
            try {
              parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
            } catch {
              reject(new KiroBridgeBackendError('invalid_response', 'invalid backend response', res.statusCode));
              return;
            }
            if ((res.statusCode ?? 500) >= 400) {
              const errObj =
                typeof parsed === 'object' && parsed !== null
                  ? (parsed as { error?: { code?: unknown; message?: unknown } }).error
                  : undefined;
              reject(
                new KiroBridgeBackendError(
                  typeof errObj?.code === 'string' ? errObj.code : 'backend_error',
                  typeof errObj?.message === 'string' ? errObj.message : 'backend request failed',
                  res.statusCode,
                ),
              );
              return;
            }
            resolve(parsed);
          });
        },
      );
      req.setTimeout(timeoutMs, () => req.destroy(new Error('kiro bridge request timeout')));
      req.on('error', (err) => {
        reject(
          err instanceof KiroBridgeBackendError
            ? err
            : new KiroBridgeBackendError('backend_unavailable', 'kiro bridge backend unavailable'),
        );
      });
      req.end(body);
    });
  }
}

function asObj(val: unknown): Record<string, unknown> | undefined {
  return typeof val === 'object' && val !== null && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : undefined;
}

function parseRpcId(val: unknown): RpcId {
  return typeof val === 'string' || typeof val === 'number' || val === null ? val : null;
}

function rpcIdKey(id: Exclude<RpcId, null>): string {
  return typeof id === 'number' ? `n:${id}` : `s:${id}`;
}

function ok(id: RpcId, result: unknown): RpcResponse {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id: RpcId, code: number, message: string, data?: unknown): RpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } };
}

function safeJson(val: unknown): string {
  try {
    return JSON.stringify(val ?? null);
  } catch {
    return 'null';
  }
}

function toMcpTool(tool: RuntimeToolDeclaration): Record<string, unknown> {
  const schema =
    typeof tool.parameters === 'object' && tool.parameters !== null && !Array.isArray(tool.parameters)
      ? tool.parameters
      : { type: 'object', additionalProperties: false };
  return {
    name: tool.name,
    ...(tool.description === undefined ? {} : { description: tool.description }),
    inputSchema: schema,
    ...(tool.read_only_hint === undefined ? {} : { annotations: { readOnlyHint: tool.read_only_hint } }),
  };
}

export class KiroMcpStdioBridge {
  private initState: InitState = 'new';
  private readonly inflight = new Map<string, AbortController>();

  constructor(private readonly backend: KiroBridgeClientBackend) {}

  async dispatch(raw: unknown): Promise<RpcResponse | undefined> {
    const req = asObj(raw);
    const hasId = req !== undefined && Object.prototype.hasOwnProperty.call(req, 'id');
    const id = parseRpcId(req?.id);
    const method = typeof req?.method === 'string' ? req.method : undefined;
    if (req?.jsonrpc !== '2.0' || method === undefined) {
      return rpcError(id, -32600, 'Invalid Request');
    }
    if (!hasId) {
      this.handleNotification(method, asObj(req.params));
      return undefined;
    }
    if (id === null) {
      return rpcError(null, -32600, 'Request id must be a string or number');
    }
    if (method === 'initialize') {
      return this.handleInitialize(id, asObj(req.params));
    }
    if (method === 'ping') {
      return ok(id, {});
    }
    if (method === 'server/discover') {
      return rpcError(id, -32601, 'Method not found');
    }
    if (this.initState !== 'initialized') {
      return rpcError(id, -32002, 'Server not initialized');
    }
    if (method === 'tools/list') {
      try {
        const tools = await this.backend.list();
        return ok(id, { tools: tools.map(toMcpTool) });
      } catch (err) {
        return this.mapBackendError(id, err);
      }
    }
    if (method === 'tools/call') {
      return this.handleToolsCall(id, asObj(req.params));
    }
    return rpcError(id, -32601, 'Method not found');
  }

  private handleNotification(method: string, params: Record<string, unknown> | undefined): void {
    if (method === 'notifications/initialized') {
      if (this.initState === 'awaiting_initialized') {
        this.initState = 'initialized';
      }
      return;
    }
    if (method === 'notifications/cancelled') {
      const targetId = parseRpcId(params?.requestId);
      if (targetId !== null) {
        this.inflight.get(rpcIdKey(targetId))?.abort();
      }
    }
  }

  private handleInitialize(id: RpcId, params: Record<string, unknown> | undefined): RpcResponse {
    if (this.initState !== 'new') {
      return rpcError(id, -32600, 'Initialize request already received');
    }
    const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '';
    if (requested === '') {
      return rpcError(id, -32602, 'Invalid protocol version');
    }
    const protocolVersion = (KIRO_MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
      ? requested
      : KIRO_MCP_PROTOCOL_VERSIONS[0];
    this.initState = 'awaiting_initialized';
    return ok(id, {
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'yanlan-mcp-bridge', version: '0.3-kiro-p2a' },
    });
  }

  private async handleToolsCall(
    id: Exclude<RpcId, null>,
    params: Record<string, unknown> | undefined,
  ): Promise<RpcResponse> {
    const toolName = typeof params?.name === 'string' ? params.name : '';
    if (toolName === '' || toolName.length > 128) {
      return rpcError(id, -32602, 'Invalid tool name');
    }
    const key = rpcIdKey(id);
    if (this.inflight.has(key)) {
      return rpcError(id, -32600, 'Request id is already in flight');
    }
    const controller = new AbortController();
    this.inflight.set(key, controller);
    try {
      const res = await this.backend.call(toolName, params?.arguments, controller.signal);
      if (res.status === 'completed') {
        const envelope = {
          untrusted_tool_data: true,
          tool: toolName,
          data: res.result ?? null,
        };
        return ok(id, {
          content: [{ type: 'text', text: safeJson(envelope) }],
        });
      }
      const errEnvelope = {
        untrusted_tool_data: true,
        tool: toolName,
        error: res.error ?? { code: 'tool_error', message: 'tool execution failed' },
      };
      return ok(id, {
        content: [{ type: 'text', text: safeJson(errEnvelope) }],
        isError: true,
      });
    } catch (err) {
      if (err instanceof KiroBridgeBackendError) {
        const errEnvelope = {
          untrusted_tool_data: true,
          tool: toolName,
          error: { code: err.code, message: err.message },
        };
        return ok(id, {
          content: [{ type: 'text', text: safeJson(errEnvelope) }],
          isError: true,
        });
      }
      return this.mapBackendError(id, err);
    } finally {
      this.inflight.delete(key);
    }
  }

  private mapBackendError(id: RpcId, err: unknown): RpcResponse {
    if (err instanceof KiroBridgeBackendError) {
      const code =
        err.code === 'forbidden' || err.code === 'permission_not_granted' || err.code === 'tool_revoked'
          ? -32003
          : err.code === 'tool_round_limit' || err.code === 'provider_overloaded'
            ? -32029
            : -32001;
      return rpcError(id, code, err.message, { code: err.code });
    }
    return rpcError(id, -32000, 'Bridge backend unavailable');
  }
}

export async function runKiroMcpStdioBridge(
  bridge: KiroMcpStdioBridge,
  options: {
    input?: NodeJS.ReadableStream;
    output?: NodeJS.WritableStream;
    errorOutput?: NodeJS.WritableStream;
    maxLineBytes?: number;
  } = {},
): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const errorOutput = options.errorOutput ?? process.stderr;
  const max = options.maxLineBytes ?? 512 * 1024;

  let buffered = Buffer.alloc(0);
  const pending = new Set<Promise<void>>();

  const dispatchLine = (request: unknown): void => {
    const task = bridge
      .dispatch(request)
      .then(
        (response) => {
          if (response !== undefined) {
            output.write(`${JSON.stringify(response)}\n`);
          }
        },
        () => {
          errorOutput.write(`${sanitizeStderr('yanlan-kiro-mcp-bridge internal error')}\n`);
          output.write(`${JSON.stringify(rpcError(parseRpcId(asObj(request)?.id), -32603, 'Internal error'))}\n`);
        },
      )
      .finally(() => {
        pending.delete(task);
      });
    pending.add(task);
  };

  for await (const chunk of input) {
    buffered = Buffer.concat([buffered, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)]);
    if (buffered.byteLength > max && !buffered.includes(0x0a)) {
      output.write(`${JSON.stringify(rpcError(null, -32700, 'JSON-RPC message too large'))}\n`);
      buffered = Buffer.alloc(0);
      continue;
    }
    let newline: number;
    while ((newline = buffered.indexOf(0x0a)) >= 0) {
      const line = buffered.subarray(0, newline);
      buffered = buffered.subarray(newline + 1);
      if (line.byteLength === 0) continue;
      if (line.byteLength > max) {
        output.write(`${JSON.stringify(rpcError(null, -32700, 'JSON-RPC message too large'))}\n`);
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line.toString('utf8')) as unknown;
      } catch {
        output.write(`${JSON.stringify(rpcError(null, -32700, 'Parse error'))}\n`);
        continue;
      }
      dispatchLine(parsed);
    }
  }

  if (buffered.byteLength > 0) {
    output.write(`${JSON.stringify(rpcError(null, -32700, 'Truncated JSON-RPC message'))}\n`);
  }
  await Promise.allSettled([...pending]);
}

export function createKiroMcpBridgeFromEnv(env: NodeJS.ProcessEnv = process.env): KiroMcpStdioBridge {
  const socketPath = env.YANLAN_KIRO_BRIDGE_SOCKET;
  const handleId = env.YANLAN_KIRO_BRIDGE_HANDLE;
  const token = env.YANLAN_KIRO_BRIDGE_TOKEN;
  if (!socketPath || !handleId || !token || token.length < 32) {
    throw new Error('yanlan-kiro-mcp-bridge configuration missing');
  }
  if ((process.platform !== 'win32' && !isAbsolute(socketPath)) || !/^[a-f0-9]{24}$/u.test(handleId)) {
    throw new Error('yanlan-kiro-mcp-bridge context invalid');
  }
  return new KiroMcpStdioBridge(new UdsKiroBridgeClient({ socketPath, handleId, token }));
}
