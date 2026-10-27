import { createHash, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, unlinkSync } from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { PrivateToolRuntimeError, PrivateToolRuntimeService } from './service.js';

export interface PrivateToolRuntimeServerOptions {
  service: PrivateToolRuntimeService;
  serviceToken: string;
  maxRequestBytes?: number;
  chmodSocket?: (path: string, mode: number) => void;
}

export class PrivateToolRuntimeServer {
  readonly server: http.Server;
  private readonly maxRequestBytes: number;

  constructor(private readonly options: PrivateToolRuntimeServerOptions) {
    if (options.serviceToken.length < 16) throw new Error('tool runtime token must be at least 16 characters');
    this.maxRequestBytes = options.maxRequestBytes ?? 256 * 1024;
    this.server = http.createServer((req, res) => { void this.route(req, res); });
  }

  listen(socketPath: string): Promise<void> {
    removeStaleSocket(socketPath);
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(socketPath, () => {
        try {
          (this.options.chmodSocket ?? ((path, mode) => chmodSync(path, mode)))(socketPath, 0o660);
          this.server.off('error', reject);
          resolve();
        } catch (error) { this.server.close(); reject(error); }
      });
    });
  }

  close(): Promise<void> {
    return new Promise((resolve, reject) => this.server.close((error) => error === undefined ? resolve() : reject(error)));
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (!authorized(req, this.options.serviceToken)) return json(res, 401, { error: { code: 'authentication_error', message: 'unauthorized' } });
      if (req.method !== 'POST') return json(res, 404, { error: { code: 'not_found', message: 'not found' } });
      const body = await readJson(req, this.maxRequestBytes) as Record<string, unknown>;
      const generationId = id(body.generation_id);
      const agentId = id(body.agent_id);
      if (generationId === undefined || agentId === undefined) throw new PrivateToolRuntimeError('validation_error', 'invalid context ids');
      if (req.url === '/v1/tools/list') return json(res, 200, { tools: this.options.service.list(generationId, agentId) });
      if (req.url === '/v1/tools/call') {
        const externalToolCallId = safeCallId(body.tool_call_id);
        const toolName = safeToolName(body.tool_name);
        if (externalToolCallId === undefined || toolName === undefined) throw new PrivateToolRuntimeError('validation_error', 'invalid tool call');
        const controller = new AbortController();
        req.once('aborted', () => controller.abort());
        res.once('close', () => { if (!res.writableEnded) controller.abort(); });
        const result = await this.options.service.call({
          generationId, agentId, externalToolCallId, toolName, arguments: body.arguments, signal: controller.signal,
        });
        return json(res, 200, result);
      }
      return json(res, 404, { error: { code: 'not_found', message: 'not found' } });
    } catch (error) {
      if (error instanceof PayloadTooLargeError) return json(res, 413, { error: { code: 'payload_too_large', message: 'request too large' } });
      if (error instanceof PrivateToolRuntimeError) return json(res, error.status, { error: { code: error.code, message: error.message } });
      return json(res, 400, { error: { code: 'validation_error', message: 'invalid request' } });
    }
  }
}

class PayloadTooLargeError extends Error {}
async function readJson(req: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.byteLength;
    if (size > limit) throw new PayloadTooLargeError();
    chunks.push(bytes);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}
function authorized(req: IncomingMessage, token: string): boolean {
  const provided = req.headers.authorization?.replace(/^Bearer /u, '') ?? '';
  return timingSafeEqual(createHash('sha256').update(provided).digest(), createHash('sha256').update(token).digest());
}
function json(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/u;
function id(value: unknown): string | undefined { return typeof value === 'string' && ULID.test(value) ? value : undefined; }
function safeCallId(value: unknown): string | undefined {
  return typeof value === 'string' && value.length >= 1 && value.length <= 128 && /^[A-Za-z0-9._:-]+$/u.test(value) ? value : undefined;
}
function safeToolName(value: unknown): string | undefined {
  return typeof value === 'string' && value.length >= 1 && value.length <= 128 && /^[A-Za-z0-9_.:-]+$/u.test(value) ? value : undefined;
}
function removeStaleSocket(path: string): void {
  if (process.platform === 'win32' || !existsSync(path)) return;
  if (!lstatSync(path).isSocket()) throw new Error('tool runtime path exists and is not a socket');
  unlinkSync(path);
}
