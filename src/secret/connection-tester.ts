import { publicProviderFetch } from '../network/public-fetch.js';
/** Provider 连接测试（5.7）：只读、无生成成本。 */
export const CONNECTION_TEST_TIMEOUT_MS = 10_000;
/** OpenRouter 默认 base_url（5.7 实际接入 provider=openrouter）。 */
export const OPENROUTER_DEFAULT_BASE_URL = PROVIDER_CANONICAL_BASE_URLS.openrouter;
/** GLM（智谱 BigModel v4）默认 base_url（5.9 实际接入 provider=glm）。 */
export const GLM_DEFAULT_BASE_URL = PROVIDER_CANONICAL_BASE_URLS.glm;
/** DeepSeek 官方默认 base_url（Gate 2 接入 provider=deepseek；连接测试优先访问官方 `GET /models`）。 */
export const DEEPSEEK_DEFAULT_BASE_URL = PROVIDER_CANONICAL_BASE_URLS.deepseek;

export type ConnectionTestStatus = 'ok' | 'error';

export interface ConnectionTestResult {
  status: ConnectionTestStatus;
  /** 失败原因（统一脱敏：不泄漏 Key / 密文 / token）。 */
  detail?: string;
  /**
   * 5.9 Review B：测试**未形成有效凭据判定**（如 GLM `/models` capability probe 端点未确认 /
   * 非认证类失败）→ `testConnection` **不覆盖 DB 状态**（不得把有效凭据标成 error）；
   * 真实 Key 有效性由最小成本 chat completion 门禁证明（归 5.9 人工门禁）。
   */
  indeterminate?: boolean;
}

export interface ConnectionTesterDeps {
  /** 测试注入 fake fetch（模拟成功 / 失败 / 网络异常）；缺省用 global fetch。 */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Tests may explicitly inject a trusted local endpoint policy; production uses the strict default. */
  endpointPolicy?: ProviderEndpointPolicy;
}

/**
 * 5.7 Provider 连接测试：调 Provider 轻量端点 → status = ok | error；失败映射统一错误（不泄漏 Key）。
 *
 * adapter 本身通用：5.7 实际接入 provider=openrouter（`GET {base}/models` 官方端点）；
 * **Gate 2 接入 provider=deepseek——官方 `GET /models` 即连接门禁（任务书 §3.1）**：401/403 → error
 * （明确凭据错误）；429/5xx/超时/网络 → error + "可稍后重试"（保留可重试语义，不误判为凭据失效）。
 * **5.9 接入 provider=glm——GLM `/models` 未获智谱当前官方 API reference 明确列为连接门禁，
 * 故降级为 best-effort capability probe（5.9 Review B 方案 1）**：
 * - `GET {base}/models` 200 → ok（凭据有效 + probe 可达）；
 * - 401/403 → error（认证失败，**真实凭据判定**）；
 * - 其余（404/405/unsupported/5xx/429/网络/超时）→ `indeterminate`（**不覆盖 DB 状态**，
 *   不得把有效凭据标成 error）；真实 Key 有效性由最小成本 chat completion 门禁证明（归 5.9 人工门禁）。
 */
export async function testProviderConnection(
  connection: { provider: string; baseUrl: string | null },
  apiKey: string,
  deps: ConnectionTesterDeps = {},
): Promise<ConnectionTestResult> {
  if (connection.provider === 'openai-compatible') return testModelsEndpoint('openai-compatible', connection.baseUrl, apiKey, {...deps, fetchImpl: deps.fetchImpl ?? publicProviderFetch});
  if (connection.provider === 'openrouter') {
    return testModelsEndpoint('openrouter', connection.baseUrl, apiKey, deps);
  }
  if (connection.provider === 'deepseek') {
    // 官方 `GET /models` 即连接门禁（任务书 §3.1）：401/403 → 明确凭据错误；
    // 429/5xx/超时/网络 → error + "可稍后重试"（保留可重试语义，不误判为凭据失效）。
    return testModelsEndpoint('deepseek', connection.baseUrl, apiKey, deps);
  }
  if (connection.provider === 'glm') {
    return testGlmCapabilityProbe(connection.baseUrl, apiKey, deps);
  }
  return {
    status: 'error',
    detail: `provider "${connection.provider}" 连接测试尚未接入`,
  };
}

/**
 * 5.9 GLM `/models` best-effort capability probe（**非凭据强制门禁**，Review B 方案 1）：
 * 仅 200 确认、仅 401/403 判定认证失败，其余一律 `indeterminate`（不覆盖 DB 状态）。
 */
async function testGlmCapabilityProbe(
  baseUrl: string | null,
  apiKey: string,
  deps: ConnectionTesterDeps,
): Promise<ConnectionTestResult> {
  const base = normalizeProviderBaseUrl('glm', baseUrl, deps.endpointPolicy);
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const timeoutMs = deps.timeoutMs ?? CONNECTION_TEST_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(providerEndpoint(base, '/models'), {
      method: 'GET',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      signal: controller.signal,
      redirect: 'error',
    });
    if (res.ok) {
      return { status: 'ok', detail: 'GLM /models 能力探测可达（凭据有效）' };
    }
    if (res.status === 401 || res.status === 403) {
      return { status: 'error', detail: '认证失败（API Key 无效或已过期）' };
    }
    // /models 404/405/unsupported 或 5xx/429：能力探测未确认，**非凭据判定** → indeterminate（不覆盖 DB 状态）。
    return {
      status: 'error',
      detail: `GLM /models 能力探测未确认（HTTP ${res.status}）：不作为凭据判定，真实 Key 有效性由最小成本 chat completion 门禁证明`,
      indeterminate: true,
    };
  } catch (err) {
    const aborted = err instanceof Error && err.name === 'AbortError';
    return {
      status: 'error',
      detail: aborted ? '连接超时（能力探测未完成，非凭据判定）' : '连接失败（能力探测未完成，非凭据判定）',
      indeterminate: true,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function testModelsEndpoint(
  provider: 'openrouter' | 'deepseek' | 'openai-compatible',
  baseUrl: string | null,
  apiKey: string,
  deps: ConnectionTesterDeps,
): Promise<ConnectionTestResult> {
  const base = normalizeProviderBaseUrl(provider, baseUrl, deps.endpointPolicy);
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const timeoutMs = deps.timeoutMs ?? CONNECTION_TEST_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(providerEndpoint(base, '/models'), {
      method: 'GET',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      signal: controller.signal,
      redirect: 'error',
    });
    if (res.ok) return { status: 'ok' };
    if (res.status === 401) return { status: 'error', detail: '认证失败（API Key 无效或已过期）' };
    if (res.status === 403) return { status: 'error', detail: '无权限（403，请检查 Provider 授权）' };
    // 429 / 5xx / 超时 / 网络 → error + "可稍后重试"（保留可重试语义：非凭据失效，用户可稍后重试连接测试）
    if (res.status === 429) return { status: 'error', detail: 'Provider 限流（429），可稍后重试' };
    if (res.status >= 500) return { status: 'error', detail: `Provider 服务错误（HTTP ${res.status}），可稍后重试` };
    return { status: 'error', detail: `Provider 响应异常（HTTP ${res.status}），可稍后重试` };
  } catch (err) {
    const aborted = err instanceof Error && err.name === 'AbortError';
    return { status: 'error', detail: aborted ? '连接超时，可稍后重试' : '连接失败（网络不可达？），可稍后重试' };
  } finally {
    clearTimeout(timer);
  }
}
import {
  normalizeProviderBaseUrl,
  providerEndpoint,
  PROVIDER_CANONICAL_BASE_URLS,
  type ProviderEndpointPolicy,
} from '../provider-endpoint-policy.js';
