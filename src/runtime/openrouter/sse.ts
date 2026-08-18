/**
 * OpenRouter（OpenAI 兼容）SSE 解析器（5.8）。
 *
 * OpenRouter `POST /chat/completions` 流式响应用 OpenAI 兼容格式：
 * - 每帧一个（或多个）`data: {json}` 行，空行分隔；
 * - 结束哨兵：`data: [DONE]`；
 * - 本解析器只关心 `data:` 行（忽略 `event:` / `id:` / 注释行），
 *   多条 `data:` 按 SSE 规范以 `\n` 合并成单帧 data。
 */

export interface OpenRouterSseFrame {
  data: string;
}

/** SSE 结束哨兵（OpenAI 兼容）。 */
export const OPENROUTER_DONE = '[DONE]';

function extractDataLines(block: string): string | undefined {
  const lines = block.split('\n');
  const dataLines: string[] = [];
  for (const line of lines) {
    if (line.startsWith('data: ')) dataLines.push(line.slice('data: '.length));
    else if (line.startsWith('data:')) dataLines.push(line.slice('data:'.length).replace(/^ /, ''));
    // 其余行（event: / id: / :comment / 空）忽略
  }
  if (dataLines.length === 0) return undefined;
  return dataLines.join('\n');
}

/**
 * 增量解析：`push(chunk)` 返回本块解析出的完整帧；流结束调用 `finish()` 返回尾部半帧。
 * 兼容 `\r\n` / `\n` 行尾（归一化为 `\n`）。
 */
export class OpenRouterSseParser {
  private buffer = '';

  push(chunk: string): OpenRouterSseFrame[] {
    this.buffer += chunk.replace(/\r\n/g, '\n');
    const out: OpenRouterSseFrame[] = [];
    let idx: number;
    while ((idx = this.buffer.indexOf('\n\n')) !== -1) {
      const block = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 2);
      const data = extractDataLines(block);
      if (data !== undefined) out.push({ data });
    }
    return out;
  }

  finish(): OpenRouterSseFrame[] {
    const tail = this.buffer.trim();
    this.buffer = '';
    if (tail === '') return [];
    const data = extractDataLines(tail);
    return data !== undefined ? [{ data }] : [];
  }
}
