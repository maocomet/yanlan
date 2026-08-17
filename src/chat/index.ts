/**
 * 5.3 Chat Core 领域层统一出口：Generation 创建（Trigger 选择 + 快照 + single-active + Idempotency）。
 * 5.4：Generation 生命周期编排（orchestrator / lifecycle + assistant 落库 + usage + 启动恢复）。
 * 5.5：Generation abort（幂等 + DB terminal CAS 竞态裁决 + best-effort runtime.abort）。
 * 5.6：Generation retry（快照复用，复用原 Generation 完整 Context Snapshot）。
 */
export { GenerationCreateService, GENERATION_RESOURCE_TYPE } from './generation-create.js';
export type { GenerationCreateDeps, GenerationCreateLogger } from './generation-create.js';
export { GenerationLifecycleService, GenerationLifecycleSink } from './lifecycle.js';
export type { GenerationLifecycleDeps, LifecycleLogger } from './lifecycle.js';
export { GenerationAbortService } from './abort.js';
export type { GenerationAbortDeps, GenerationAbortResult } from './abort.js';
export { GenerationRetryService, RETRYABLE_SOURCE_STATUSES } from './retry.js';
export type { GenerationRetryDeps, GenerationRetryInput } from './retry.js';
export { GenerationRunRegistry } from './run-registry.js';
export type { ActiveGenerationRun } from './run-registry.js';
export { toRuntimeSnapshot } from './types.js';
export type {
  RuntimeSnapshot,
  RuntimeBackendSnapshot,
  GenerationExecutor,
  GenerationCreateInput,
  GenerationCreateResult,
  GenerationTriggerDto,
} from './types.js';
