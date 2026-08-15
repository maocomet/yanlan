import type { FastifyInstance } from 'fastify';

export const REQUEST_ID_HEADER = 'X-Request-Id';

/**
 * request_id 贯穿：每次请求生成 ULID（在 buildApp 中经 genReqId），
 * 写响应头 X-Request-Id，并经 req.id 进入日志与错误信封（第三关 §2.2）。
 *
 * 注意：直接在根作用域挂载（不 app.register），否则子作用域 hooks 不覆盖根路由。
 */
export function applyRequestId(app: FastifyInstance): void {
  app.addHook('onSend', async (req, reply, payload) => {
    reply.header(REQUEST_ID_HEADER, req.id);
    return payload;
  });
}
