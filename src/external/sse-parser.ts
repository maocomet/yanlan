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
  // SSE 允许 CRLF / LF / CR 三种行尾。先在块内归一化，避免把 `event` 解析成
  // `done\r`，也避免多条 `data:` 因残留 CR 被拼成非法 JSON。
  const lines = block.replace(/\r\n?/g, '\n').split('\n');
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
    let boundary: RegExpMatchArray | null;
    // 不在单个 chunk 上预先替换 CRLF：`\r` / `\n` 可能恰好被拆到两个网络 chunk，
    // 原样缓冲后识别三种空行分隔符才能保证跨 chunk 正确。
    while ((boundary = this.buffer.match(/\r\n\r\n|\n\n|\r\r/)) !== null) {
      const idx = boundary.index!;
      const block = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + boundary[0].length);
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
