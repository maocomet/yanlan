import { DeepSeekRuntime, type DeepSeekRuntimeOptions } from './deepseek/runtime.js';
import { ChatRuntimeError } from './errors.js';
import {
  ExternalRuntimeChatRuntime,
  type ExternalRuntimeChatRuntimeOptions,
} from './external-adapter-runtime.js';
import type { ChatRuntime } from './interface.js';

/**
 * 5.0 RuntimeRegistry：按 runtime_type 解析 ChatRuntime 工厂。
 * runtime_type ∈ ('openrouter','glm','external','deepseek')；5.8 / 5.9 注册 openrouter/glm，
 * Gate 2b 注册 deepseek（生产路径经 app.ts createSnapshotRuntimeRegistry 按快照工厂注册）。
 * 支持测试注入 fake runtime。
 */

export const RUNTIME_TYPES = ['openrouter', 'glm', 'external', 'deepseek', 'openai-compatible'] as const;
export type RuntimeType = (typeof RUNTIME_TYPES)[number];

/**
 * ChatRuntime 工厂。`config` 为可选解析上下文（5.4：Generation 的 `runtime_snapshot`，
 * 使工厂可据此 + SecretStore(ref) 按快照构造 runtime，不重读 mutable config）。
 * 无配置需要的工厂（`() => runtime`）仍可注册（少参数函数可赋值给本类型，向后兼容）。
 */
export type ChatRuntimeFactory = (config?: unknown) => ChatRuntime | Promise<ChatRuntime>;

export class RuntimeRegistry {
  private readonly factories = new Map<string, ChatRuntimeFactory>();

  register(runtimeType: string, factory: ChatRuntimeFactory): this {
    this.factories.set(runtimeType, factory);
    return this;
  }

  has(runtimeType: string): boolean {
    return this.factories.has(runtimeType);
  }

  /**
   * 解析 runtime_type → ChatRuntime；未注册抛明确错误（provider_unconfigured 信封）。
   * 可选 `config` 透传给工厂（5.4：Generation `runtime_snapshot` 冻结值）。
   */
  async get(runtimeType: string, config?: unknown): Promise<ChatRuntime> {
    const factory = this.factories.get(runtimeType);
    if (factory === undefined) {
      throw new ChatRuntimeError('runtime_unavailable', `runtime type "${runtimeType}" is not registered`, {
        technicalDetails: { runtime_type: runtimeType, registered: this.registered() },
      });
    }
    return factory(config);
  }

  /** 已注册 runtime_type（排序，稳定输出）。 */
  registered(): string[] {
    return [...this.factories.keys()].sort();
  }
}

/**
 * 默认 Registry：预注册 external（ExternalRuntimeChatRuntime）。
 * openrouter / glm 经 app.ts createSnapshotRuntimeRegistry（生产快照路径）注册；
 * **Gate 2b**：可选提供 `deepseekOptions` 时同时注册 deepseek（直接配置注入；生产快照路径在 app.ts，
 * 经 createDeepSeekRuntimeFromSnapshot）。不提供 deepseekOptions → 未注册 fail-closed。
 */
export function createDefaultRuntimeRegistry(
  externalOptions: ExternalRuntimeChatRuntimeOptions,
  deepseekOptions?: DeepSeekRuntimeOptions,
): RuntimeRegistry {
  const registry = new RuntimeRegistry();
  registry.register('external', () => new ExternalRuntimeChatRuntime(externalOptions));
  if (deepseekOptions !== undefined) {
    registry.register('deepseek', () => new DeepSeekRuntime(deepseekOptions));
  }
  return registry;
}
