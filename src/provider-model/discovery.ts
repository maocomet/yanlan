import { publicProviderFetch } from '../network/public-fetch.js';
import { AppError } from '../errors/AppError.js';
import { DEFAULT_MODEL_DISCOVERY_TTL_SECONDS } from '../config/index.js';
import {
  type ProviderModelRepository,
  type ProviderModelRow,
  type ProviderModelUpsertInput,
} from '../repository/index.js';
import { GLM_DEFAULT_BASE_URL, OPENROUTER_DEFAULT_BASE_URL } from '../secret/index.js';
import type { ProviderConnectionSecretService } from '../secret/index.js';
import { fetchModelsJson } from './http.js';
import { parseModelsByProvider } from './parsers.js';
import {
  normalizeProviderBaseUrl,
  providerEndpoint,
  PROVIDER_CANONICAL_BASE_URLS,
  type ProviderEndpointPolicy,
} from '../provider-endpoint-policy.js';
import {
  ModelDiscoveryError,
  silentDiscoveryLogger,
  type DiscoveryLogger,
  type NormalizedProviderModel,
  type ProviderModelListResult,
} from './types.js';

/** DeepSeek 官方默认 base_url（Gate 2 接入 provider=deepseek 时并入统一枚举；本 Gate 仅发现用）。 */
export const DEEPSEEK_DEFAULT_BASE_URL = PROVIDER_CANONICAL_BASE_URLS.deepseek;

function defaultBaseUrlFor(provider: string): string {
  switch (provider) {
    case 'openai-compatible':
      return '';
    case 'openrouter':
      return OPENROUTER_DEFAULT_BASE_URL;
    case 'glm':
      return GLM_DEFAULT_BASE_URL;
    case 'deepseek':
      return DEEPSEEK_DEFAULT_BASE_URL;
    default:
      throw new ModelDiscoveryError('unsupported_provider', `provider "${provider}" 模型发现尚未接入`);
  }
}

/**
 * 用 URL API 拼接 `/models` 端点（任务书 §2.3）：
 * 剥掉 pathname 尾斜杠后追加 `/models`，避免字符串重复拼出 `/v1/v1/models`。
 * - base=`https://openrouter.ai/api/v1` → `/api/v1/models`；
 * - base=`https://api.deepseek.com`（或尾斜杠）→ `/models`。
 */
export function modelsEndpoint(baseUrl: string | null, provider: string, policy?: ProviderEndpointPolicy): string {
  try {
    return providerEndpoint(normalizeProviderBaseUrl(provider, baseUrl ?? defaultBaseUrlFor(provider), policy), '/models');
  } catch {
    throw new ModelDiscoveryError('unsupported_provider', 'Provider endpoint 不受支持');
  }
}

export interface ProviderModelDiscoveryDeps {
  repo: ProviderModelRepository;
  providerConnectionService: ProviderConnectionSecretService;
  /** 测试注入 fake fetch；缺省用 global fetch。 */
  fetchImpl?: typeof fetch;
  /** 出站超时（ms），缺省 DEFAULT_DISCOVERY_TIMEOUT_MS（15s）。 */
  timeoutMs?: number;
  /** 最大响应体（bytes），缺省 DEFAULT_DISCOVERY_MAX_RESPONSE_BYTES（5MB）。 */
  maxResponseBytes?: number;
  /** 模型列表缓存 TTL（秒），缺省 DEFAULT_MODEL_DISCOVERY_TTL_SECONDS（6h）。 */
  ttlSeconds?: number;
  /** 日志（只记 connection_id / provider / HTTP 状态 / 耗时；缺省静默）。 */
  log?: DiscoveryLogger;
  /** Tests may explicitly inject a trusted local endpoint policy; production uses strict policy. */
  endpointPolicy?: ProviderEndpointPolicy;
}

function rowToNormalizedModel(row: ProviderModelRow): NormalizedProviderModel {
  return {
    id: row.modelId,
    displayName: row.displayName ?? null,
    contextLength: row.contextLength ?? null,
    inputModalities: Array.isArray(row.inputModalities) ? (row.inputModalities as string[]) : [],
    outputModalities: Array.isArray(row.outputModalities) ? (row.outputModalities as string[]) : [],
    supportedParameters: Array.isArray(row.supportedParameters)
      ? (row.supportedParameters as string[])
      : [],
    pricing: (row.pricing as Record<string, unknown> | null) ?? null,
    supportsStreaming: row.supportsStreaming === 1,
    supportsTools: row.supportsTools === 1,
    available: row.available === 1,
    rawMetadata: row.rawMetadata ?? null,
  };
}

function normalizedToUpsertInput(m: NormalizedProviderModel): ProviderModelUpsertInput {
  return {
    modelId: m.id,
    displayName: m.displayName,
    contextLength: m.contextLength,
    inputModalities: m.inputModalities,
    outputModalities: m.outputModalities,
    supportedParameters: m.supportedParameters,
    pricing: m.pricing,
    rawMetadata: m.rawMetadata,
    supportsStreaming: m.supportsStreaming,
    supportsTools: m.supportsTools,
  };
}

function latestFetchedAt(rows: ProviderModelRow[]): Date {
  let max = rows[0]!.fetchedAt;
  for (const r of rows) {
    if (r.fetchedAt > max) max = r.fetchedAt;
  }
  return max;
}

/** DB 行 → 对外 snake_case DTO（fetched_at 由路由按结果时间填充；不返 Key / raw_metadata）。 */
export function toProviderModelDto(m: NormalizedProviderModel, fetchedAtIso?: string | null) {
  return {
    id: m.id,
    display_name: m.displayName,
    context_length: m.contextLength,
    input_modalities: m.inputModalities,
    output_modalities: m.outputModalities,
    supports_streaming: m.supportsStreaming,
    supports_tools: m.supportsTools,
    available: m.available,
    fetched_at: fetchedAtIso ?? null,
  };
}

/** ModelDiscoveryError → 错误信封（路由层复用；仅 401/403 → 凭据错误语义）。 */
export function discoveryErrorToAppError(err: ModelDiscoveryError): AppError {
  switch (err.kind) {
    case 'auth':
      return new AppError('provider_error', {
        message: '认证失败（API Key 无效或已过期）',
        userMessage: 'Provider API Key 无效或已过期，请检查连接配置',
      });
    case 'rate_limit':
      return new AppError('rate_limit', { message: '上游限流（429），请稍后重试' });
    case 'timeout':
      return new AppError('timeout', { message: '上游请求超时' });
    case 'unsupported_provider':
      return new AppError('validation_error', { message: err.message });
    case 'too_large':
    case 'malformed':
    case 'network':
    case 'provider':
    default:
      return new AppError('provider_error', { message: err.message });
  }
}

/**
 * ProviderModelDiscoveryService（v0.2 Gate 1 §2.1 数据与服务层）：
 * - 按 provider 分发解析器（OpenRouter / GLM / DeepSeek）统一输出规范化模型 DTO；
 * - 请求模型列表时经 SecretStore 解密 Key（明文仅内存短暂存在），日志只记 connection_id / provider / HTTP 状态 / 耗时；
 * - AbortController 超时 + 最大响应体限制 + JSON schema 校验（见 http.ts / parsers.ts）；
 * - **single-flight**：同一 connection 并发刷新只发一个上游请求；
 * - 刷新失败保留最后一次成功缓存并返回 stale=true（不清空列表；401/403 → refreshError.kind='auth' 才判定凭据错误）；
 * - 模型列表默认读缓存，TTL 配置化（缺省 6h）。
 */
export class ProviderModelDiscoveryService {
  private readonly inflight = new Map<string, Promise<ProviderModelListResult>>();
  private readonly ttlMs: number;
  private readonly log: DiscoveryLogger;

  constructor(private readonly deps: ProviderModelDiscoveryDeps) {
    this.ttlMs = (deps.ttlSeconds ?? DEFAULT_MODEL_DISCOVERY_TTL_SECONDS) * 1000;
    this.log = deps.log ?? silentDiscoveryLogger;
  }

  /**
   * 读模型列表（默认读缓存，无副作用）：
   * - 缓存新鲜（最近一次 fetched_at 在 TTL 内）→ 直接返回；
   * - 无缓存 / 过期 → 刷新（single-flight 合并并发）。
   */
  async getModels(connectionId: string): Promise<ProviderModelListResult> {
    const rows = await this.deps.repo.listByConnectionId(connectionId);
    if (rows.length === 0) {
      return this.refresh(connectionId);
    }
    const fetchedAt = latestFetchedAt(rows);
    if (Date.now() - fetchedAt.getTime() <= this.ttlMs) {
      return { models: rows.map(rowToNormalizedModel), fetchedAt, stale: false };
    }
    return this.refresh(connectionId);
  }

  /** 显式刷新：总是访问上游；同一 connection 并发调用合并为一次。 */
  refresh(connectionId: string): Promise<ProviderModelListResult> {
    const existing = this.inflight.get(connectionId);
    if (existing !== undefined) return existing;
    const p = this.doRefresh(connectionId).finally(() => {
      this.inflight.delete(connectionId);
    });
    this.inflight.set(connectionId, p);
    return p;
  }

  private async doRefresh(connectionId: string): Promise<ProviderModelListResult> {
    const conn = await this.deps.providerConnectionService.findById(connectionId);
    if (conn === undefined) {
      throw new AppError('not_found', { message: `provider_connection not found: ${connectionId}` });
    }
    if (conn.enabled === 0) {
      throw new AppError('provider_unconfigured', {
        message: `provider_connection ${connectionId} 已禁用（凭证已撤销，fail-closed）`,
        userMessage: '该 Provider 连接已被禁用，请重新启用后刷新模型',
      });
    }
    // 明文 Key 仅在此处内存短暂存在（decrypt → 出站 → 随即丢弃），不落库 / 日志 / 错误体。
    const url = modelsEndpoint(conn.baseUrl, conn.provider, this.deps.endpointPolicy);
    const apiKey = await this.deps.providerConnectionService.getDecryptedApiKey(conn);
    const startedAt = Date.now();

    try {
      const { status, parsed } = await fetchModelsJson(url, apiKey, {
        fetchImpl: this.deps.fetchImpl ?? (conn.provider === 'openai-compatible' ? publicProviderFetch : undefined),
        timeoutMs: this.deps.timeoutMs,
        maxResponseBytes: this.deps.maxResponseBytes,
      });
      const now = new Date();
      const normalized = parseModelsByProvider(conn.provider, parsed);
      const manualModels = (await this.deps.repo.listByConnectionId(connectionId)).filter(row => (row.rawMetadata as {source?:string}|null)?.source === 'manual');
      const inputs = normalized.filter(model=>!manualModels.some(row=>row.modelId===model.id)).map(normalizedToUpsertInput);
      await this.deps.repo.upsertMany(connectionId, inputs, now);
      // 本次未返回的模型软标记不可用（不清空列表 / 不硬删，Gate 0 R1）
      await this.deps.repo.markMissingUnavailable(connectionId, inputs.map((i) => i.modelId), now);

      // 成功（含解析 + 落库）后才记日志；字段白名单：connection_id / provider / HTTP 状态 / 耗时。
      this.log.info(
        { connectionId, provider: conn.provider, httpStatus: status, durationMs: Date.now() - startedAt },
        'provider model discovery succeeded',
      );

      const rows = await this.deps.repo.listByConnectionId(connectionId);
      return { models: rows.map(rowToNormalizedModel), fetchedAt: now, stale: false };
    } catch (err) {
      if (err instanceof ModelDiscoveryError) {
        this.log.warn(
          {
            connectionId,
            provider: conn.provider,
            httpStatus: err.httpStatus ?? null,
            durationMs: Date.now() - startedAt,
            kind: err.kind,
          },
          'provider model discovery failed',
        );
        // 保留最后一次成功缓存（不清空列表 / 不误标凭据错误，除非上游明确 401/403）；
        // 无缓存才把错误上抛。
        const cached = await this.deps.repo.listByConnectionId(connectionId);
        if (cached.length > 0) {
          const fetchedAt = latestFetchedAt(cached);
          return {
            models: cached.map(rowToNormalizedModel),
            fetchedAt,
            stale: true,
            refreshError: err,
          };
        }
      }
      throw err;
    }
  }
}
