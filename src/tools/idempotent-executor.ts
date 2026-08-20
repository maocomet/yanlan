import type {
  NormalizedToolCall,
  NormalizedToolResult,
  ToolExecContext,
  ToolExecutor,
} from '../runtime/types.js';

/**
 * 6.1 幂等执行编排（6-6 / D2：应用层 idempotency_key 去重 + 顺序 tool execution）。
 *
 * 职责：包装**纯执行**内层 executor（6.0 `UnifiedToolExecutor` 或测试 fake），在真正调用前
 * 检查同 generation + 同 `idempotency_key` 是否已有 completed 结果——有则**直接返回存储结果、
 * 不调用内层**（不重复执行、不重复写）。内层 executor 本身仍纯执行（D1：行生命周期归
 * lifecycle sink，本类不做任何 DB 写）。
 *
 * 边界：
 * - `generationId` 由调用方（6.2 tool-loop）每代构造实例时绑定；`toolCall.idempotencyKey`
 *   由 tool-loop 决定是否提供——缺省不去重（每次都是新调用）；
 * - 与 sink 行级去重（`tool.started` 幂等命中不重复建行）配合：本类防"重复执行"，
 *   sink 防"重复写行"；两者共用 `findCompletedByKey` 查询；
 * - D2：第一版不依赖 DB 唯一约束，顺序执行下无并发窗口。
 */

export interface StoredToolResult {
  result: unknown;
}

export interface IdempotentToolExecutorOptions {
  /** 纯执行内层（6.0 UnifiedToolExecutor 或测试 fake）。 */
  inner: ToolExecutor;
  /** generation-scoped completed 结果查询（返回已持久化的完整结果）。 */
  findCompleted: (generationId: string, idempotencyKey: string) => Promise<StoredToolResult | undefined>;
  /** 所属 Generation（tool-loop 每代构造实例时绑定）。 */
  generationId: string;
}

export class IdempotentToolExecutor implements ToolExecutor {
  private readonly inner: ToolExecutor;
  private readonly findCompleted: IdempotentToolExecutorOptions['findCompleted'];
  private readonly generationId: string;

  constructor(options: IdempotentToolExecutorOptions) {
    this.inner = options.inner;
    this.findCompleted = options.findCompleted;
    this.generationId = options.generationId;
  }

  async execute(toolCall: NormalizedToolCall, ctx?: ToolExecContext): Promise<NormalizedToolResult> {
    const key = toolCall.idempotencyKey;
    if (key !== undefined) {
      const stored = await this.findCompleted(this.generationId, key);
      if (stored !== undefined) {
        // 幂等命中：复用已 completed 结果，不调内层（不重复执行）。
        return { status: 'completed', result: stored.result };
      }
    }
    return this.inner.execute(toolCall, ctx);
  }
}
