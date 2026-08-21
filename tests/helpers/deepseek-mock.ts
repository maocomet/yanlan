import http, { type IncomingMessage, type ServerResponse } from 'node:http';

/**
 * Gate 2b Fake DeepSeek 服务器（本地 HTTP，OpenAI 兼容 `/chat/completions`）。
 * 不依赖真实互联网 / 真实 Key；用于 DeepSeekRuntime 契约测试与 DB 端到端测试。
 *
 * - `POST /chat/completions`：body.stream=false → JSON 响应；stream=true → SSE（`data: {...}` + `[DONE]`）；
 *   baseUrl 为 `http://127.0.0.1:<port>`（DeepSeek 默认端点 `https://api.deepseek.com` **不含 /v1**，
 *   runtime 在其后追加 `/chat/completions`）；
 * - **usage shape 与 DeepSeek 官方一致（OpenAI 兼容，无 cost / currency——不伪造）**：
 *   `usage.prompt_tokens / completion_tokens / total_tokens` + `completion_tokens_details.reasoning_tokens`
 *   （reasoning 场景）+ `prompt_tokens_details.cached_tokens`；
 * - 场景（scenario）：normal / empty / error-401 / error-402 / error-429 / error-500 / malformed /
 *   reasoning（推理模型：先 reasoning_content 后 content，验证**推理不泄漏**）；
 * - **多字节边界**：`multibyteSplit` 把首字符 '你'（3 字节）的 UTF-8 字节拆到两次 `res.write`
 *   （第 2~3 字节之间），覆盖客户端 TextDecoder stream:true 的多字节边界处理；
 * - 重试测试：`errorCount` 指定前 N 次返回 500；`errorCount429` 指定前 N 次返回 429（可带 Retry-After）；
 * - **mid-stream error**：`midStreamError` 指定流中在产出 delta 后发送 `chunk.error` + `[DONE]`；
 * - 断言：记录每次请求的 path / body / headers（含 system 角色传递 / apiKey / stream_options）。
 */

export type DeepSeekMockScenario =
  | 'normal'
  | 'empty'
  | 'error-401'
  | 'error-402'
  | 'error-429'
  | 'error-500'
  | 'malformed'
  | 'reasoning';

export interface DeepSeekMidStreamError {
  /** 数值 HTTP 状态（如 429 / 500）或 error.type 二选一。 */
  code?: number;
  /** OpenAI 兼容 error.type（如 rate_limit_exceeded / authentication_error）。 */
  type?: string;
  message?: string;
}

export interface MockDeepSeekServer {
  baseUrl: string;
  port: number;
  requests: Array<{ path: string; body: Record<string, unknown>; authorization?: string }>;
  requestCount: number;
  start(): Promise<void>;
  stop(): Promise<void>;
}

/** 6.2 工具循环场景：round1 发流式 tool_calls 分片；round2（及之后）发正常最终文本。 */
export interface DeepSeekToolCallScenario {
  /** 工具名（缺省 web_search）。 */
  toolName?: string;
  /** `function.arguments` 原文（将被切成两段流式发出，覆盖 JSON 分片累积）；缺省固定。 */
  arguments?: string;
  /** 工具轮前/后的可见文本（可空；覆盖纯工具轮）。 */
  preToolContent?: string;
  /** 第二轮（及之后）最终文本；缺省 opts.content。 */
  finalContent?: string;
  /** 每轮都发 tool_calls（循环上限测试用：模型持续请求工具直至触发上限）。 */
  everyRound?: boolean;
}

export interface DeepSeekMockOptions {
  defaultScenario?: DeepSeekMockScenario;
  /** 6.2 工具循环场景（开启后：首请求发 tool_calls 分片轮，后续请求发正常最终文本轮）。 */
  toolCallScenario?: DeepSeekToolCallScenario;
  /** 流式增量文本（normal 场景）；缺省固定两段。 */
  content?: string;
  /** 前 N 次请求返回 500（重试测试），之后按 scenario 正常响应。 */
  errorCount?: number;
  /** 前 N 次请求返回 429（Retry-After 测试），之后正常。 */
  errorCount429?: number;
  /** 429 响应的 `Retry-After` header（秒）。 */
  retryAfterSeconds?: number;
  /** 响应前延迟（ms，超时测试用）。 */
  connectDelayMs?: number;
  /** 每个流式 chunk 之间的延迟（ms，abort 测试用：让流在 abort 前保持打开）。 */
  chunkDelayMs?: number;
  /** mid-stream error：流中产出 delta 后发送 chunk.error。 */
  midStreamError?: DeepSeekMidStreamError;
  /** 是否校验 Authorization 头（默认不校验）。 */
  expectAuth?: string;
  /** 把首字符（多字节 '你'）的 UTF-8 字节拆到两次 write（多字节边界测试）。 */
  multibyteSplit?: boolean;
  /** GET /models 状态码（模型刷新 / 连接测试）；缺省 200。401=认证失败。 */
  modelsStatus?: number;
}

const SSE_HEADERS = {
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-cache',
  Connection: 'keep-alive',
} as const;

/** DeepSeek 官方 usage shape（OpenAI 兼容；无 cost / currency——不伪造）。 */
const DEEPSEEK_USAGE = {
  prompt_tokens: 25,
  completion_tokens: 7,
  total_tokens: 32,
};

const DEEPSEEK_REASONING_USAGE = {
  prompt_tokens: 25,
  completion_tokens: 7,
  total_tokens: 32,
  completion_tokens_details: { reasoning_tokens: 3 },
  prompt_tokens_details: { cached_tokens: 1 },
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function sseChunk(id: string, delta: string, index = 0): string {
  return `data: ${JSON.stringify({
    id,
    object: 'chat.completion.chunk',
    created: 1_700_000_000,
    model: 'fake-deepseek-model',
    choices: [{ index, delta: { role: 'assistant', content: delta }, finish_reason: null }],
  })}\n\n`;
}

function sseReasoningChunk(id: string, delta: string): string {
  // DeepSeek 推理模型：delta.reasoning_content（**不得泄漏给客户端**）。
  return `data: ${JSON.stringify({
    id,
    object: 'chat.completion.chunk',
    created: 1_700_000_000,
    model: 'fake-deepseek-model',
    choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: delta }, finish_reason: null }],
  })}\n\n`;
}

function sseFinishChunk(id: string, usage: Record<string, unknown>, finishReason = 'stop'): string {
  return `data: ${JSON.stringify({
    id,
    object: 'chat.completion.chunk',
    created: 1_700_000_000,
    model: 'fake-deepseek-model',
    choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
    usage,
  })}\n\n`;
}

function sseErrorChunk(id: string, err: DeepSeekMidStreamError): string {
  const error: Record<string, unknown> = { message: err.message ?? 'upstream stream error' };
  if (err.code !== undefined) error.code = err.code;
  if (err.type !== undefined) error.type = err.type;
  return `data: ${JSON.stringify({
    id,
    object: 'chat.completion.chunk',
    created: 1_700_000_000,
    model: 'fake-deepseek-model',
    error,
    choices: [{ index: 0, delta: {}, finish_reason: 'error' }],
  })}\n\n`;
}

/** 6.2：单个 `delta.tool_calls[i]` 分片帧（OpenAI 兼容；name / arguments 按调用方分片）。 */
function sseToolCallDeltaChunk(id: string, toolCall: Record<string, unknown>): string {
  return `data: ${JSON.stringify({
    id,
    object: 'chat.completion.chunk',
    created: 1_700_000_000,
    model: 'fake-deepseek-model',
    choices: [{ index: 0, delta: { tool_calls: [toolCall] }, finish_reason: null }],
  })}\n\n`;
}

/** 6.2：构造工具轮 SSE 帧序列（可选前置文本 + name/arguments 分片 + finish_reason='tool_calls' + usage）。 */
function toolCallRoundFrames(id: string, tc: DeepSeekToolCallScenario): string[] {
  const toolName = tc.toolName ?? 'web_search';
  const args = tc.arguments ?? '{"query":"北京今天天气"}';
  const pre = tc.preToolContent ?? '';
  const frames: string[] = [];
  if (pre !== '') frames.push(sseChunk(id, pre));
  const nameHalf = Math.ceil(toolName.length / 2);
  const argsHalf = Math.ceil(args.length / 2);
  frames.push(
    sseToolCallDeltaChunk(id, {
      index: 0,
      id: 'call_ds_1',
      type: 'function',
      function: { name: toolName.slice(0, nameHalf), arguments: '' },
    }),
  );
  frames.push(
    sseToolCallDeltaChunk(id, {
      index: 0,
      function: { name: toolName.slice(nameHalf), arguments: args.slice(0, argsHalf) },
    }),
  );
  frames.push(sseToolCallDeltaChunk(id, { index: 0, function: { arguments: args.slice(argsHalf) } }));
  frames.push(sseFinishChunk(id, DEEPSEEK_USAGE, 'tool_calls'));
  return frames;
}

export function createMockDeepSeekServer(opts: DeepSeekMockOptions = {}): MockDeepSeekServer {
  const scenario = opts.defaultScenario ?? 'normal';
  const content = opts.content ?? '你好，我是 DeepSeek。';
  const errorCount = opts.errorCount ?? 0;
  const errorCount429 = opts.errorCount429 ?? 0;
  const retryAfterSeconds = opts.retryAfterSeconds;
  const connectDelayMs = opts.connectDelayMs ?? 0;
  const chunkDelayMs = opts.chunkDelayMs ?? 0;
  const midStreamError = opts.midStreamError;
  const requests: MockDeepSeekServer['requests'] = [];
  let requestCount = 0;
  let requestSeq = 0;

  const server = http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
    // GET /models：模型刷新 / 连接测试（只读、无生成成本；官方响应 data[] 仅含 id/object/owned_by）。
    if (req.method === 'GET' && req.url !== undefined && req.url.endsWith('/models')) {
      const modelsStatus = opts.modelsStatus ?? 200;
      if (modelsStatus !== 200) {
        res.writeHead(modelsStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'models unavailable' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: [
            { id: 'deepseek-chat', object: 'model', owned_by: 'deepseek' },
            { id: 'deepseek-reasoner', object: 'model', owned_by: 'deepseek' },
          ],
        }),
      );
      return;
    }

    if (req.method !== 'POST' || req.url === undefined || !req.url.endsWith('/chat/completions')) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'not found' } }));
      return;
    }
    requestSeq += 1;
    const body = await readJson(req);
    requestCount += 1;
    requests.push({ path: req.url!, body, authorization: req.headers.authorization });

    if (opts.expectAuth !== undefined && req.headers.authorization !== `Bearer ${opts.expectAuth}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Invalid API key', type: 'authentication_error' } }));
      return;
    }

    if (connectDelayMs > 0) await sleep(connectDelayMs);

    // 429 重试测试：前 errorCount429 次返回 429（可带 Retry-After header）
    if (requestCount <= errorCount429) {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (retryAfterSeconds !== undefined) headers['Retry-After'] = String(retryAfterSeconds);
      res.writeHead(429, headers);
      res.end(JSON.stringify({ error: { message: 'Rate limit exceeded', type: 'rate_limit_exceeded' } }));
      return;
    }

    // 500 重试测试：前 errorCount 次返回 500
    if (requestCount <= errorCount) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'upstream temporary failure', type: 'server_error' } }));
      return;
    }

    if (scenario === 'error-401') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Invalid API key', type: 'authentication_error' } }));
      return;
    }
    if (scenario === 'error-402') {
      res.writeHead(402, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Insufficient Balance', type: 'insufficient_balance' } }));
      return;
    }
    if (scenario === 'error-429') {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (retryAfterSeconds !== undefined) headers['Retry-After'] = String(retryAfterSeconds);
      res.writeHead(429, headers);
      res.end(JSON.stringify({ error: { message: 'Rate limit exceeded', type: 'rate_limit_exceeded' } }));
      return;
    }
    if (scenario === 'error-500') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Internal server error', type: 'server_error' } }));
      return;
    }
    if (scenario === 'malformed') {
      res.writeHead(200, SSE_HEADERS);
      res.write('data: {bad json\n\n');
      res.end(`data: [DONE]\n\n`);
      return;
    }

    const stream = body.stream === true;
    const completionId = `dschatcmpl-fake-${requestSeq}`;
    if (!stream) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const message = {
        role: 'assistant',
        content: scenario === 'empty' ? '' : content,
      } as Record<string, unknown>;
      // 推理模型非流：返回 reasoning_content（**不得泄漏**，runtime 只取 content）。
      if (scenario === 'reasoning') {
        message.reasoning_content = '（这是内部推理过程，不应出现在最终回复）';
      }
      res.end(
        JSON.stringify({
          id: completionId,
          object: 'chat.completion',
          created: 1_700_000_000,
          model: 'fake-deepseek-model',
          choices: [{ index: 0, message, finish_reason: 'stop' }],
          usage: scenario === 'reasoning' ? DEEPSEEK_REASONING_USAGE : DEEPSEEK_USAGE,
        }),
      );
      return;
    }

    // 流式
    res.writeHead(200, SSE_HEADERS);
    // 6.2 工具循环场景：首请求发 tool_calls 分片轮；后续请求发正常最终文本轮（含 usage）。
    // `everyRound` 时每轮都发 tool_calls（循环上限测试：模型持续请求工具直至触发上限）。
    if (opts.toolCallScenario !== undefined) {
      if (requestCount === 1 || opts.toolCallScenario.everyRound === true) {
        for (const frame of toolCallRoundFrames(completionId, opts.toolCallScenario)) {
          res.write(frame);
          await sleep(chunkDelayMs);
        }
        res.end(`data: [DONE]\n\n`);
        return;
      }
      const finalContent = opts.toolCallScenario.finalContent ?? content;
      const halfFinal = Math.ceil(finalContent.length / 2);
      res.write(sseChunk(completionId, finalContent.slice(0, halfFinal)));
      await sleep(chunkDelayMs);
      res.write(sseChunk(completionId, finalContent.slice(halfFinal)));
      await sleep(chunkDelayMs);
      res.write(sseFinishChunk(completionId, DEEPSEEK_USAGE));
      await sleep(chunkDelayMs);
      res.end(`data: [DONE]\n\n`);
      return;
    }
    const half = Math.ceil(content.length / 2);
    const first = content.slice(0, half);
    const second = content.slice(half);
    if (scenario === 'empty') {
      res.write(
        `data: ${JSON.stringify({ id: completionId, object: 'chat.completion.chunk', created: 1_700_000_000, model: 'fake-deepseek-model', choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`,
      );
      await sleep(chunkDelayMs);
      res.write(sseFinishChunk(completionId, DEEPSEEK_USAGE));
      await sleep(chunkDelayMs);
      res.end(`data: [DONE]\n\n`);
      return;
    }
    // 推理场景：先发 reasoning_content（隐藏推理），再发 content（可见答复）。
    if (scenario === 'reasoning') {
      res.write(sseReasoningChunk(completionId, '（这是内部推理过程，不应出现在最终回复）'));
      await sleep(chunkDelayMs);
      res.write(sseChunk(completionId, first));
      await sleep(chunkDelayMs);
      res.write(sseChunk(completionId, second));
      await sleep(chunkDelayMs);
      res.write(sseFinishChunk(completionId, DEEPSEEK_REASONING_USAGE));
      await sleep(chunkDelayMs);
      res.end(`data: [DONE]\n\n`);
      return;
    }
    // mid-stream error：产出部分 delta 后发送 chunk.error + [DONE]（后续 [DONE] 不得完成）。
    if (midStreamError !== undefined) {
      res.write(sseChunk(completionId, first));
      await sleep(chunkDelayMs);
      res.write(sseErrorChunk(completionId, midStreamError));
      await sleep(chunkDelayMs);
      res.end(`data: [DONE]\n\n`);
      return;
    }

    // 多字节边界：把首字符 '你'（3 字节 UTF-8）拆到两次 write（第 2~3 字节之间），
    // 客户端 TextDecoder stream:true 必须缓冲半字节直到完整字符到达。
    if (opts.multibyteSplit === true) {
      const frame = sseChunk(completionId, '你');
      const buf = Buffer.from(frame, 'utf8');
      const splitAt = buf.indexOf(Buffer.from('你', 'utf8')) + 2; // '你' 的第 2~3 字节之间
      await writeBuf(res, buf.subarray(0, splitAt));
      await sleep(chunkDelayMs);
      await writeBuf(res, buf.subarray(splitAt));
      await sleep(chunkDelayMs);
      const rest = content.slice(1);
      res.write(sseChunk(completionId, rest));
      await sleep(chunkDelayMs);
      res.write(sseFinishChunk(completionId, DEEPSEEK_USAGE));
      await sleep(chunkDelayMs);
      res.end(`data: [DONE]\n\n`);
      return;
    }

    res.write(sseChunk(completionId, first));
    await sleep(chunkDelayMs);
    res.write(sseChunk(completionId, second));
    await sleep(chunkDelayMs);
    res.write(sseFinishChunk(completionId, DEEPSEEK_USAGE));
    await sleep(chunkDelayMs);
    res.end(`data: [DONE]\n\n`);
  });

  return {
    baseUrl: '',
    port: 0,
    requests,
    requestCount: 0,
    async start(): Promise<void> {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          const addr = server.address() as { port: number };
          this.port = addr.port;
          this.baseUrl = `http://127.0.0.1:${addr.port}`;
          resolve();
        });
      });
    },
    async stop(): Promise<void> {
      await new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    },
  };
}

function writeBuf(res: ServerResponse, buf: Buffer): Promise<void> {
  return new Promise<void>((resolve) => {
    res.write(buf, () => resolve());
  });
}

function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let buf = '';
    req.on('data', (c: Buffer) => {
      buf += c.toString('utf8');
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(buf) as Record<string, unknown>);
      } catch (err) {
        reject(err as Error);
      }
    });
    req.on('error', reject);
  });
}
