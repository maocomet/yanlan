import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  type ExternalGenerateRequest,
  type ExternalGenerateResponse,
  type ExternalSseEventType,
  type ExternalToolResultRequest,
  type ExternalUsage,
} from './protocol.js';

/**
 * 4.9 MockExternalRuntime：独立可启动的 HTTP 服务，实现第三关 §8 协议
 * （status / generate stream:false·true / abort 幂等 / usage / quota 预留 / tool.call 闭环 / 错误注入）。
 *
 * 边界：Mock 是"远程模型执行"的替身，**不产生本地主库 message_id**、不查任何数据库、
 * 不自行连工具服务（tool 执行归 Backend，经 POST /v1/tool-results 回传）。fake credential only。
 *
 * 确定性：场景（scenario）与故障（fault）经请求 `params.mock_scenario` / `params.mock_fault`
 * 注入（Adapter 透传 runtime 参数），固定文本 / 固定步进，无随机输出内容。
 */

export type MockScenario = 'normal' | 'multi-bubble' | 'tool-loop' | 'error' | 'unavailable-usage' | 'malformed';
export type MockFault = 'timeout' | 'provider_error';

const MOCK_PROVIDER = 'mock-external-runtime';
const SSE_HEADERS = {
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-cache',
  Connection: 'keep-alive',
} as const;

const OFFICIAL_USAGE: ExternalUsage = {
  input_tokens: 120,
  output_tokens: 80,
  total_tokens: 200,
  accuracy: 'official',
  derived_fields: ['total_tokens'],
};

/** unavailable：字段置 null（不伪造成 0），accuracy='unavailable'（§十四）。 */
const UNAVAILABLE_USAGE: ExternalUsage = {
  input_tokens: null,
  output_tokens: null,
  total_tokens: null,
  accuracy: 'unavailable',
  derived_fields: [],
};

export interface MockRuntimeOptions {
  /** 期望的 Bearer service token（fake）。未配置则不做服务间鉴权。 */
  serviceToken?: string;
  host?: string;
  port?: number;
  defaultScenario?: MockScenario;
  /** 首事件前延迟（ms）：模拟 pending 窗口（五态测试）。 */
  startDelayMs?: number;
  /** fault=timeout 的响应延迟（ms）。 */
  timeoutDelayMs?: number;
  /** GET /v1/usage 的 accuracy（official / unavailable）。 */
  usageAccuracy?: 'official' | 'unavailable';
  /** GET /v1/quota 的支持态（supported / unsupported）。 */
  quota?: 'supported' | 'unsupported';
  version?: string;
}

/** 单运行状态（测试可检查 /v1/status 五态）。 */
export interface MockRun {
  generationId: string;
  status: 'pending' | 'running' | 'completed' | 'aborted' | 'error';
  externalMessageIds: string[];
  externalToolCallIds: string[];
  usage: ExternalUsage | null;
  error: { code?: string; message?: string } | null;
  createdAt: number;
  scenario: MockScenario;
  /** 收到最近一次 tool-results（测试断言）。 */
  lastToolResult?: ExternalToolResultRequest;
}

interface MockStep {
  wait: number;
  /** 执行：写事件 / 写原始文本。返回 'pause' 表示等待 tool-results 续链。 */
  run: (
    emit: (event: ExternalSseEventType, data: unknown) => void,
    raw: (text: string) => void,
    run: MockRun,
  ) => void | 'pause';
}

interface ActiveStream {
  res: ServerResponse;
  closed: boolean;
  timers: Set<NodeJS.Timeout>;
}

/** 内部 run 状态：步骤执行上下文。 */
interface InternalRun {
  steps: MockStep[];
  stepIndex: number;
  resume: (() => void) | null;
}

export interface MockExternalRuntimeServer {
  baseUrl: string;
  port: number;
  runs: Map<string, MockRun>;
  toolResults: ExternalToolResultRequest[];
  /** 最近一次 /v1/generate wire 请求（测试断言 ID 所有权）。 */
  lastGenerateRequest?: ExternalGenerateRequest;
  lastRequestId?: string;
  lastServiceId?: string;
  start(): Promise<void>;
  stop(): Promise<void>;
}

function step(wait: number, run: MockStep['run']): MockStep {
  return { wait, run };
}

/** 每个场景以步骤序列表达；固定文本 / 固定步进。 */
function normalSteps(r: ExternalGenerateRequest, usage: ExternalUsage): MockStep[] {
  const g = r.generation_id;
  const content = '你好！我是檐岚。';
  return [
    step(0, (w) => w('started', { generation_id: g, runtime_type: 'external', provider: MOCK_PROVIDER, model: r.model, started_at: new Date().toISOString() })),
    step(5, (w) => w('message.started', { generation_id: g, external_message_id: 'ext_1', seq_in_generation: 1 })),
    step(5, (w) => w('text.delta', { generation_id: g, external_message_id: 'ext_1', delta: '你好！' })),
    step(5, (w) => w('text.delta', { generation_id: g, external_message_id: 'ext_1', delta: '我是檐岚。' })),
    step(5, (w) => w('message.completed', { generation_id: g, external_message_id: 'ext_1', role: 'assistant', content, seq: 1 })),
    step(5, (w, _raw, run) => {
      run.externalMessageIds = ['ext_1'];
      run.usage = usage;
      w('done', { generation_id: g, status: 'completed', external_message_ids: ['ext_1'], usage });
    }),
  ];
}

function multiBubbleSteps(r: ExternalGenerateRequest): MockStep[] {
  const g = r.generation_id;
  const b1 = '第一条消息：你好。';
  const b2 = '第二条消息：再见。';
  return [
    step(0, (w) => w('started', { generation_id: g, runtime_type: 'external', provider: MOCK_PROVIDER, model: r.model, started_at: new Date().toISOString() })),
    step(5, (w) => w('message.started', { generation_id: g, external_message_id: 'ext_1', seq_in_generation: 1 })),
    step(5, (w) => w('text.delta', { generation_id: g, external_message_id: 'ext_1', delta: '第一条消息：' })),
    step(5, (w) => w('text.delta', { generation_id: g, external_message_id: 'ext_1', delta: '你好。' })),
    step(5, (w) => w('message.completed', { generation_id: g, external_message_id: 'ext_1', role: 'assistant', content: b1, seq: 1 })),
    step(5, (w) => w('message.started', { generation_id: g, external_message_id: 'ext_2', seq_in_generation: 2 })),
    step(5, (w) => w('text.delta', { generation_id: g, external_message_id: 'ext_2', delta: '第二条消息：' })),
    step(5, (w) => w('text.delta', { generation_id: g, external_message_id: 'ext_2', delta: '再见。' })),
    step(5, (w) => w('message.completed', { generation_id: g, external_message_id: 'ext_2', role: 'assistant', content: b2, seq: 2 })),
    step(5, (w, _raw, run) => {
      run.externalMessageIds = ['ext_1', 'ext_2'];
      run.usage = OFFICIAL_USAGE;
      w('done', { generation_id: g, status: 'completed', external_message_ids: ['ext_1', 'ext_2'], usage: OFFICIAL_USAGE });
    }),
  ];
}

function toolLoopSteps(r: ExternalGenerateRequest): MockStep[] {
  const g = r.generation_id;
  const full = '好的，我来查一下天气。北京今天晴，气温 23°C。';
  // 8.1（8-7）：`params.mock_tool_name` 可覆盖 tool.call 的工具名（缺省 web_search）——
  // 供 MCP 失败演练注入 MCP 工具名（t_alpha）走同一 tool-loop 闭环，不新增 Mock 协议。
  const toolName = (r.params?.['mock_tool_name'] as string | undefined) ?? 'web_search';
  return [
    step(0, (w) => w('started', { generation_id: g, runtime_type: 'external', provider: MOCK_PROVIDER, model: r.model, started_at: new Date().toISOString() })),
    step(5, (w) => w('message.started', { generation_id: g, external_message_id: 'ext_1', seq_in_generation: 1 })),
    step(5, (w) => w('text.delta', { generation_id: g, external_message_id: 'ext_1', delta: '好的，我来查一下天气。' })),
    step(5, (w, _raw, run) => {
      run.externalToolCallIds = ['ext_t1'];
      w('tool.call', { generation_id: g, external_tool_call_id: 'ext_t1', tool_name: toolName, arguments: { query: '北京今天天气' } });
      return 'pause'; // 等待 POST /v1/tool-results 续链
    }),
    step(5, (w) => w('text.delta', { generation_id: g, external_message_id: 'ext_1', delta: '北京今天晴，' })),
    step(5, (w) => w('text.delta', { generation_id: g, external_message_id: 'ext_1', delta: '气温 23°C。' })),
    step(5, (w) => w('message.completed', { generation_id: g, external_message_id: 'ext_1', role: 'assistant', content: full, seq: 1 })),
    step(5, (w, _raw, run) => {
      run.externalMessageIds = ['ext_1'];
      run.usage = OFFICIAL_USAGE;
      w('done', { generation_id: g, status: 'completed', external_message_ids: ['ext_1'], usage: OFFICIAL_USAGE });
    }),
  ];
}

function errorSteps(r: ExternalGenerateRequest, token: string): MockStep[] {
  const g = r.generation_id;
  const msg = `provider_error: upstream rejected token "Bearer ${token}"`;
  return [
    step(0, (w) => w('started', { generation_id: g, runtime_type: 'external', provider: MOCK_PROVIDER, model: r.model, started_at: new Date().toISOString() })),
    step(5, (w) => w('message.started', { generation_id: g, external_message_id: 'ext_1', seq_in_generation: 1 })),
    step(5, (w) => w('text.delta', { generation_id: g, external_message_id: 'ext_1', delta: '部分输出。' })),
    step(5, (w, _raw, run) => {
      run.status = 'error';
      run.error = { code: 'provider_error', message: msg };
      w('error', { generation_id: g, status: 'failed', error: { code: 'provider_error', message: msg } });
    }),
  ];
}

/** malformed：SSE 流内写一段非法 JSON（Adapter 解析失败 → invalid_runtime_response）。 */
function malformedSteps(r: ExternalGenerateRequest): MockStep[] {
  const g = r.generation_id;
  return [
    step(0, (w) => w('started', { generation_id: g, runtime_type: 'external', provider: MOCK_PROVIDER, model: r.model, started_at: new Date().toISOString() })),
    step(5, (w) => w('message.started', { generation_id: g, external_message_id: 'ext_1', seq_in_generation: 1 })),
    step(5, (w) => w('text.delta', { generation_id: g, external_message_id: 'ext_1', delta: '坏数据' })),
    step(5, (_w, raw) => {
      raw(`event: text.delta\ndata: {"generation_id":"${g}"\n\n`);
    }),
  ];
}

function timeoutStreamSteps(r: ExternalGenerateRequest): MockStep[] {
  const g = r.generation_id;
  return [
    step(0, (w) => w('started', { generation_id: g, runtime_type: 'external', provider: MOCK_PROVIDER, model: r.model, started_at: new Date().toISOString() })),
    step(200, (w, _raw, run) => {
      run.status = 'error';
      run.error = { code: 'timeout', message: 'mock simulated upstream timeout' };
      w('error', { generation_id: g, status: 'failed', error: { code: 'timeout', message: 'mock simulated upstream timeout' } });
    }),
  ];
}

function providerErrorStreamSteps(r: ExternalGenerateRequest): MockStep[] {
  const g = r.generation_id;
  return [
    step(0, (w) => w('started', { generation_id: g, runtime_type: 'external', provider: MOCK_PROVIDER, model: r.model, started_at: new Date().toISOString() })),
    step(50, (w, _raw, run) => {
      run.status = 'error';
      run.error = { code: 'provider_error', message: 'mock provider exploded' };
      w('error', { generation_id: g, status: 'failed', error: { code: 'provider_error', message: 'mock provider exploded' } });
    }),
  ];
}

function readMockFault(params: Record<string, unknown> | undefined): MockFault | undefined {
  const v = params?.['mock_fault'];
  return v === 'timeout' || v === 'provider_error' ? v : undefined;
}

function readMockScenario(params: Record<string, unknown> | undefined, def: MockScenario): MockScenario {
  const v = params?.['mock_scenario'];
  const known: readonly MockScenario[] = ['normal', 'multi-bubble', 'tool-loop', 'error', 'unavailable-usage', 'malformed'];
  return (known as readonly unknown[]).includes(v) ? (v as MockScenario) : def;
}

/** 校验请求含 system_prompt 与完整 messages[]（因果顺序，第三关 §8.10 / §8.2）。 */
function validateGenerateRequest(b: unknown): string | null {
  if (typeof b !== 'object' || b === null) return 'request must be a JSON object';
  const r = b as Record<string, unknown>;
  if (typeof r.request_id !== 'string' || r.request_id === '') return 'request_id is required';
  if (typeof r.generation_id !== 'string' || r.generation_id === '') return 'generation_id is required';
  if (typeof r.conversation_id !== 'string' || r.conversation_id === '') return 'conversation_id is required';
  if (typeof r.agent_id !== 'string' || r.agent_id === '') return 'agent_id is required';
  if (typeof r.model !== 'string' || r.model === '') return 'model is required';
  if (typeof r.system_prompt !== 'string' || r.system_prompt === '') return 'system_prompt is required and must be non-empty';
  if (!Array.isArray(r.messages) || r.messages.length === 0) return 'messages[] is required and must be non-empty';
  for (const m of r.messages) {
    if (typeof m !== 'object' || m === null) return 'each message must be an object';
    const msg = m as Record<string, unknown>;
    const role = msg.role;
    if (role !== 'user' && role !== 'assistant' && role !== 'system') return 'message role must be user | assistant | system';
    if (typeof msg.content !== 'string') return 'message content is required';
    if (typeof msg.message_id !== 'string' || msg.message_id === '') return 'message message_id is required';
  }
  const firstNonSystem = r.messages.find((m) => (m as Record<string, unknown>).role !== 'system');
  if (firstNonSystem !== undefined && (firstNonSystem as Record<string, unknown>).role !== 'user') {
    return 'messages[] causal order: first non-system message must be role=user';
  }
  return null;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      chunks.push(c);
      size += c.length;
      if (size > 1_048_576) {
        req.destroy();
        resolve(undefined);
      }
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (raw.trim() === '') {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve(undefined);
      }
    });
    req.on('error', () => resolve(undefined));
  });
}

/** 创建 Mock External Runtime 服务（跨进程 HTTP；本阶段 HTTP 而非 HTTPS，fake credential）。 */
export function createMockExternalRuntime(options: MockRuntimeOptions = {}): MockExternalRuntimeServer {
  const opts: Required<Pick<MockRuntimeOptions, 'host' | 'port' | 'defaultScenario' | 'startDelayMs' | 'timeoutDelayMs' | 'usageAccuracy' | 'quota' | 'version'>> &
    Pick<MockRuntimeOptions, 'serviceToken'> = {
    host: options.host ?? '127.0.0.1',
    port: options.port ?? 0,
    defaultScenario: options.defaultScenario ?? 'normal',
    startDelayMs: options.startDelayMs ?? 0,
    timeoutDelayMs: options.timeoutDelayMs ?? 3000,
    usageAccuracy: options.usageAccuracy ?? 'official',
    quota: options.quota ?? 'supported',
    version: options.version ?? '0.1.0',
    serviceToken: options.serviceToken,
  };

  let server: Server | undefined;
  let baseUrl = '';
  let port = 0;
  const runs = new Map<string, MockRun>();
  const internals = new Map<string, InternalRun>();
  const streams = new Map<string, ActiveStream>();
  const toolResults: ExternalToolResultRequest[] = [];
  let lastGenerateRequest: ExternalGenerateRequest | undefined;
  let lastRequestId: string | undefined;
  let lastServiceId: string | undefined;

  function writeEvent(stream: ActiveStream, event: ExternalSseEventType, data: unknown, run: MockRun): void {
    if (stream.closed) return;
    if (run.status === 'pending') run.status = 'running';
    stream.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    if (event === 'done') run.status = 'completed';
    else if (event === 'error') run.status = 'error';
    else if (event === 'aborted') run.status = 'aborted';
  }

  function endStream(gen: string): void {
    const stream = streams.get(gen);
    if (stream !== undefined) {
      for (const t of stream.timers) clearTimeout(t);
      stream.timers.clear();
      if (!stream.closed) {
        stream.closed = true;
        try {
          stream.res.end();
        } catch {
          /* ignore */
        }
      }
      streams.delete(gen);
    }
    const internal = internals.get(gen);
    if (internal !== undefined) {
      internal.resume = null;
    }
  }

  function scheduleChain(gen: string): void {
    const run = runs.get(gen);
    const stream = streams.get(gen);
    const internal = internals.get(gen);
    if (run === undefined || stream === undefined || internal === undefined || stream.closed) return;
    if (run.status === 'aborted' || run.status === 'error') {
      // 终态（error/aborted）已写事件 → 关闭 SSE 响应（避免连接泄漏，server.close() 挂起）
      endStream(gen);
      return;
    }
    if (internal.stepIndex >= internal.steps.length) {
      endStream(gen);
      return;
    }
    const current = internal.steps[internal.stepIndex]!;
    const t = setTimeout(() => {
      stream.timers.delete(t);
      if (stream.closed) return;
      if (run.status === 'aborted') return;
      internal.stepIndex += 1;
      const result = current.run(
        (event, data) => writeEvent(stream, event, data, run),
        (text) => {
          if (!stream.closed) stream.res.write(text);
        },
        run,
      );
      if (result === 'pause') {
        internal.resume = () => {
          internal.resume = null;
          scheduleChain(gen);
        };
        return;
      }
      scheduleChain(gen);
    }, current.wait);
    stream.timers.add(t);
  }

  function startSse(r: ExternalGenerateRequest, res: ServerResponse, run: MockRun, steps: MockStep[]): void {
    res.writeHead(200, SSE_HEADERS);
    res.flushHeaders();
    const stream: ActiveStream = { res, closed: false, timers: new Set() };
    streams.set(r.generation_id, stream);
    internals.set(r.generation_id, { steps, stepIndex: 0, resume: null });
    run.status = 'pending'; // 首事件前保持 pending（五态窗口）
    res.on('close', () => {
      if (!stream.closed) {
        stream.closed = true;
        for (const t of stream.timers) clearTimeout(t);
        stream.timers.clear();
        streams.delete(r.generation_id);
      }
    });
    const t0 = setTimeout(() => {
      stream.timers.delete(t0);
      if (stream.closed) return;
      scheduleChain(r.generation_id);
    }, opts.startDelayMs);
    stream.timers.add(t0);
  }

  function sendJson(res: ServerResponse, status: number, data: unknown): void {
    const body = JSON.stringify(data);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  }

  function sendError(res: ServerResponse, status: number, code: string, message: string): void {
    sendJson(res, status, { error: { code, message } });
  }

  function checkAuth(req: IncomingMessage): boolean {
    const token = opts.serviceToken;
    if (token === undefined || token === '') return true;
    return req.headers.authorization === `Bearer ${token}`;
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!checkAuth(req)) {
      sendError(res, 401, 'authentication_error', 'invalid or missing service token');
      return;
    }
    const url = new URL(req.url ?? '/', 'http://mock-external-runtime.local');
    const path = url.pathname;
    const method = req.method ?? 'GET';

    if (method === 'GET' && path === '/v1/status') {
      const gen = url.searchParams.get('generation_id');
      if (gen !== null) {
        const run = runs.get(gen);
        if (run === undefined) return sendError(res, 404, 'not_found', `generation ${gen} not found`);
        return sendJson(res, 200, { generation_id: gen, status: run.status });
      }
      return sendJson(res, 200, {
        status: 'ok',
        service: 'mock-external-runtime',
        version: opts.version,
        active_runs: runs.size,
      });
    }

    if (method === 'POST' && path === '/v1/generate') {
      const rid = req.headers['x-request-id'];
      lastRequestId = typeof rid === 'string' ? rid : Array.isArray(rid) ? rid[0] : undefined;
      lastServiceId = typeof req.headers['x-service-id'] === 'string' ? req.headers['x-service-id'] : undefined;
      const body = await readJsonBody(req);
      if (body === undefined) return sendError(res, 400, 'validation_error', 'request body must be valid JSON');
      const validationError = validateGenerateRequest(body);
      if (validationError !== null) return sendError(res, 400, 'validation_error', validationError);
      const r = body as ExternalGenerateRequest;
      lastGenerateRequest = r;

      const fault = readMockFault(r.params);
      const scenario = readMockScenario(r.params, opts.defaultScenario);
      const run: MockRun = {
        generationId: r.generation_id,
        status: 'pending',
        externalMessageIds: [],
        externalToolCallIds: [],
        usage: null,
        error: null,
        createdAt: Date.now(),
        scenario,
      };
      runs.set(r.generation_id, run);

      if (!r.stream) {
        if (fault === 'timeout') {
          await delay(opts.timeoutDelayMs);
          return sendError(res, 504, 'timeout', 'mock simulated upstream timeout');
        }
        if (fault === 'provider_error' || scenario === 'error') {
          run.status = 'error';
          run.error = { code: 'provider_error', message: `provider_error: upstream rejected token "Bearer ${opts.serviceToken ?? 'mock'}"` };
          return sendError(res, 502, 'provider_error', `provider_error: upstream rejected token "Bearer ${opts.serviceToken ?? 'mock'}"`);
        }
        if (scenario === 'malformed') {
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end('this is definitely not json');
          return;
        }
        run.status = 'completed';
        const usage = scenario === 'unavailable-usage' ? UNAVAILABLE_USAGE : OFFICIAL_USAGE;
        run.usage = usage;
        run.externalMessageIds = ['ext_1'];
        const response: ExternalGenerateResponse = {
          external_message_id: 'ext_1',
          content: scenario === 'multi-bubble' ? '第一条消息：你好。' : '你好！我是檐岚。',
          usage,
          status: 'completed',
        };
        return sendJson(res, 200, response);
      }

      const steps = buildSteps(r, scenario, fault);
      startSse(r, res, run, steps);
      return;
    }

    if (method === 'POST' && path === '/v1/abort') {
      const body = await readJsonBody(req);
      const g = (body as { generation_id?: unknown } | undefined)?.generation_id;
      if (typeof g !== 'string' || g === '') return sendError(res, 400, 'validation_error', 'generation_id is required');
      const run = runs.get(g);
      if (run === undefined) return sendError(res, 404, 'not_found', `generation ${g} not found`);
      if (run.status === 'completed' || run.status === 'error' || run.status === 'aborted') {
        return sendJson(res, 200, { generation_id: g, status: run.status });
      }
      // pending / running → abort
      run.status = 'aborted';
      const stream = streams.get(g);
      if (stream !== undefined && !stream.closed) {
        for (const t of stream.timers) clearTimeout(t);
        stream.timers.clear();
        stream.res.write(`event: aborted\ndata: ${JSON.stringify({ generation_id: g, status: 'aborted' })}\n\n`);
        stream.res.end();
        stream.closed = true;
        streams.delete(g);
        const internal = internals.get(g);
        if (internal !== undefined) internal.resume = null;
      }
      return sendJson(res, 200, { generation_id: g, status: 'aborted' });
    }

    if (method === 'GET' && path === '/v1/usage') {
      const gen = url.searchParams.get('generation_id');
      if (gen !== null) {
        const run = runs.get(gen);
        if (run === undefined) return sendError(res, 404, 'not_found', `generation ${gen} not found`);
        return sendJson(res, 200, { generation_id: gen, usage: run.usage ?? UNAVAILABLE_USAGE });
      }
      return sendJson(res, 200, { usage: opts.usageAccuracy === 'unavailable' ? UNAVAILABLE_USAGE : OFFICIAL_USAGE });
    }

    if (method === 'GET' && path === '/v1/quota') {
      if (opts.quota === 'unsupported') {
        return sendJson(res, 200, { supported: false, reason: 'quota not supported by this runtime' });
      }
      return sendJson(res, 200, {
        supported: true,
        available: true,
        remaining: 5000,
        limit: 10000,
        reset_at: new Date(Date.now() + 86_400_000).toISOString(),
      });
    }

    if (method === 'POST' && path === '/v1/tool-results') {
      const body = await readJsonBody(req);
      if (typeof body !== 'object' || body === null) return sendError(res, 400, 'validation_error', 'request body must be valid JSON');
      const r = body as ExternalToolResultRequest;
      if (typeof r.generation_id !== 'string' || typeof r.external_tool_call_id !== 'string') {
        return sendError(res, 400, 'validation_error', 'generation_id and external_tool_call_id are required');
      }
      const run = runs.get(r.generation_id);
      if (run === undefined) return sendError(res, 404, 'not_found', `generation ${r.generation_id} not found`);
      if (!run.externalToolCallIds.includes(r.external_tool_call_id)) {
        return sendError(res, 409, 'conflict', `unknown external_tool_call_id ${r.external_tool_call_id}`);
      }
      toolResults.push(r);
      run.lastToolResult = r;
      const internal = internals.get(r.generation_id);
      if (internal !== undefined && internal.resume !== null) {
        const fn = internal.resume;
        internal.resume = null;
        fn();
      }
      return sendJson(res, 200, { received: true, generation_id: r.generation_id, external_tool_call_id: r.external_tool_call_id });
    }

    return sendError(res, 404, 'not_found', `unknown endpoint ${method} ${path}`);
  }

  function buildSteps(r: ExternalGenerateRequest, scenario: MockScenario, fault: MockFault | undefined): MockStep[] {
    if (fault === 'timeout') return timeoutStreamSteps(r);
    if (fault === 'provider_error') return providerErrorStreamSteps(r);
    switch (scenario) {
      case 'multi-bubble':
        return multiBubbleSteps(r);
      case 'tool-loop':
        return toolLoopSteps(r);
      case 'error':
        return errorSteps(r, opts.serviceToken ?? '');
      case 'unavailable-usage':
        return normalSteps(r, UNAVAILABLE_USAGE);
      case 'malformed':
        return malformedSteps(r);
      case 'normal':
      default:
        return normalSteps(r, OFFICIAL_USAGE);
    }
  }

  return {
    get baseUrl(): string {
      return baseUrl;
    },
    get port(): number {
      return port;
    },
    runs,
    toolResults,
    get lastGenerateRequest(): ExternalGenerateRequest | undefined {
      return lastGenerateRequest;
    },
    get lastRequestId(): string | undefined {
      return lastRequestId;
    },
    get lastServiceId(): string | undefined {
      return lastServiceId;
    },
    async start(): Promise<void> {
      server = http.createServer((req, res) => {
        void handle(req, res);
      });
      await new Promise<void>((resolve) => {
        server!.listen(opts.port, opts.host, () => resolve());
      });
      const addr = server!.address();
      port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      baseUrl = `http://${opts.host}:${port}/v1`;
    },
    async stop(): Promise<void> {
      for (const gen of [...streams.keys()]) endStream(gen);
      if (server !== undefined) {
        await new Promise<void>((resolve) => {
          server!.close(() => resolve());
          // abort 后 adapter 的连接可能留在 undici keep-alive 池（默认 4s 才回收），
          // `server.close()` 会等待 → 测试 mock.stop() 挂 ~4s；强制关闭残留连接。
          server!.closeAllConnections?.();
        });
        server = undefined;
      }
    },
  };
}
