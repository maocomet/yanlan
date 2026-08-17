import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { SseFrame, TerminalEventType } from '../events/types.js';
import { TERMINAL_EVENT_TYPES } from '../events/types.js';
import { AppError } from '../errors/AppError.js';
import {
  GenerationEventRepository,
  GenerationRepository,
  type GenerationRow,
} from '../repository/index.js';
import { GenerationEventBus, type LiveChannel } from './live-bus.js';
import { SseEventTransport } from './sse-transport.js';

export interface SseRouteDeps {
  generationRepo: GenerationRepository;
  eventRepo: GenerationEventRepository;
  /** ping 心跳间隔（生产默认 15s；测试注入缩短）。 */
  pingIntervalMs?: number;
  /** 5.4：per-generation 实时总线（live 订阅 + 无缝衔接）。缺省则不实时（4.8 只重放 + ping）。 */
  bus?: GenerationEventBus;
  /** live 消费空闲轮询（ms）：channel 静默超过该时长后回查 DB（防"已 commit 未 publish"丢终态）。默认 2000。 */
  channelIdleMs?: number;
}

const DEFAULT_PING_INTERVAL_MS = 15_000;
const DEFAULT_CHANNEL_IDLE_MS = 2000;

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

function isTerminalEvent(event: string): boolean {
  return (TERMINAL_EVENT_TYPES as readonly string[]).includes(event);
}

function parseAfterSeq(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 0;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

/** `channel.next()` 带空闲轮询：有帧 → 返回帧；channel 关闭 → null；空闲超时 → undefined。 */
function nextWithTimeout(channel: LiveChannel, idleMs: number): Promise<SseFrame | null | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(undefined);
      }
    }, idleMs);
    void channel.next().then((frame) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(frame);
      }
    });
  });
}

/**
 * 实时消费循环（顺序书 §5.4 方案 A：先订阅取 high-water mark → 重放 → 之后消费 live）：
 * - `lastSent` 记录已发送最高 seq（重放帧 + live 帧）；
 * - channel 送达帧即写 socket；遇终态帧 → 关闭；
 * - 空闲超过 `channelIdleMs` → 回查 DB：若 Generation 已终态，先**排空 channel**（防重复），
 *   再补发 DB 中缺失事件（防"已 commit 未 publish"丢事件 / 丢终态），随后关闭；
 * - 客户端断开（channel close）→ 退出（生成继续执行并落库，不 abort）。
 */
async function liveLoop(
  deps: SseRouteDeps,
  generationId: string,
  transport: SseEventTransport,
  channel: LiveChannel,
  afterSeq: number,
  pingIntervalMs: number,
  channelIdleMs: number,
): Promise<void> {
  let lastSent = afterSeq;
  const pingTimer = setInterval(() => {
    transport.send({ event: 'ping', data: { t: Date.now() } });
  }, pingIntervalMs);

  const stop = (): void => {
    clearInterval(pingTimer);
    if (deps.bus !== undefined) deps.bus.unsubscribe(generationId, channel);
    else channel.close();
  };

  try {
    for (;;) {
      const frame = await nextWithTimeout(channel, channelIdleMs);

      if (frame === null) return; // channel closed（客户端断开）→ 生成继续执行
      if (frame === undefined) {
        // 空闲：回查 DB（覆盖已 commit 未 publish 的边界）
        const gen = await deps.generationRepo.findById(generationId);
        if (gen === undefined) return;
        const terminalType = terminalEventFor(gen.status);
        if (terminalType === null) continue; // 仍在运行 → 继续等 live

        // 终态已落库：先排空 channel（其中可能有刚 publish 的终态帧，避免重复补发）
        let terminalSent = false;
        let f: SseFrame | null;
        while ((f = channel.tryNext()) !== null) {
          transport.send(f);
          if (f.id !== undefined) lastSent = Math.max(lastSent, f.id);
          if (isTerminalEvent(f.event)) {
            terminalSent = true;
            break;
          }
        }
        if (terminalSent) return;

        // 补发 DB 缺失事件（publish 失败 / commit 后未 publish）：含终态
        const remaining = await deps.eventRepo.listAfter(generationId, lastSent);
        for (const e of remaining) {
          transport.send({ id: e.seq, event: e.eventType as SseFrame['event'], data: e.payload });
          lastSent = Math.max(lastSent, e.seq);
          if (e.eventType === terminalType) terminalSent = true;
        }
        if (terminalSent) return;

        // 终态事件彻底缺失（防御）→ 合成补发
        const maxPersisted = (await deps.eventRepo.maxSeq(generationId)) ?? lastSent;
        transport.send({
          id: Math.max(maxPersisted, lastSent) + 1,
          event: terminalType,
          data: synthesizeTerminalPayload(gen),
        });
        return;
      }

      transport.send(frame);
      if (frame.id !== undefined) lastSent = Math.max(lastSent, frame.id);
      if (isTerminalEvent(frame.event)) return;
    }
  } finally {
    stop();
  }
}

/**
 * SSE 流路由（4.8 transport/replay + 5.4 live 实时接线，无缝衔接）：
 * `GET /api/v1/generations/:generation_id/stream`
 * - 支持 `Last-Event-ID` 头 与 `?after_seq` 续接（第三关 §3.8.3）；
 * - **先订阅**（取得 high-water mark）→ 重放 `seq in (afterSeq, H]` → 之后消费 live；
 *   重放结束到 live 生效之间落库的事件经 channel 缓冲不丢失、不重复；
 * - Generation 已终态 → 重放补发终态后关闭（含合成兜底）；
 * - 仍在运行 → 实时输出 + ping 心跳；客户端断开（未 abort）→ 生成继续执行并落库。
 * 禁止实现 `POST /conversations/:id/generations`（4.8 明确不做正式 Generation 业务）。
 */
export function registerSseRoutes(app: FastifyInstance, deps: SseRouteDeps): void {
  const pingIntervalMs = deps.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
  const channelIdleMs = deps.channelIdleMs ?? DEFAULT_CHANNEL_IDLE_MS;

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

    // 无 bus（未启用 5.4 编排）→ 退化为 4.8 行为（重放 + ping；终态关闭）
    if (deps.bus === undefined) {
      const events = await deps.eventRepo.listAfter(generation_id, afterSeq);
      for (const e of events) {
        transport.send({ id: e.seq, event: e.eventType as SseFrame['event'], data: e.payload });
      }
      const terminal = terminalEventFor(gen.status);
      if (terminal !== null) {
        const terminalReplayed = events.some((e) => e.eventType === terminal);
        if (!terminalReplayed) {
          const terminalSeq = (await deps.eventRepo.listByGeneration(generation_id)).find(
            (e) => e.eventType === terminal,
          )?.seq;
          if (terminalSeq === undefined) {
            const maxPersistedSeq = events.at(-1)?.seq ?? afterSeq;
            transport.send({ id: maxPersistedSeq + 1, event: terminal, data: synthesizeTerminalPayload(gen) });
          }
        }
        transport.close();
        return;
      }
      const timer = setInterval(() => {
        transport.send({ event: 'ping', data: { t: Date.now() } });
      }, pingIntervalMs);
      const stop = (): void => clearInterval(timer);
      socket.on('close', stop);
      socket.on('error', stop);
      socket.on('finish', stop);
      return;
    }

    // 5.4 live：先订阅取得 high-water mark，再重放，再消费 live
    const { channel, highWaterMark } = deps.bus.subscribe(generation_id);

    // 客户端断开 → 关闭 channel（生成继续执行并落库；不 abort）
    const onClientGone = (): void => channel.close();
    socket.on('close', onClientGone);
    socket.on('error', onClientGone);
    socket.on('finish', onClientGone);

    // 重放：`seq > afterSeq` 且 `seq <= highWaterMark`（更高 seq 由 channel 实时送达）
    const events = await deps.eventRepo.listAfter(generation_id, afterSeq);
    let replayedTerminal = false;
    for (const e of events) {
      if (e.seq > highWaterMark) break; // 之后的属于 live 区间（listAfter 升序）
      transport.send({ id: e.seq, event: e.eventType as SseFrame['event'], data: e.payload });
      if (isTerminalEvent(e.eventType)) replayedTerminal = true;
    }
    if (replayedTerminal) {
      deps.bus.unsubscribe(generation_id, channel);
      transport.close();
      return;
    }

    // 已终态但终态事件未在重放区间：若事件在 channel（seq > H）→ live 消费；若客户端已持有 → 关闭
    const terminal = terminalEventFor(gen.status);
    if (terminal !== null) {
      const terminalEvt = (await deps.eventRepo.listByGeneration(generation_id)).find(
        (e) => e.eventType === terminal,
      );
      if (terminalEvt !== undefined && terminalEvt.seq <= afterSeq) {
        deps.bus.unsubscribe(generation_id, channel);
        transport.close();
        return;
      }
      if (terminalEvt === undefined) {
        // 防御：DB 无终态事件 → 合成补发后关闭
        const maxPersistedSeq = (await deps.eventRepo.maxSeq(generation_id)) ?? afterSeq;
        transport.send({
          id: Math.max(maxPersistedSeq, afterSeq) + 1,
          event: terminal,
          data: synthesizeTerminalPayload(gen),
        });
        deps.bus.unsubscribe(generation_id, channel);
        transport.close();
        return;
      }
      // terminalEvt.seq > highWaterMark → 已 publish 进 channel 或即将 publish → 交给 live loop
    }

    // active / 终态事件在 live 区间：实时消费
    await liveLoop(deps, generation_id, transport, channel, Math.max(afterSeq, highWaterMark), pingIntervalMs, channelIdleMs);
    transport.close();
  });
}
