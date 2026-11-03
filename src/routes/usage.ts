import type { FastifyInstance } from 'fastify';
import type { UsageService } from '../usage/service.js';
import { requireSession } from './session-guard.js';
export function registerUsageRoutes(
  app: FastifyInstance,
  service: UsageService,
): void {
  app.get(
    '/api/v1/me/usage/today',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            timezone: { type: 'string', minLength: 1, maxLength: 100 },
          },
        },
      },
    },
    async (req) => {
      const { userId } = requireSession(req);
      return {
        usage: await service.today(
          userId,
          (req.query as { timezone?: string }).timezone || 'UTC',
        ),
      };
    },
  );
  app.post(
    '/api/v1/me/usage/heartbeat',
    {
      schema: {
        body: {
          type: 'object',
          required: ['started_at', 'ended_at'],
          additionalProperties: false,
          properties: {
            started_at: { type: 'integer' },
            ended_at: { type: 'integer' },
          },
        },
      },
    },
    async (req) => {
      const { userId } = requireSession(req);
      const body = req.body as { started_at: number; ended_at: number };
      await service.record(userId, body.started_at, body.ended_at);
      return { recorded: true };
    },
  );
}
