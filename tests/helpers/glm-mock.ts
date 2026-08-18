import http, { type IncomingMessage, type ServerResponse } from 'node:http';

/**
 * 5.9 Fake GLM（智谱 BigModel v4）服务器（本地 HTTP，OpenAI 兼容 `/chat/completions`）。
 * 不依赖真实互联网 / 真实 Key；用于 GLMRuntime 契约测试与 DB 端到端测试。
 *
 * - `POST /chat/completions`：body.stream=false → JSON 响应；stream=true → SSE（`data: {...}` + `[DONE]`）；
 *   baseUrl 含 `/api/paas/v4`（GLM 默认端点），runtime 在其后追加 `/chat/completions`；
 * - `GET /models`：连接测试端点（只读，返回模型清单）；
 * - **usage shape 与 GLM 官方一致（5.9）**：`usage.prompt_tokens / completion_tokens / total_tokens`
 *   （OpenAI 兼容；**GLM 不返回 cost / currency**，禁止 mock 伪造成本字段假绿）；
 * - 场景（scenario）：normal / empty / error-401 / error-429 / error-500 / malformed / sensitive；
 * - 重试测试：`errorCount` 指定前 N 次返回 500，之后成功；`errorCount429` 指定前 N 次返回 429（可带 Retry-After）；
 * - **mid-stream error（防御性，5.9）**：`midStreamError` 指定流中在产出 delta 后发送 `chunk.error` + `[DONE]`；
 *   GLM 通常以 `finish_reason='sensitive'` 返回内容安全拦截（sensitive 场景覆盖）；
 * - 断言：记录每次请求的 path / body / headers（含 system 角色传递 / apiKey / 无 cache_control）。
 */

export type GlmMockScenario =
  | 'normal'
  | 'empty'
  | 'error-401'
  | 'error-429'
  | 'error-500'
  | 'error-500-1301'
  | 'malformed'
  | 'sensitive';

export interface GlmMidStreamError {
  /** 数值 HTTP 状态（如 429 / 500）或 error_type 二选一。 */
  code?: number;
  /** OpenAI 兼容 error_type（如 rate_limit_exceeded / invalid_api_key）。 */
  errorType?: string;
  message?: string;
}

export interface MockGlmServer {
  baseUrl: string;
  port: number;
  requests: Array<{ path: string; body: Record<string, unknown>; authorization?: string }>;
  requestCount: number;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface GlmMockOptions {
  defaultScenario?: GlmMockScenario;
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
  /** mid-stream error（防御性）：流中产出 delta 后发送 chunk.error。 */
  midStreamError?: GlmMidStreamError;
  /** 是否校验 Authorization 头（默认不校验）。 */
  expectAuth?: string;
  /** GET /models 状态码（连接测试 / capability probe）；缺省 200。401=认证失败 / 404=probe 未确认。 */
  modelsStatus?: number;
}

const SSE_HEADERS = {
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-cache',
  Connection: 'keep-alive',
} as const;

/** GLM 官方 usage shape（无 cost / currency——不伪造）。 */
const GLM_USAGE = {
  prompt_tokens: 25,
  completion_tokens: 7,
  total_tokens: 32,
};

const GLM_MODELS = {
  model: 'fake-glm-model',
  data: [
    { id: 'glm-4-plus', object: 'model', owned_by: 'zhipu' },
    { id: 'glm-4-flash', object: 'model', owned_by: 'zhipu' },
  ],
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
    model: 'fake-glm-model',
    choices: [{ index, delta: { role: 'assistant', content: delta }, finish_reason: null }],
  })}\n\n`;
}

function sseFinishChunk(id: string, usage: Record<string, unknown>, finishReason = 'stop'): string {
  return `data: ${JSON.stringify({
    id,
    object: 'chat.completion.chunk',
    created: 1_700_000_000,
    model: 'fake-glm-model',
    choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
    usage,
  })}\n\n`;
}

function sseSensitiveChunk(id: string): string {
  // GLM 内容安全拦截：finish_reason='sensitive'（5.9 特有，V4 流式行为）
  return `data: ${JSON.stringify({
    id,
    object: 'chat.completion.chunk',
    created: 1_700_000_000,
    model: 'fake-glm-model',
    choices: [{ index: 0, delta: {}, finish_reason: 'sensitive' }],
  })}\n\n`;
}

function sseErrorChunk(id: string, err: GlmMidStreamError): string {
  const error: Record<string, unknown> = { message: err.message ?? 'upstream stream error' };
  if (err.code !== undefined) error.code = err.code;
  if (err.errorType !== undefined) error.metadata = { error_type: err.errorType };
  return `data: ${JSON.stringify({
    id,
    object: 'chat.completion.chunk',
    created: 1_700_000_000,
    model: 'fake-glm-model',
    error,
    choices: [{ index: 0, delta: {}, finish_reason: 'error' }],
  })}\n\n`;
}

export function createMockGlmServer(opts: GlmMockOptions = {}): MockGlmServer {
  const scenario = opts.defaultScenario ?? 'normal';
  const content = opts.content ?? '你好，我是 GLM。';
  const errorCount = opts.errorCount ?? 0;
  const errorCount429 = opts.errorCount429 ?? 0;
  const retryAfterSeconds = opts.retryAfterSeconds;
  const connectDelayMs = opts.connectDelayMs ?? 0;
  const chunkDelayMs = opts.chunkDelayMs ?? 0;
  const midStreamError = opts.midStreamError;
  const modelsStatus = opts.modelsStatus ?? 200;
  const requests: MockGlmServer['requests'] = [];
  let requestCount = 0;
  let requestSeq = 0;

  const server = http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
    // GET /models：连接测试 / capability probe（只读、无生成成本）
    if (req.method === 'GET' && req.url !== undefined && req.url.endsWith('/models')) {
      if (modelsStatus !== 200) {
        res.writeHead(modelsStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 1000, message: 'Invalid API key or endpoint' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(GLM_MODELS));
      return;
    }

    if (req.method !== 'POST' || req.url === undefined || !req.url.endsWith('/chat/completions')) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 1001, message: 'not found' } }));
      return;
    }
    requestSeq += 1;
    const body = await readJson(req);
    requestCount += 1;
    requests.push({ path: req.url!, body, authorization: req.headers.authorization });

    if (opts.expectAuth !== undefined && req.headers.authorization !== `Bearer ${opts.expectAuth}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 1000, message: 'authentication failed' } }));
      return;
    }

    if (connectDelayMs > 0) await sleep(connectDelayMs);

    // 429 重试测试（5.9 Review A）：transient 429 **无确定性 business code**（可带 Retry-After header）→ 按策略重试
    if (requestCount <= errorCount429) {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (retryAfterSeconds !== undefined) headers['Retry-After'] = String(retryAfterSeconds);
      res.writeHead(429, headers);
      res.end(JSON.stringify({ error: { message: 'Rate limit exceeded' } }));
      return;
    }

    // 500 重试测试：前 errorCount 次返回 500（transient，无确定性 business code）
    if (requestCount <= errorCount) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'upstream temporary failure' } }));
      return;
    }

    if (scenario === 'error-401') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 1000, message: 'Invalid API key' } }));
      return;
    }
    if (scenario === 'error-429') {
      // 5.9 Review A：智谱官方 `429 + code=1113` = 账户欠费 → **确定性，fail fast 不重试**
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (retryAfterSeconds !== undefined) headers['Retry-After'] = String(retryAfterSeconds);
      res.writeHead(429, headers);
      res.end(JSON.stringify({ error: { code: 1113, message: '您的账户已欠费，请充值后重试' } }));
      return;
    }
    if (scenario === 'error-500') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 1300, message: 'Internal server error' } }));
      return;
    }
    if (scenario === 'error-500-1301') {
      // 5.9 Review A：确定性 business code（内容安全 1301）随 5xx 返回 → 同样不得因 HTTP status 被误 retry
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 1301, message: '输入或生成内容可能包含不安全或敏感内容' } }));
      return;
    }
    if (scenario === 'malformed') {
      res.writeHead(200, SSE_HEADERS);
      res.write('data: {bad json\n\n');
      res.end(`data: [DONE]\n\n`);
      return;
    }

    const stream = body.stream === true;
    const completionId = `glmcmpl-fake-${requestSeq}`;
    if (!stream) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: completionId,
          object: 'chat.completion',
          created: 1_700_000_000,
          model: 'fake-glm-model',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: scenario === 'empty' ? '' : content },
              finish_reason: 'stop',
            },
          ],
          usage: GLM_USAGE,
        }),
      );
      return;
    }

    // 流式
    res.writeHead(200, SSE_HEADERS);
    const half = Math.ceil(content.length / 2);
    const first = content.slice(0, half);
    const second = content.slice(half);
    if (scenario === 'empty') {
      res.write(
        `data: ${JSON.stringify({ id: completionId, object: 'chat.completion.chunk', created: 1_700_000_000, model: 'fake-glm-model', choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`,
      );
      await sleep(chunkDelayMs);
      res.write(sseFinishChunk(completionId, GLM_USAGE));
      await sleep(chunkDelayMs);
      res.end(`data: [DONE]\n\n`);
      return;
    }
    res.write(sseChunk(completionId, first));
    await sleep(chunkDelayMs);

    // 5.9 特有：内容安全拦截——finish_reason='sensitive'（部分 delta 保留，终态 provider_error）
    if (scenario === 'sensitive') {
      res.write(sseSensitiveChunk(completionId));
      await sleep(chunkDelayMs);
      res.end(`data: [DONE]\n\n`);
      return;
    }

    // mid-stream error（防御性）：产出部分 delta 后发送 chunk.error + [DONE]（后续 [DONE] 不得完成）。
    if (midStreamError !== undefined) {
      res.write(sseErrorChunk(completionId, midStreamError));
      await sleep(chunkDelayMs);
      res.end(`data: [DONE]\n\n`);
      return;
    }

    res.write(sseChunk(completionId, second));
    await sleep(chunkDelayMs);
    res.write(sseFinishChunk(completionId, GLM_USAGE));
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
          this.baseUrl = `http://127.0.0.1:${addr.port}/api/paas/v4`;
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
