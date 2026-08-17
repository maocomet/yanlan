import { ExternalRuntimeAdapter } from '../external/adapter.js';
import type { ExternalRuntimeStatus } from '../external/protocol.js';
import type { SecretStore } from '../secret/SecretStore.js';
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
 * 注册为 `external`。构造参数来自 external_runtime_config（baseUrl / auth_token_ref 经
 * SecretStore 解析，本阶段用 fake token）。
 *
 * 契约（对齐 ChatRuntime）：
 * - stream()：连接阶段失败（流未建立）→ StreamResult{status:'error'}，不抛；已建立流 →
 *   adapter 负责 9 业务事件 + 唯一终态（completed / aborted / error）。
 * - generate() / status() / usage() / abort()：透传 adapter，业务错误抛 ChatRuntimeError。
 */

/** 本阶段（未接真实 Secret）默认 service token（fake）。 */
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
}

export class ExternalRuntimeChatRuntime implements ChatRuntime {
  readonly runtimeType = 'external';
  private readonly adapter: ExternalRuntimeAdapter;

  constructor(options: ExternalRuntimeChatRuntimeOptions) {
    this.adapter = new ExternalRuntimeAdapter(options);
  }

  async stream(req: NormalizedGenerateRequest, deps: RuntimeStreamDeps): Promise<StreamResult> {
    try {
      return await this.adapter.stream(req, { sink: deps.sink, toolExecutor: deps.toolExecutor });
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
 * 由 external_runtime_config 行构造 ExternalRuntimeChatRuntime：
 * baseUrl 取 config.baseUrl；service token 经 SecretStore 按 auth_token_ref 解析，
 * 未配置（本阶段尚未接真实凭证）用 fake token。
 */
export async function createExternalRuntimeChatRuntimeFromConfig(
  config: { baseUrl?: string | null; authTokenRef?: string | null; name?: string },
  secretStore: SecretStore,
  opts: Partial<Pick<ExternalRuntimeChatRuntimeOptions, 'serviceId' | 'requestTimeoutMs' | 'fetchImpl' | 'onRunStatusChange'>> = {},
): Promise<ExternalRuntimeChatRuntime> {
  const baseUrl = config.baseUrl ?? '';
  if (baseUrl === '') {
    throw new ChatRuntimeError('runtime_unavailable', `external_runtime_config "${config.name ?? '(unnamed)'}" has no baseUrl`);
  }
  const authTokenRef = config.authTokenRef ?? '';
  const serviceToken =
    authTokenRef !== '' ? (await secretStore.get(authTokenRef)) ?? FAKE_EXTERNAL_SERVICE_TOKEN : FAKE_EXTERNAL_SERVICE_TOKEN;
  return new ExternalRuntimeChatRuntime({ baseUrl, serviceToken, ...opts });
}
