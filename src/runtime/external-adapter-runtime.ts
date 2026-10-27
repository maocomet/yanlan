import { ExternalRuntimeAdapter } from '../external/adapter.js';
import type { ExternalRuntimeStatus } from '../external/protocol.js';
import type { SecretStore } from '../secret/SecretStore.js';
import { unixSocketFetch } from '../external/unix-fetch.js';
import { ChatRuntimeError, chatRuntimeErrorFromEnvelope, mapProviderError } from './errors.js';
import type { ChatRuntime } from './interface.js';
import type { RuntimeStreamDeps } from './interface.js';
import type {
  AdapterEventSink,
  NormalizedGenerateRequest,
  NormalizedGenerateResult,
  NormalizedUsage,
  RuntimeHealthStatus,
  RuntimeRunStatus,
  StreamResult,
} from './types.js';

/**
 * 5.0 ExternalRuntimeChatRuntime：把 4.9 ExternalRuntimeAdapter 包一层为统一 ChatRuntime，
 * 注册为 `external`。
 *
 * - 生产路径经 createExternalRuntimeChatRuntimeFromConfig（baseUrl / auth_token_ref 经
 *   SecretStore 解析，**fail-closed**：baseUrl / auth_token_ref 缺失或 SecretStore 解析失败
 *   → ChatRuntimeError('runtime_unavailable' → 信封 provider_unconfigured)，不构造 runtime、
 *   不发出任何外部请求）。
 * - fake token（FAKE_EXTERNAL_SERVICE_TOKEN）仅供 test / mock **显式注入**，不作生产默认；
 *   构造器要求显式传入已解析的 serviceToken，无隐式 fallback。
 *
 * 契约（对齐 ChatRuntime）：
 * - stream()：连接阶段失败（流未建立）→ StreamResult{status:'error'}，不抛；已建立流 →
 *   adapter 负责 9 业务事件 + 唯一终态（completed / aborted / error）。
 * - generate() / status() / usage() / abort()：透传 adapter，业务错误抛 ChatRuntimeError。
 */

/** 仅供 test / mock 显式注入的 fake service token；不得作为生产 factory 隐式默认。 */
export const FAKE_EXTERNAL_SERVICE_TOKEN = 'fake-external-service-token';

export interface ExternalRuntimeChatRuntimeOptions {
  /** 服务根地址（协议前缀 `/v1` 由 adapter 拼接；兼容含/不含 `/v1` 两种写法）。 */
  baseUrl: string;
  /** 服务间 Bearer token（生产经 SecretStore 解析；5.0 用 fake）。 */
  serviceToken: string;
  serviceId?: string;
  /** 非流请求超时（ms），默认 10000。 */
  requestTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** 五态变化回调（status 测试）。 */
  onRunStatusChange?: (generationId: string, status: RuntimeRunStatus) => void;
  onControl?: import('../external/adapter.js').ExternalRuntimeAdapterOptions['onControl'];
}

export class ExternalRuntimeChatRuntime implements ChatRuntime {
  readonly runtimeType = 'external';
  private readonly adapter: ExternalRuntimeAdapter;

  constructor(options: ExternalRuntimeChatRuntimeOptions) {
    this.adapter = new ExternalRuntimeAdapter(options);
  }

  async stream(req: NormalizedGenerateRequest, deps: RuntimeStreamDeps): Promise<StreamResult> {
    try {
      return await this.adapter.stream(req, {
        sink: deps.sink,
        toolExecutor: deps.toolExecutor,
        signal: deps.signal,
      });
    } catch (err) {
      // 连接阶段失败（流未建立）：统一为 error StreamResult（ChatRuntime 契约：stream 不抛业务错误）
      const mapped = mapProviderError(err);
      return { status: 'error', messageIds: [], usage: null, error: { code: mapped.code, message: mapped.message } };
    }
  }

  async generate(req: NormalizedGenerateRequest, deps?: { sink?: AdapterEventSink }): Promise<NormalizedGenerateResult> {
    try {
      return await this.adapter.generate(req, deps);
    } catch (err) {
      throw chatRuntimeErrorFromEnvelope(mapProviderError(err), { cause: err instanceof Error ? err : undefined });
    }
  }

  async abort(generationId: string): Promise<RuntimeRunStatus> {
    return this.adapter.abort(generationId);
  }

  async status(): Promise<RuntimeHealthStatus> {
    const s: ExternalRuntimeStatus = await this.adapter.status();
    return { status: s.status, service: s.service, version: s.version, activeRuns: s.active_runs };
  }

  async usage(): Promise<NormalizedUsage> {
    return this.adapter.usage();
  }
}

/**
 * 由 external_runtime_config 行构造 ExternalRuntimeChatRuntime（**fail-closed**）：
 * baseUrl 取 config.baseUrl；service token 经 SecretStore 按 auth_token_ref 解析。
 * - baseUrl 缺失 / auth_token_ref 缺失 / 解析失败（返回 undefined 或抛错）
 *   → ChatRuntimeError('runtime_unavailable' → 信封 provider_unconfigured)，不构造 runtime、不发出外部请求。
 * - 不做任何隐式 fake 兜底：fake credential 只能由调用方（test / mock）显式注入构造器。
 *
 * 7.3（§16 §13 ④）：可选 `resolveTokenByRef` 回调（**加法**）——调用方传入时用它解析 token
 * （如经 ExternalRuntimeSecretService.resolveAuthTokenByRefOrThrow，enabled=0 / 非法 ref fail-closed），
 * 不传则保持既有 `secretStore.get(authTokenRef)` 路径（fake/test 显式注入兼容）。
 */
export async function createExternalRuntimeChatRuntimeFromConfig(
  config: { baseUrl?: string | null; authTokenRef?: string | null; name?: string },
  secretStore: SecretStore,
  opts: Partial<Pick<ExternalRuntimeChatRuntimeOptions, 'serviceId' | 'requestTimeoutMs' | 'fetchImpl' | 'onRunStatusChange' | 'onControl'>> = {},
  resolveTokenByRef?: (ref: string) => Promise<string | undefined>,
): Promise<ExternalRuntimeChatRuntime> {
  const name = config.name ?? '(unnamed)';
  const baseUrl = config.baseUrl ?? '';
  if (baseUrl === '') {
    throw new ChatRuntimeError('runtime_unavailable', `external_runtime_config "${name}" has no baseUrl`);
  }
  const authTokenRef = config.authTokenRef ?? '';
  if (authTokenRef === '') {
    throw new ChatRuntimeError('runtime_unavailable', `external_runtime_config "${name}" has no auth_token_ref`);
  }
  let serviceToken: string | undefined;
  if (resolveTokenByRef !== undefined) {
    // 7.3：生产经 ExternalRuntimeSecretService 按 ref 解析（enabled=0 fail-closed）；回调抛错同样 fail-closed。
    try {
      serviceToken = await resolveTokenByRef(authTokenRef);
    } catch {
      throw new ChatRuntimeError('runtime_unavailable', `secret "${authTokenRef}" lookup failed via resolveTokenByRef`);
    }
  } else {
    try {
      serviceToken = await secretStore.get(authTokenRef);
    } catch {
      throw new ChatRuntimeError('runtime_unavailable', `secret "${authTokenRef}" lookup failed in SecretStore`);
    }
  }
  if (serviceToken === undefined) {
    throw new ChatRuntimeError('runtime_unavailable', `secret "${authTokenRef}" not resolvable`);
  }
  return new ExternalRuntimeChatRuntime({
    baseUrl,
    serviceToken,
    ...(baseUrl.startsWith('http+unix://') ? { fetchImpl: unixSocketFetch } : {}),
    ...opts,
  });
}
