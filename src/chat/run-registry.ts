import type { ChatRuntime } from '../runtime/interface.js';

/**
 * 5.5 Review A/B：generation-scoped run control（进程内运行注册表）。
 *
 * 背景：abort 必须先本地取消正在运行的流，再（best-effort）对**实际 runtime handle** 调 abort。
 * 不能依赖"registry 重新解析一个新实例 + 远程 POST /abort 偶然可用"——那对非 External Runtime
 * （如未来 openrouter / glm 本地实现）无法取消本进程正在跑的同一 run。
 *
 * 用法：
 * - `GenerationLifecycleService.execute` 在真正 outbound **之前** `register(generationId, runtime, abortController)`；
 *   之后 `runtime.stream(request, { sink, signal: abortController.signal })`——runtime 必须消费该 signal
 *   （已 aborted 则不得创建新 outbound；流中 aborted 则中断并产出唯一终态）；
 * - `GenerationAbortService` 在 DB terminal CAS 赢后 `cancel(generationId)`：
 *   `abortController.abort()`（本地 cancel）→ `runtime.abort(generationId)`（同一实例 handle）→ unregister；
 * - executor 在 stream 终态后（finally）`unregister`（terminal 后清理 handle）。
 *
 * executor 与 abort 服务必须共享**同一个** `GenerationRunRegistry` 实例（app 装配时创建一次注入两边）。
 */
export interface ActiveGenerationRun {
  generationId: string;
  /** 实际用于 stream() 的 runtime 实例（abort 必须对同一实例调用）。 */
  runtime: ChatRuntime;
  /** 本地取消控制：executor 注册，abort CAS 赢后 abort() 触发 signal。 */
  abortController: AbortController;
}

export class GenerationRunRegistry {
  private readonly runs = new Map<string, ActiveGenerationRun>();

  /** executor 在真正 outbound 前注册（同一 generation 重复注册覆盖前值）。 */
  register(generationId: string, runtime: ChatRuntime, abortController: AbortController): void {
    this.runs.set(generationId, { generationId, runtime, abortController });
  }

  get(generationId: string): ActiveGenerationRun | undefined {
    return this.runs.get(generationId);
  }

  /** terminal 后 / abort cancel 后清理（幂等）。 */
  unregister(generationId: string): void {
    this.runs.delete(generationId);
  }

  /** 活动 run 数（测试/诊断）。 */
  size(): number {
    return this.runs.size;
  }
}
