import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AppError } from '../errors/AppError.js';
import type { ErrorCode } from '../errors/codes.js';
import {
  AvatarToolApprovalService,
  ToolApprovalError,
  type AvatarApprovalDecision,
} from '../mcp-bridge/index.js';
import type { McpElicitationApprovalService, McpElicitationDecisionInput } from '../mcp/elicitation.js';
import { requireSession } from './session-guard.js';

export interface ToolApprovalRouteDeps {
  service: AvatarToolApprovalService;
  elicitation?: McpElicitationApprovalService;
}

function mapError(error: unknown): never {
  if (error instanceof ToolApprovalError) {
    throw new AppError(error.code as ErrorCode, { message: error.message });
  }
  throw error;
}

/** Authenticated same-origin API for one-shot avatar & MCP form elicitation approvals. */
export function registerToolApprovalRoutes(app: FastifyInstance, deps: ToolApprovalRouteDeps): void {
  app.get('/api/v1/tool-approvals', async (req) => {
    const session = requireSession(req);
    const generationId = (req.query as { generation_id?: string }).generation_id;
    const avatarList = deps.service.listPending(session.userId, generationId);
    const mcpList = deps.elicitation?.listPending(session.userId, generationId) ?? [];
    return { approvals: [...avatarList, ...mcpList] };
  });

  app.get('/api/v1/tool-approvals/:id', async (req) => {
    const session = requireSession(req);
    const id = (req.params as { id: string }).id;
    try {
      if (deps.elicitation?.has(id)) {
        return { approval: deps.elicitation.get(session.userId, id) };
      }
      return { approval: deps.service.get(session.userId, id) };
    } catch (error) {
      mapError(error);
    }
  });

  app.post(
    '/api/v1/tool-approvals/:id/decision',
    {
      preValidation: async (req) => {
        const id = (req.params as { id: string }).id;
        const body = req.body;
        if (typeof body !== 'object' || body === null || Array.isArray(body)) {
          throw new AppError('validation_error', { message: 'invalid approval decision body' });
        }
        const record = body as Record<string, unknown>;
        if (deps.elicitation?.has(id)) {
          const allowed = new Set(['action', 'choice', 'decision']);
          if (Object.keys(record).some((k) => !allowed.has(k))) {
            throw new AppError('validation_error', { message: 'unsupported fields in mcp approval decision' });
          }
          return;
        }
        if (Object.keys(record).some((key) => key !== 'decision')) {
          throw new AppError('validation_error', { message: 'approval decision accepts only decision' });
        }
      },
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            decision: { type: 'string', enum: ['allow_once', 'deny'] },
            action: { type: 'string', enum: ['accept', 'decline', 'cancel'] },
            choice: { type: 'string', minLength: 1, maxLength: 128 },
          },
        },
      },
    },
    async (req: FastifyRequest) => {
      const session = requireSession(req);
      const id = (req.params as { id: string }).id;
      const body = (req.body ?? {}) as { decision?: AvatarApprovalDecision; action?: 'accept' | 'decline' | 'cancel'; choice?: string };
      try {
        if (deps.elicitation?.has(id)) {
          let input: McpElicitationDecisionInput;
          if (body.action === 'accept') {
            if (typeof body.choice !== 'string' || body.choice === '') {
              throw new AppError('validation_error', { message: 'accept requires choice' });
            }
            input = { action: 'accept', choice: body.choice };
          } else if (body.action === 'decline' || body.action === 'cancel') {
            input = { action: body.action };
          } else if (body.decision === 'allow_once') {
            const current = deps.elicitation.get(session.userId, id);
            const allowOnce = current.options.find((o) => o.value === 'ALLOW_ONCE') ?? current.options.find((o) => o.kind === 'allow_once');
            if (!allowOnce) throw new AppError('validation_error', { message: 'missing ALLOW_ONCE option; specify choice explicitly' });
            input = { action: 'accept', choice: allowOnce.value };
          } else if (body.decision === 'deny') {
            input = { action: 'decline' };
          } else {
            throw new AppError('validation_error', { message: 'invalid mcp approval decision' });
          }
          return { approval: await deps.elicitation.decide(session.userId, id, input, { requestId: req.id, ip: req.ip }) };
        }
        if (body.decision !== 'allow_once' && body.decision !== 'deny') {
          throw new AppError('validation_error', { message: 'approval decision requires decision' });
        }
        return { approval: await deps.service.decide(session.userId, id, body.decision, { requestId: req.id, ip: req.ip }) };
      } catch (error) {
        mapError(error);
      }
    },
  );
}
