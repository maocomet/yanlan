import http from 'node:http';
import type { RuntimeToolDeclaration } from '../runtime/types.js';
import type { BridgeToolCallResult } from './generation-registry.js';

export class PrivateToolRuntimeClientError extends Error {
  constructor(readonly code: string, message: string, readonly status?: number) { super(message); }
}

export interface PrivateToolRuntimeClientOptions {
  socketPath: string;
  serviceToken: string;
  generationId: string;
  agentId: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

export class PrivateToolRuntimeClient {
  constructor(private readonly options: PrivateToolRuntimeClientOptions) {}

  async list(signal?: AbortSignal): Promise<RuntimeToolDeclaration[]> {
    const value = await this.post('/v1/tools/list', {}, signal) as { tools?: unknown };
    if (!Array.isArray(value.tools)) throw new PrivateToolRuntimeClientError('invalid_response', 'invalid tools/list response');
    return value.tools as RuntimeToolDeclaration[];
  }

  call(toolCallId: string, toolName: string, args: unknown, signal?: AbortSignal): Promise<BridgeToolCallResult> {
    return this.post('/v1/tools/call', { tool_call_id: toolCallId, tool_name: toolName, arguments: args }, signal, this.options.timeoutMs ?? 180_000) as Promise<BridgeToolCallResult>;
  }

  private post(path: string, extra: Record<string, unknown>, signal?: AbortSignal, timeoutMs = this.options.timeoutMs ?? 30_000): Promise<unknown> {
    const body = Buffer.from(JSON.stringify({
      generation_id: this.options.generationId, agent_id: this.options.agentId, ...extra,
    }));
    return new Promise((resolve, reject) => {
      const req = http.request({
        socketPath: this.options.socketPath, path, method: 'POST', signal,
        headers: { Authorization: `Bearer ${this.options.serviceToken}`, 'Content-Type': 'application/json', 'Content-Length': String(body.byteLength) },
      }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.byteLength;
          if (size > (this.options.maxResponseBytes ?? 512 * 1024)) req.destroy(new Error('response too large'));
          else chunks.push(chunk);
        });
        res.on('end', () => {
          let parsed: unknown;
          try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown; }
          catch { return reject(new PrivateToolRuntimeClientError('invalid_response', 'invalid backend response', res.statusCode)); }
          if ((res.statusCode ?? 500) >= 400) {
            const error = typeof parsed === 'object' && parsed !== null ? (parsed as { error?: { code?: unknown; message?: unknown } }).error : undefined;
            return reject(new PrivateToolRuntimeClientError(
              typeof error?.code === 'string' ? error.code : 'backend_error',
              typeof error?.message === 'string' ? error.message : 'backend request failed', res.statusCode,
            ));
          }
          resolve(parsed);
        });
      });
      req.setTimeout(timeoutMs, () => req.destroy(new Error('tool runtime timeout')));
      req.on('error', (error) => reject(error instanceof PrivateToolRuntimeClientError ? error : new PrivateToolRuntimeClientError('backend_unavailable', 'tool runtime unavailable')));
      req.end(body);
    });
  }
}
