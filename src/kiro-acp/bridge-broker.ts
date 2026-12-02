import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, unlinkSync } from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BridgeToolCallResult } from '../mcp-bridge/generation-registry.js';
import { PrivateToolRuntimeError, PrivateToolRuntimeService } from '../mcp-bridge/service.js';
import type { ToolCallRepository } from '../repository/index.js';
import type { RuntimeToolDeclaration } from '../runtime/types.js';
import { MAX_TOOL_ROUNDS } from '../tools/types.js';
import { hashToolArguments } from './protocol.js';

export interface KiroSessionHandle {
  handleId: string;
  token: string;
}

export interface KiroBridgeActiveTurnInput {
  generationId: string;
  agentId: string;
  conversationId: string;
  kiroSessionId?: string | null;
  allowedToolNames: ReadonlySet<string>;
  maxToolCalls?: number;
  checkLiveAuthorization?: (toolName: string, args?: unknown) => Promise<boolean>;
}

interface PermissionTicket {
  toolCallId: string;
  toolName: string;
  argsHash: string;
  kiroSessionId: string | null;
  consumed: boolean;
}

interface ActiveTurnState {
  generationId: string;
  agentId: string;
  conversationId: string;
  kiroSessionId: string | null;
  allowedToolNames: ReadonlySet<string>;
  tickets: PermissionTicket[];
  toolCallCount: number;
  maxToolCalls: number;
  abortController: AbortController;
  checkLiveAuthorization?: (toolName: string, args?: unknown) => Promise<boolean>;
}

interface SessionHandleRecord {
  handleId: string;
  tokenDigest: Buffer;
  agentId: string;
  conversationId: string;
  tools: RuntimeToolDeclaration[];
  revoked: boolean;
  activeTurn: ActiveTurnState | null;
}

export interface KiroToolBridgeBrokerOptions {
  service: PrivateToolRuntimeService;
  toolCallRepo?: Pick<ToolCallRepository, 'findCompletedByKey'>;
  socketDir?: string;
  maxRequestBytes?: number;
}

class PayloadTooLargeError extends Error {}

function sanitizeToolDeclaration(tool: RuntimeToolDeclaration): RuntimeToolDeclaration {
  return {
    name: tool.name,
    ...(tool.description === undefined ? {} : { description: tool.description }),
    ...(tool.parameters === undefined ? {} : { parameters: tool.parameters }),
    ...(tool.read_only_hint === undefined ? {} : { read_only_hint: tool.read_only_hint }),
  };
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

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

function anySignal(signals: AbortSignal[]): AbortSignal {
  if (signals.length === 1) return signals[0]!;
  const controller = new AbortController();
  for (const signal of signals) {
    if (signal.aborted) {
      controller.abort();
      break;
    }
    signal.addEventListener('abort', () => controller.abort(), { once: true });
  }
  return controller.signal;
}

function removeSocketIfExists(socketPath: string): void {
  if (process.platform === 'win32' || !existsSync(socketPath)) return;
  try {
    if (lstatSync(socketPath).isSocket()) {
      unlinkSync(socketPath);
    }
  } catch {
    // ignore cleanup failure
  }
}

/**
 * Isolated local UDS broker connecting Kiro's stdio MCP bridge child process to
 * Yanlan's PrivateToolRuntimeService + BridgeGenerationRegistry.
 *
 * Security model:
 * - Each Kiro session gets an unguessable per-session handleId + bearer token.
 * - Tools/call is accepted ONLY while an active generation turn is bound to that handle,
 *   is not aborted, passes live authorization, and holds an unconsumed one-shot
 *   permission ticket minted by KiroProcessManager's strict session/request_permission gate.
 * - Model arguments cannot override server-bound agentId, conversationId, or generationId.
 */
export class KiroToolBridgeBroker {
  private readonly handles = new Map<string, SessionHandleRecord>();
  private readonly server: http.Server;
  private readonly socketDir: string;
  private readonly maxRequestBytes: number;
  private socketPath: string | null = null;
  private startPromise: Promise<string> | null = null;

  constructor(private readonly options: KiroToolBridgeBrokerOptions) {
    this.socketDir = options.socketDir ?? tmpdir();
    this.maxRequestBytes = options.maxRequestBytes ?? 256 * 1024;
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
  }

  getSocketPath(): string | null {
    return this.socketPath;
  }

  async start(): Promise<string> {
    if (this.socketPath !== null) return this.socketPath;
    if (this.startPromise !== null) return this.startPromise;

    const candidatePath = join(this.socketDir, `yl-kiro-${process.pid}-${randomBytes(4).toString('hex')}.sock`);
    removeSocketIfExists(candidatePath);

    this.startPromise = new Promise<string>((resolve, reject) => {
      const onError = (err: Error) => {
        this.startPromise = null;
        reject(err);
      };
      this.server.once('error', onError);
      this.server.listen(candidatePath, () => {
        this.server.off('error', onError);
        try {
          if (process.platform !== 'win32') {
            chmodSync(candidatePath, 0o600);
          }
          this.socketPath = candidatePath;
          resolve(candidatePath);
        } catch (err) {
          this.startPromise = null;
          try {
            this.server.close();
          } catch {
            // ignore
          }
          removeSocketIfExists(candidatePath);
          reject(err);
        }
      });
    });

    return this.startPromise;
  }

  async close(): Promise<void> {
    for (const handle of this.handles.values()) {
      handle.revoked = true;
      handle.activeTurn?.abortController.abort();
      handle.activeTurn = null;
    }
    this.handles.clear();

    const sock = this.socketPath;
    this.socketPath = null;
    this.startPromise = null;

    if (this.server.listening) {
      await new Promise<void>((resolve) => {
        this.server.close(() => resolve());
      });
    }
    if (sock) removeSocketIfExists(sock);
  }

  createSessionHandle(input: {
    agentId: string;
    conversationId: string;
    tools: readonly RuntimeToolDeclaration[];
  }): KiroSessionHandle {
    const handleId = randomBytes(12).toString('hex');
    const token = randomBytes(32).toString('hex');
    this.handles.set(handleId, {
      handleId,
      tokenDigest: sha256(token),
      agentId: input.agentId,
      conversationId: input.conversationId,
      tools: input.tools.map(sanitizeToolDeclaration),
      revoked: false,
      activeTurn: null,
    });
    return { handleId, token };
  }

  revokeSessionHandle(handleId: string): void {
    const rec = this.handles.get(handleId);
    if (!rec) return;
    rec.revoked = true;
    rec.activeTurn?.abortController.abort();
    rec.activeTurn = null;
    this.handles.delete(handleId);
  }

  revokeConversationHandles(conversationId: string, exceptHandleId?: string): void {
    for (const [id, rec] of this.handles.entries()) {
      if (rec.conversationId === conversationId && id !== exceptHandleId) {
        this.revokeSessionHandle(id);
      }
    }
  }

  revokeAllHandles(): void {
    for (const id of [...this.handles.keys()]) {
      this.revokeSessionHandle(id);
    }
  }

  bindActiveTurn(handleId: string, turn: KiroBridgeActiveTurnInput): void {
    const rec = this.handles.get(handleId);
    if (!rec || rec.revoked) {
      throw new Error(`Kiro bridge handle ${handleId} is missing or revoked`);
    }
    if (rec.agentId !== turn.agentId || rec.conversationId !== turn.conversationId) {
      throw new Error('Kiro bridge handle identity mismatch');
    }
    rec.activeTurn = {
      generationId: turn.generationId,
      agentId: turn.agentId,
      conversationId: turn.conversationId,
      kiroSessionId: turn.kiroSessionId ?? null,
      allowedToolNames: new Set(turn.allowedToolNames),
      tickets: [],
      toolCallCount: 0,
      maxToolCalls: turn.maxToolCalls ?? MAX_TOOL_ROUNDS - 1,
      abortController: new AbortController(),
      checkLiveAuthorization: turn.checkLiveAuthorization,
    };
  }

  setActiveTurnSessionId(handleId: string, generationId: string, kiroSessionId: string): void {
    const rec = this.handles.get(handleId);
    if (!rec || !rec.activeTurn || rec.activeTurn.generationId !== generationId) return;
    rec.activeTurn.kiroSessionId = kiroSessionId;
  }

  unbindActiveTurn(handleId: string, generationId: string): void {
    const rec = this.handles.get(handleId);
    if (!rec || !rec.activeTurn || rec.activeTurn.generationId !== generationId) return;
    rec.activeTurn.abortController.abort();
    rec.activeTurn = null;
  }

  abortActiveTurn(generationId: string): void {
    for (const rec of this.handles.values()) {
      if (rec.activeTurn?.generationId === generationId) {
        rec.activeTurn.abortController.abort();
      }
    }
  }

  recordPermissionApproval(
    handleId: string,
    generationId: string,
    toolCallId: string,
    toolName: string,
    argsHash: string,
    kiroSessionId?: string | null,
  ): boolean {
    const rec = this.handles.get(handleId);
    if (!rec || rec.revoked || !rec.activeTurn || rec.activeTurn.generationId !== generationId) {
      return false;
    }
    if (typeof argsHash !== 'string' || !/^[a-f0-9]{64}$/u.test(argsHash)) {
      return false;
    }
    if (!rec.activeTurn.allowedToolNames.has(toolName)) {
      return false;
    }
    if (rec.activeTurn.kiroSessionId && kiroSessionId && rec.activeTurn.kiroSessionId !== kiroSessionId) {
      return false;
    }
    if (rec.activeTurn.tickets.some((t) => t.toolCallId === toolCallId)) {
      return false;
    }
    // Reject ambiguous concurrent identical (toolName, argsHash) approvals before prior call finishes.
    if (rec.activeTurn.tickets.some((t) => !t.consumed && t.toolName === toolName && t.argsHash === argsHash)) {
      return false;
    }
    rec.activeTurn.tickets.push({
      toolCallId,
      toolName,
      argsHash,
      kiroSessionId: kiroSessionId ?? rec.activeTurn.kiroSessionId ?? null,
      consumed: false,
    });
    return true;
  }

  private authenticateHandle(req: IncomingMessage, handleIdRaw: unknown): SessionHandleRecord | null {
    if (typeof handleIdRaw !== 'string' || handleIdRaw === '') return null;
    const rec = this.handles.get(handleIdRaw);
    const provided = req.headers.authorization?.replace(/^Bearer\s+/u, '') ?? '';
    const providedDigest = sha256(provided);
    const expectedDigest = rec?.tokenDigest ?? sha256('');
    const matched = timingSafeEqual(providedDigest, expectedDigest);
    if (!matched || !rec || rec.revoked) return null;
    return rec;
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (req.method !== 'POST') {
        sendJson(res, 404, { error: { code: 'not_found', message: 'not found' } });
        return;
      }
      const bodyRaw = await readJson(req, this.maxRequestBytes);
      if (typeof bodyRaw !== 'object' || bodyRaw === null || Array.isArray(bodyRaw)) {
        sendJson(res, 400, { error: { code: 'validation_error', message: 'invalid request body' } });
        return;
      }
      const body = bodyRaw as Record<string, unknown>;
      const rec = this.authenticateHandle(req, body.handle_id);
      if (!rec) {
        sendJson(res, 401, { error: { code: 'authentication_error', message: 'unauthorized or revoked handle' } });
        return;
      }

      if (req.url === '/v1/kiro-bridge/list') {
        if (rec.activeTurn && !rec.activeTurn.abortController.signal.aborted) {
          try {
            const liveTools = this.options.service.list(rec.activeTurn.generationId, rec.activeTurn.agentId);
            sendJson(res, 200, { tools: liveTools });
            return;
          } catch {
            // Fall through to handle snapshot only if turn not yet registered in BridgeGenerationRegistry
          }
        }
        sendJson(res, 200, { tools: rec.tools });
        return;
      }

      if (req.url === '/v1/kiro-bridge/call') {
        const result = await this.handleToolCall(req, res, rec, body);
        sendJson(res, 200, result);
        return;
      }

      sendJson(res, 404, { error: { code: 'not_found', message: 'not found' } });
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        sendJson(res, 413, { error: { code: 'payload_too_large', message: 'request too large' } });
        return;
      }
      if (err instanceof PrivateToolRuntimeError) {
        sendJson(res, err.status, { error: { code: err.code, message: err.message } });
        return;
      }
      sendJson(res, 400, { error: { code: 'validation_error', message: 'invalid bridge request' } });
    }
  }

  private async handleToolCall(
    req: IncomingMessage,
    res: ServerResponse,
    rec: SessionHandleRecord,
    body: Record<string, unknown>,
  ): Promise<BridgeToolCallResult> {
    const turn = rec.activeTurn;
    if (!turn) {
      throw new PrivateToolRuntimeError('generation_not_active', 'No active Kiro generation bound to handle', 404);
    }
    if (turn.abortController.signal.aborted) {
      throw new PrivateToolRuntimeError('generation_aborted', 'Kiro generation has been aborted', 409);
    }

    const toolName = typeof body.tool_name === 'string' ? body.tool_name : '';
    if (toolName === '' || toolName.length > 128 || !/^[A-Za-z0-9_.:-]+$/u.test(toolName)) {
      throw new PrivateToolRuntimeError('validation_error', 'Invalid tool name', 400);
    }
    if (!turn.allowedToolNames.has(toolName)) {
      throw new PrivateToolRuntimeError('forbidden', 'Tool is not authorized for this assistant generation', 403);
    }

    const actualArgsHash = hashToolArguments(body.arguments);
    const ticket = turn.tickets.find(
      (t) =>
        !t.consumed &&
        t.toolName === toolName &&
        t.argsHash === actualArgsHash &&
        (!t.kiroSessionId || t.kiroSessionId === turn.kiroSessionId),
    );
    if (!ticket) {
      throw new PrivateToolRuntimeError(
        'permission_not_granted',
        'Tool call lacks a matching ACP permission approval ticket',
        403,
      );
    }
    ticket.consumed = true;

    if (turn.toolCallCount >= turn.maxToolCalls) {
      throw new PrivateToolRuntimeError(
        'tool_round_limit',
        `单轮工具调用已达上限（${turn.maxToolCalls} 次）`,
        429,
      );
    }

    if (turn.checkLiveAuthorization) {
      const stillAllowed = await turn.checkLiveAuthorization(toolName, body.arguments);
      if (!stillAllowed) {
        throw new PrivateToolRuntimeError('tool_revoked', 'Tool authorization was revoked', 403);
      }
    }

    if (turn.abortController.signal.aborted || rec.revoked) {
      throw new PrivateToolRuntimeError('generation_aborted', 'Kiro generation has been aborted', 409);
    }

    const idempotencyKey = `kiro:${ticket.toolCallId}`;
    if (this.options.toolCallRepo) {
      const existing = await this.options.toolCallRepo.findCompletedByKey(turn.generationId, idempotencyKey);
      if (existing !== undefined) {
        return { status: 'completed', result: existing.result };
      }
    }

    turn.toolCallCount += 1;

    const reqController = new AbortController();
    const onAbort = () => reqController.abort();
    req.once('aborted', onAbort);
    res.once('close', () => {
      if (!res.writableEnded) reqController.abort();
    });

    const combinedSignal = anySignal([turn.abortController.signal, reqController.signal]);
    return this.options.service.call({
      generationId: turn.generationId,
      agentId: turn.agentId,
      externalToolCallId: idempotencyKey,
      toolName,
      arguments: body.arguments,
      signal: combinedSignal,
    });
  }
}
