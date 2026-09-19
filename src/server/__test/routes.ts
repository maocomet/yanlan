import type { FastifyInstance } from 'fastify';
import type { IdempotencyService } from '../../idempotency/index.js';
import { ulid } from '../../types/ulid.js';

export interface TestRoutesDeps {
  /** 无 DB 服务时不注册幂等 fixture（测试环境才可能传入）。 */
  idempotencyService?: IdempotencyService;
}

/**
 * 仅测试环境注册的 fixture 路由（任务书 4.7）：
 * `POST /__test/idempotency-resource` —— 仅用于验证"通用 Idempotency 基础设施"，
 * 不是正式 Message / Generation API。
 * production 下本函数不会被调用（nodeEnv !== 'test'），路由不可达。
 */
export function registerTestRoutes(app: FastifyInstance, deps: TestRoutesDeps): void {
  if (deps.idempotencyService === undefined) return;
  let idempotencyHandlerExecutions = 0;

  app.post(
    '/__test/idempotency-resource',
    { config: { idempotent: true, resourceType: 'idempotency_test_resource' } },
    async (req, reply) => {
      idempotencyHandlerExecutions += 1;
      const body = (req.body ?? {}) as { name?: string };
      const id = ulid();
      req.idemResourceId = id;
      reply.code(201);
      return {
        resource: {
          id,
          name: body.name ?? 'unnamed',
          created_at: new Date().toISOString(),
          handler_execution_count: idempotencyHandlerExecutions,
        },
      };
    },
  );

  // 用于验证"响应快照入库前脱敏"：响应体故意含疑似 Secret 字段
  app.post(
    '/__test/idempotency-secret-resource',
    { config: { idempotent: true, resourceType: 'idempotency_secret_resource' } },
    async (req, reply) => {
      const id = ulid();
      req.idemResourceId = id;
      reply.code(201);
      return {
        resource: { id, api_key: 'sk-test-leak-value', token: 'tok-leak' },
      };
    },
  );
}
