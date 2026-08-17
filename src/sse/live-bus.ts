import type { SseFrame } from '../events/types.js';

/**
 * 5.4 in-process per-generation SSE 实时总线（单进程边界；不引入 Redis / 多进程扇出）。
 *
 * 无缝衔接算法（顺序书 §5.4 方案 A）：
 * - `subscribe(generationId)` 在注册 channel 的**同一同步段**读取该 generation 当前
 *   `highWaterMark`（最近一次已 publish 的 seq）。发布与订阅均为同步方法，
 *   JS 单线程保证：seq <= H 的事件在 channel 注册前已 publish → **不进 channel，必须 DB 重放**；
 *   seq > H 的事件在 channel 注册后才会 publish → **由 channel 实时送达**。
 *   两者以 H 为界恰好各一次，重放结束到 live 生效之间落库的事件不丢失、不重复。
 * - `publish(generationId, frame)`：先由调用方持久化（StreamEventWriter / 关键事件事务内
 *   `generation_event` INSERT）取得 DB seq，再 publish；本总线不做持久化，只做内存分发。
 *
 * 客户端断开 → `unsubscribe` / `channel.close()`；生成继续执行并落库（不 abort）。
 */
export interface LiveChannel {
  /** 取下一帧；channel 关闭 → 解析 `null`。 */
  next(): Promise<SseFrame | null>;
  /** 非阻塞取当前缓冲（回退兜底用）；空 → null。 */
  tryNext(): SseFrame | null;
  /** 关闭（客户端断开 / 终态后清理）；幂等。 */
  close(): void;
  readonly closed: boolean;
}

class BufferedChannel implements LiveChannel {
  private readonly queue: SseFrame[] = [];
  private waiter: ((frame: SseFrame | null) => void) | null = null;
  private closedState = false;

  push(frame: SseFrame): void {
    if (this.closedState) return;
    if (this.waiter !== null) {
      const w = this.waiter;
      this.waiter = null;
      w(frame);
      return;
    }
    this.queue.push(frame);
  }

  next(): Promise<SseFrame | null> {
    const head = this.queue.shift();
    if (head !== undefined) return Promise.resolve(head);
    if (this.closedState) return Promise.resolve(null);
    return new Promise<SseFrame | null>((resolve) => {
      this.waiter = resolve;
    });
  }

  tryNext(): SseFrame | null {
    return this.queue.shift() ?? null;
  }

  close(): void {
    if (this.closedState) return;
    this.closedState = true;
    if (this.waiter !== null) {
      const w = this.waiter;
      this.waiter = null;
      w(null);
    }
  }

  get closed(): boolean {
    return this.closedState;
  }
}

export class GenerationEventBus {
  private readonly channels = new Map<string, Set<BufferedChannel>>();
  private readonly lastSeq = new Map<string, number>();

  /**
   * 订阅某 generation 的实时事件流。
   * 返回 `highWaterMark`（最近已 publish seq）：重放 DB `seq in (afterSeq, highWaterMark]`，
   * 其余 seq > highWaterMark 的事件由 channel 实时送达。
   */
  subscribe(generationId: string): { channel: LiveChannel; highWaterMark: number } {
    const ch = new BufferedChannel();
    const highWaterMark = this.lastSeq.get(generationId) ?? 0;
    const set = this.channels.get(generationId) ?? new Set<BufferedChannel>();
    set.add(ch);
    this.channels.set(generationId, set);
    return { channel: ch, highWaterMark };
  }

  unsubscribe(generationId: string, channel: LiveChannel): void {
    const set = this.channels.get(generationId);
    if (set === undefined) return;
    for (const ch of set) {
      if (ch === channel) {
        set.delete(ch);
        ch.close();
        break;
      }
    }
    if (set.size === 0) this.channels.delete(generationId);
  }

  /** 发布一帧（frame.id 为 DB 实际分配 seq；先持久化再 publish）。 */
  publish(generationId: string, frame: SseFrame): void {
    if (frame.id !== undefined) {
      this.lastSeq.set(generationId, Math.max(this.lastSeq.get(generationId) ?? 0, frame.id));
    }
    const set = this.channels.get(generationId);
    if (set === undefined) return;
    for (const ch of set) ch.push(frame);
  }

  /** 当前已 publish 的最近 seq（测试/调试）。 */
  currentSeq(generationId: string): number {
    return this.lastSeq.get(generationId) ?? 0;
  }
}
