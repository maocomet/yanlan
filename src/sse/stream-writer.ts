import type { ChatEventType, ChatEventPayloadMap, SseFrame } from '../events/types.js';
import { GenerationEventRepository } from '../repository/index.js';
import type { EventTransport } from './EventTransport.js';

export interface StreamWriterDeps {
  repo: GenerationEventRepository;
  transport: EventTransport;
}

/**
 * StreamEventWriter：**关键状态事件先持久化再 emit**（第三关 §3.8.2 / 第二关 §5.22）。
 * - `write(type, payload)`：先 INSERT generation_event（与业务状态紧邻提交），成功后按同一 seq 发送；
 *   **seq 由数据库原子分配**（`GenerationEventRepository.appendNext`：事务 + generation 行锁，
 *   见 4.8 review 并发边界修复），frame.id 使用数据库实际落库的 `row.seq`，writer 不再自管计数器。
 * - `sendPing()`：心跳不落库，直接 emit。
 * 4.8 中用于 fixture / 测试 harness 模拟 live 事件流；正式 Generation 编排属后续关卡。
 */
export class StreamEventWriter {
  private readonly repo: GenerationEventRepository;
  private readonly transport: EventTransport;
  private readonly generationId: string;

  constructor(generationId: string, deps: StreamWriterDeps) {
    this.generationId = generationId;
    this.repo = deps.repo;
    this.transport = deps.transport;
  }

  /** 持久化 → emit。返回已发送帧（`id` = DB 实际分配的 seq）。 */
  async write<T extends ChatEventType>(type: T, payload: ChatEventPayloadMap[T]): Promise<SseFrame> {
    const row = await this.repo.appendNext(this.generationId, type, payload);
    const frame: SseFrame = { id: row.seq, event: type, data: payload };
    this.transport.send(frame);
    return frame;
  }

  /** 心跳：不落库（ping 非业务事件）。 */
  sendPing(t: number = Date.now()): void {
    this.transport.send({ event: 'ping', data: { t } });
  }
}

export interface DeltaCoalescerDeps {
  write: (payload: ChatEventPayloadMap['text.delta']) => Promise<void>;
  /** 短窗（ms），默认 100（第二关 §3.8：text.delta 短窗合并后再持久化）。 */
  windowMs?: number;
  /** 注入计时器（测试用 fake timers；缺省 setTimeout）。 */
  schedule?: (fn: () => void, ms: number) => NodeJS.Timeout;
}

/**
 * DeltaCoalescer（占位实现）：`text.delta` 不逐 token 一条一 insert——
 * 短窗内按 `message_id` 合并增量，窗口到期 flush 为一条较大 delta（持久化 + 发送）。
 * 参数实现期可调优（第二关 §3.8 短窗 ~100–200ms）。
 */
export class DeltaCoalescer {
  private readonly write: (payload: ChatEventPayloadMap['text.delta']) => Promise<void>;
  private readonly windowMs: number;
  private readonly schedule: (fn: () => void, ms: number) => NodeJS.Timeout;
  private readonly buffers = new Map<string, string>();
  private timer: NodeJS.Timeout | null = null;
  private inFlight:Promise<void>=Promise.resolve();
  private failure:unknown;

  constructor(deps: DeltaCoalescerDeps) {
    this.write = deps.write;
    this.windowMs = deps.windowMs ?? 100;
    this.schedule = deps.schedule ?? ((fn, ms) => setTimeout(fn, ms));
  }

  /** 追加一段增量；累计到同 message_id 的缓冲，短窗到期 flush。 */
  append(messageId: string, delta: string): void {
    const cur = this.buffers.get(messageId) ?? '';
    this.buffers.set(messageId, `${cur}${delta}`);
    if (this.timer === null) {
      this.timer = this.schedule(() => {
        this.timer = null;
        void this.flush().catch(error=>{this.failure=error;});
      }, this.windowMs);
    }
  }

  /** 立即 flush 全部缓冲（终态 / 关闭前调用，保证不丢 delta）。 */
  async flush(): Promise<void> {
    if (this.timer !== null) {
      // 取消挂起的定时 flush（避免重复）
      clearTimeout(this.timer);
      this.timer = null;
    }
    if(this.failure)throw this.failure;
    // Detach synchronously: tokens appended while storage awaits belong to the next batch.
    const batch=[...this.buffers];this.buffers.clear();
    const task=this.inFlight.then(async()=>{for(const [messageId,text]of batch)if(text)await this.write({message_id:messageId,delta:text} as ChatEventPayloadMap['text.delta']);});
    this.inFlight=task;
    await task;
  }
}
