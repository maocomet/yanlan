import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AppError } from '../errors/AppError.js';
import type { ErrorCode } from '../errors/codes.js';
import {
  AvatarToolApprovalService,
  ToolApprovalError,
  type AvatarApprovalDecision,
} from '../mcp-bridge/index.js';
import { requireSession } from './session-guard.js';

export interface ToolApprovalRouteDeps { service: AvatarToolApprovalService }

function mapError(error: unknown): never {
  if (error instanceof ToolApprovalError) {
    throw new AppError(error.code as ErrorCode, { message: error.message });
  }
  throw error;
}

/** Authenticated same-origin API for the sole one-shot set_my_avatar decision. */
export function registerToolApprovalRoutes(app: FastifyInstance, deps: ToolApprovalRouteDeps): void {
  app.get('/api/v1/tool-approvals', async (req) => {
    const session = requireSession(req);
    const generationId = (req.query as { generation_id?: string }).generation_id;
    return { approvals: deps.service.listPending(session.userId, generationId) };
  });

  app.get('/api/v1/tool-approvals/:id', async (req) => {
    const session = requireSession(req);
    try { return { approval: deps.service.get(session.userId, (req.params as { id: string }).id) }; }
    catch (error) { mapError(error); }
  });

  app.post(
    '/api/v1/tool-approvals/:id/decision',
    {
      preValidation: async (req) => {
        const body = req.body;
        if (typeof body !== 'object' || body === null || Array.isArray(body)
          || Object.keys(body as Record<string, unknown>).some((key) => key !== 'decision')) {
          throw new AppError('validation_error', { message: 'approval decision accepts only decision' });
        }
      },
      schema: {
        body: {
          type: 'object', required: ['decision'], additionalProperties: false,
          properties: { decision: { type: 'string', enum: ['allow_once', 'deny'] } },
        },
      },
    },
    async (req: FastifyRequest) => {
      const session = requireSession(req);
      const id = (req.params as { id: string }).id;
      const decision = (req.body as { decision: AvatarApprovalDecision }).decision;
      try {
        return { approval: await deps.service.decide(session.userId, id, decision, { requestId: req.id, ip: req.ip }) };
      } catch (error) { mapError(error); }
    },
  );
}
