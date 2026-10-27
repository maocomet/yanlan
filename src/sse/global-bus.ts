import type { SseFrame } from '../events/types.js';

/**
 * v0.2 Gate 6 §8.4：全局实时通知总线（非 generation-scoped）。
 * 用于 `sync.updated` 失效通知——任意数据变更时主后端 `bump()` 广播「数据已变，请重拉」，
 * 事件**不携带正文或字节**（载荷只含 wall 时间戳）。单进程内存分发，不持久化、
 * 不引入 Redis；断线客户端重连后重新拉取 bootstrap/changes（幂等），无需补播。
 */
export interface GlobalChannel {
  /** 取下一帧；channel 关闭 → null。 */
  next(): Promise<SseFrame | null>;
  close(): void;
  readonly closed: boolean;
}

class BufferedGlobalChannel implements GlobalChannel {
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

export class GlobalEventBus {
  private readonly channels = new Set<BufferedGlobalChannel>();
  private seq = 0;

  subscribe(): GlobalChannel {
    const ch = new BufferedGlobalChannel();
    this.channels.add(ch);
    return ch;
  }

  unsubscribe(channel: GlobalChannel): void {
    if (this.channels.has(channel as BufferedGlobalChannel)) {
      this.channels.delete(channel as BufferedGlobalChannel);
      channel.close();
    }
  }

  /** 广播 `sync.updated`（seq 单调递增）。不携带正文/字节，载荷只含 wall 时间。 */
  bump(wallIso: string = new Date().toISOString()): void {
    this.seq += 1;
    const frame: SseFrame = { id: this.seq, event: 'sync.updated', data: { wall: wallIso } };
    for (const ch of this.channels) ch.push(frame);
  }

  /** 当前最近广播 seq（测试 / 调试）。 */
  currentSeq(): number {
    return this.seq;
  }
}
