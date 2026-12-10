import type { SseFrame } from '../events/types.js';
import type { EventTransport } from './EventTransport.js';

/**
 * SSE v1 传输实现（第三关 §3.8.2）：
 * 帧格式：
 * ```
 * id: <seq>
 * event: <type>
 * data: <json>
 *
 * ```
 * ping 心跳帧无 `id:`（避免推进客户端 Last-Event-ID）。
 */
export class SseEventTransport implements EventTransport {
  private readonly socket: NodeJS.WritableStream;
  private isClosed = false;

  constructor(socket: NodeJS.WritableStream, private onFirstWrite?: () => void) {
    this.socket = socket;
  }

  send(frame: SseFrame): void {
    if (this.isClosed) return;
    const lines: string[] = [];
    if (frame.id !== undefined) lines.push(`id: ${frame.id}`);
    lines.push(`event: ${frame.event}`);
    lines.push(`data: ${JSON.stringify(frame.data)}`);
    this.socket.write(`${lines.join('\n')}\n\n`);
    this.onFirstWrite?.();
    this.onFirstWrite = undefined;
  }

  close(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    this.socket.end();
  }

  get closed(): boolean {
    return this.isClosed;
  }
}
