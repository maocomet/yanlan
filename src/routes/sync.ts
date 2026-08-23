import type { FastifyInstance } from 'fastify';
import { AppError } from '../errors/AppError.js';
import { SYNC_UPDATED_EVENT } from '../events/types.js';
import type { SyncService } from '../sync/sync-service.js';
import { GlobalEventBus } from '../sse/global-bus.js';
import { SseEventTransport } from '../sse/sse-transport.js';
import { requireSession } from './session-guard.js';

/**
 * v0.2 Gate 6 §8.4：跨设备同步 API。
 * - `GET /sync/bootstrap`：完整快照（Agent / 会话+消息数 / 偏好 / Provider·MCP 脱敏状态 / 设备），含 wall；
 * - `GET /sync/changes?since=<ISO>`：增量（watermark 游标）；since 过期 → reset=true 全量重拉；
 * - `GET /sync/events`：`sync.updated` SSE 失效通知（不携带正文/字节；断线重连后客户端重拉）。
 *
 * 安全：不返回任何 Secret；Provider / MCP 只返回 configured / needs_authorization。
 */

export interface SyncRouteDeps {
  sync: SyncService;
  notifier: GlobalEventBus;
}

const SSE_HEADERS = {
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
};

export function registerSyncRoutes(app: FastifyInstance, deps: SyncRouteDeps): void {
  app.get('/api/v1/sync/bootstrap', async (req) => {
    const session = requireSession(req);
    const snapshot = await deps.sync.bootstrap(session.id);
    return { sync: snapshot };
  });

  app.get('/api/v1/sync/changes', async (req) => {
    requireSession(req);
    const query = req.query as { since?: string };
    const changes = await deps.sync.changes(query.since);
    return { sync: changes };
  });

  // SSE：`sync.updated` 失效通知（订阅即发当前 wall 作基线；随后广播变更）。
  app.get('/api/v1/sync/events', async (req, reply) => {
    requireSession(req);
    const socket = reply.raw;
    reply.hijack();
    socket.writeHead(200, SSE_HEADERS);

    const transport = new SseEventTransport(socket);
    const channel = deps.notifier.subscribe();

    const sendFrame = (event: 'sync.updated' | 'ping', data: unknown): void => {
      transport.send({ event, data });
    };

    // 基线：连接建立即通知一次当前状态（客户端可据此判断是否需要重拉）。
    const wall = (await deps.sync.bootstrap(undefined)).wall;
    sendFrame(SYNC_UPDATED_EVENT, { wall });

    const pingTimer = setInterval(() => {
      sendFrame('ping', { t: Date.now() });
    }, 25_000);

    let closed = false;
    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      clearInterval(pingTimer);
      deps.notifier.unsubscribe(channel);
      if (!transport.closed) transport.close();
    };
    socket.on('close', cleanup);
    socket.on('error', cleanup);

    // 实时推送（不持久化；断线重连后客户端重新 bootstrap/changes 即可）。
    void (async () => {
      try {
        for (;;) {
          const frame = await channel.next();
          if (frame === null || closed) break;
          transport.send(frame);
        }
      } catch {
        // 推送循环异常 → 关闭清理
      } finally {
        cleanup();
      }
    })();

    return reply; // hijack 后 Fastify 不写响应
  });
}
