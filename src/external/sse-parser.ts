/**
 * 极简 SSE 解析器（Adapter 读取 External Runtime 的 streaming 响应，第三关 §8.3）。
 * 逐行累积、按空行分隔块；块内解析 `event:` / `data:`（可多行，以 \n 合并）/ `id:`。
 * 与 4.8 `SseEventTransport` 的帧格式一致（`id:` / `event:` / `data:`）。
 */

export interface ParsedSseFrame {
  id?: number;
  event: string;
  data: string;
}

function parseBlock(block: string): ParsedSseFrame | undefined {
  const lines = block.split('\n');
  let event = '';
  const dataLines: string[] = [];
  let id: number | undefined;
  for (const line of lines) {
    if (line.startsWith('event: ')) {
      event = line.slice('event: '.length);
    } else if (line.startsWith('event:')) {
      event = line.slice('event:'.length).trim();
    } else if (line.startsWith('data: ')) {
      dataLines.push(line.slice('data: '.length));
    } else if (line.startsWith('data:')) {
      dataLines.push(line.slice('data:'.length).replace(/^ /, ''));
    } else if (line.startsWith('id: ')) {
      const v = Number(line.slice('id: '.length).trim());
      if (Number.isFinite(v)) id = v;
    } else if (line.startsWith('id:')) {
      const v = Number(line.slice('id:'.length).trim());
      if (Number.isFinite(v)) id = v;
    }
  }
  if (event === '') return undefined;
  return { id, event, data: dataLines.join('\n') };
}

/**
 * 增量解析：`push(chunk)` 返回本块解析出的完整事件；流结束调用 `finish()` 返回尾部半块。
 */
export class SseStreamParser {
  private buffer = '';

  push(chunk: string): ParsedSseFrame[] {
    this.buffer += chunk;
    const out: ParsedSseFrame[] = [];
    let idx: number;
    while ((idx = this.buffer.indexOf('\n\n')) !== -1) {
      const block = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 2);
      const parsed = parseBlock(block);
      if (parsed !== undefined) out.push(parsed);
    }
    return out;
  }

  finish(): ParsedSseFrame[] {
    const tail = this.buffer.trim();
    this.buffer = '';
    if (tail === '') return [];
    const parsed = parseBlock(tail);
    return parsed !== undefined ? [parsed] : [];
  }
}
