import type {
  AdapterEventSink,
  NormalizedGenerateRequest,
  NormalizedGenerateResult,
  NormalizedUsage,
  RuntimeHealthStatus,
  RuntimeRunStatus,
  StreamResult,
  ToolExecutor,
} from './types.js';

/**
 * ChatRuntime.stream() 依赖：sink 输出归一化 ChatEvent；toolExecutor 桥接 Tool 执行（第六关；Mock 已支持）；
 * `signal` 为 generation-scoped 本地取消控制（5.5 Review：executor 在真正 outbound 前注册该 signal，
 * abort 赢得 DB CAS 后立即触发本地 cancel；**runtime 必须消费该 signal**——已在 outbound 前 aborted 则
 * 不得创建新的 Provider/External 运行；流中 aborted 则中断读取并产出唯一终态）。
 */
export interface RuntimeStreamDeps {
  sink: AdapterEventSink;
  toolExecutor?: ToolExecutor;
  signal?: AbortSignal;
  beforePrompt?: () => Promise<void>;
}

/**
 * ChatRuntime 统一接口（第五关 5.0）。
 * 所有 Provider / External Runtime 一律实现本接口，经 RuntimeRegistry 按 runtime_type 解析。
 * 输入/输出均为 Chat Core 层 canonical 类型（src/runtime/types.ts）。
 *
 * 契约：
 * - stream() 不抛 Provider/Runtime 业务错误——连接阶段失败（流未建立）统一为
 *   `StreamResult{status:'error', error}`；已建立流由 Runtime 产出 9 业务 ChatEvent +
 *   唯一终态（completed / aborted / error）。
 * - generate() / status() / usage() / abort() 失败时抛 ChatRuntimeError（已脱敏）。
 */
export interface ChatRuntime {
  readonly runtimeType: string;
  /** 流式生成（主链路）：SSE → 9 业务 ChatEvent → StreamResult（唯一终态）。 */
  stream(req: NormalizedGenerateRequest, deps: RuntimeStreamDeps): Promise<StreamResult>;
  /** 非流生成（stream:false）：返回归一化结果；可选经 sink 映射为完整事件序列。 */
  generate(req: NormalizedGenerateRequest, deps?: { sink?: AdapterEventSink }): Promise<NormalizedGenerateResult>;
  /** 中止运行（幂等）：返回当前五态。 */
  abort(generationId: string): Promise<RuntimeRunStatus>;
  /** 运行级健康状态（ok / degraded / error）。 */
  status(): Promise<RuntimeHealthStatus>;
  /** usage 查询（accuracy 标记来源；unavailable 不伪造成 0）。 */
  usage(): Promise<NormalizedUsage>;
}
