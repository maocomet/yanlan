/**
 * 5.3 Chat Core 领域层统一出口：Generation 创建（Trigger 选择 + 快照 + single-active + Idempotency）。
 * 5.4：Generation 生命周期编排（orchestrator / lifecycle + assistant 落库 + usage + 启动恢复）。
 */
export { GenerationCreateService, GENERATION_RESOURCE_TYPE } from './generation-create.js';
export type { GenerationCreateDeps, GenerationCreateLogger } from './generation-create.js';
export { GenerationLifecycleService, GenerationLifecycleSink } from './lifecycle.js';
export type { GenerationLifecycleDeps, LifecycleLogger } from './lifecycle.js';
export { toRuntimeSnapshot } from './types.js';
export type {
  RuntimeSnapshot,
  RuntimeBackendSnapshot,
  GenerationExecutor,
  GenerationCreateInput,
  GenerationCreateResult,
  GenerationTriggerDto,
} from './types.js';
