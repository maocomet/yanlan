import type { SseFrame } from '../events/types.js';

/**
 * EventTransport 抽象（第二关 §3.8）：统一事件传输层接口。
 * v0.1 实现 = SSE（`SseEventTransport`）；预留 WebSocket 映射同一 `SseFrame` 模型。
 */
export interface EventTransport {
  /** 发送一帧（SSE 序列化为 `id:/event:/data:`）。 */
  send(frame: SseFrame): void;
  /** 优雅关闭连接。 */
  close(): void;
  readonly closed: boolean;
}
