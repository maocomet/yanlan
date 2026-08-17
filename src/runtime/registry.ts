import { ChatRuntimeError } from './errors.js';
import {
  ExternalRuntimeChatRuntime,
  type ExternalRuntimeChatRuntimeOptions,
} from './external-adapter-runtime.js';
import type { ChatRuntime } from './interface.js';

/**
 * 5.0 RuntimeRegistry：按 runtime_type 解析 ChatRuntime 工厂。
 * runtime_type ∈ ('openrouter','glm','external')；5.8 / 5.9 注册后可用，本阶段仅 external 已注册。
 * 支持测试注入 fake runtime。
 */

export const RUNTIME_TYPES = ['openrouter', 'glm', 'external'] as const;
export type RuntimeType = (typeof RUNTIME_TYPES)[number];

export type ChatRuntimeFactory = () => ChatRuntime | Promise<ChatRuntime>;

export class RuntimeRegistry {
  private readonly factories = new Map<string, ChatRuntimeFactory>();

  register(runtimeType: string, factory: ChatRuntimeFactory): this {
    this.factories.set(runtimeType, factory);
    return this;
  }

  has(runtimeType: string): boolean {
    return this.factories.has(runtimeType);
  }

  /** 解析 runtime_type → ChatRuntime；未注册抛明确错误（provider_unconfigured 信封）。 */
  async get(runtimeType: string): Promise<ChatRuntime> {
    const factory = this.factories.get(runtimeType);
    if (factory === undefined) {
      throw new ChatRuntimeError('runtime_unavailable', `runtime type "${runtimeType}" is not registered`, {
        technicalDetails: { runtime_type: runtimeType, registered: this.registered() },
      });
    }
    return factory();
  }

  /** 已注册 runtime_type（排序，稳定输出）。 */
  registered(): string[] {
    return [...this.factories.keys()].sort();
  }
}

/** 默认 Registry：预注册 external（ExternalRuntimeChatRuntime）。openrouter / glm 留待 5.8 / 5.9 注册。 */
export function createDefaultRuntimeRegistry(externalOptions: ExternalRuntimeChatRuntimeOptions): RuntimeRegistry {
  const registry = new RuntimeRegistry();
  registry.register('external', () => new ExternalRuntimeChatRuntime(externalOptions));
  return registry;
}
