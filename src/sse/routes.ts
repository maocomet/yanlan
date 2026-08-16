import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { SseFrame, TerminalEventType } from '../events/types.js';
import { AppError } from '../errors/AppError.js';
import {
  GenerationEventRepository,
  GenerationRepository,
  type GenerationRow,
} from '../repository/index.js';
import { SseEventTransport } from './sse-transport.js';

export interface SseRouteDeps {
  generationRepo: GenerationRepository;
  eventRepo: GenerationEventRepository;
  /** ping 心跳间隔（生产默认 15s；测试注入缩短）。 */
  pingIntervalMs?: number;
}

const DEFAULT_PING_INTERVAL_MS = 15_000;

function terminalEventFor(status: GenerationRow['status']): TerminalEventType | null {
  switch (status) {
    case 'completed':
      return 'generation.completed';
    case 'failed':
      return 'generation.error';
    case 'aborted':
      return 'generation.aborted';
    default:
      return null; // pending / running / streaming → active
  }
}

function synthesizeTerminalPayload(gen: GenerationRow): unknown {
  const finishedAt = gen.finishedAt?.toISOString() ?? new Date().toISOString();
  switch (gen.status) {
    case 'completed':
      return { generation_id: gen.id, status: 'completed', message_ids: [], finished_at: finishedAt };
    case 'aborted':
      return { generation_id: gen.id, status: 'aborted', finished_at: finishedAt };
    case 'failed':
      return {
        generation_id: gen.id,
        status: 'failed',
        error: { code: gen.errorCode ?? 'internal_error', message: 'generation failed' },
        finished_at: finishedAt,
      };
    default:
      return {};
  }
}

function parseAfterSeq(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 0;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

/**
 * SSE 流路由（4.8 基础设施，仅用于 fixture / transport / replay）：
 * `GET /api/v1/generations/:generation_id/stream`
 * - 支持 `Last-Event-ID` 头 与 `?after_seq` 续接（第三关 §3.8.3）；
 * - 按序补发 `seq > n` 的已落库事件后：
 *   - Generation 已终态 → 若终态事件已补发（或客户端已有）则关闭；缺失则防御性补发终态事件；
 *   - Generation 仍在运行 → 保持连接并每 `pingIntervalMs` 发 ping。
 * 禁止实现 `POST /conversations/:id/generations`（4.8 明确不做正式 Generation 业务）。
 */
export function registerSseRoutes(app: FastifyInstance, deps: SseRouteDeps): void {
  const pingIntervalMs = deps.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;

  app.get('/api/v1/generations/:generation_id/stream', async (req: FastifyRequest, reply: FastifyReply) => {
    const { generation_id } = req.params as { generation_id: string };

    const gen = await deps.generationRepo.findById(generation_id);
    if (gen === undefined) {
      throw new AppError('not_found', { message: `Generation ${generation_id} 不存在` });
    }

    // 续接点：Last-Event-ID 优先，其次 ?after_seq
    const lastEventId = req.headers['last-event-id'];
    const afterSeq =
      typeof lastEventId === 'string' && lastEventId !== ''
        ? parseAfterSeq(lastEventId)
        : parseAfterSeq((req.query as { after_seq?: string }).after_seq);

    // 建立 SSE（reply.hijack 后直接写 raw socket）
    reply.hijack();
    const socket = reply.raw;
    socket.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const transport = new SseEventTransport(socket);

    // 重放：seq > afterSeq 的已落库事件，按序补发
    const events = await deps.eventRepo.listAfter(generation_id, afterSeq);
    for (const e of events) {
      transport.send({ id: e.seq, event: e.eventType as SseFrame['event'], data: e.payload });
    }

    const terminal = terminalEventFor(gen.status);

    if (terminal !== null) {
      // 终态：终态事件已重放（seq > afterSeq）→ 正常关闭；
      // 未重放但事件日志存在 → 客户端已持有（afterSeq 已越过）→ 直接关闭；
      // 事件日志缺失终态事件（防御）→ 合成补发后再关闭。
      const terminalReplayed = events.some((e) => e.eventType === terminal);
      if (!terminalReplayed) {
        const terminalSeq = (await deps.eventRepo.listByGeneration(generation_id))
          .find((e) => e.eventType === terminal)?.seq;
        if (terminalSeq === undefined) {
          const maxPersistedSeq = events.at(-1)?.seq ?? afterSeq;
          transport.send({ id: maxPersistedSeq + 1, event: terminal, data: synthesizeTerminalPayload(gen) });
        }
      }
      transport.close();
      return;
    }

    // active Generation：保持连接，周期性 ping（15s，可注入缩短）
    const timer = setInterval(() => {
      transport.send({ event: 'ping', data: { t: Date.now() } });
    }, pingIntervalMs);
    const stop = (): void => clearInterval(timer);
    socket.on('close', stop);
    socket.on('error', stop);
    socket.on('finish', stop);
  });
}
