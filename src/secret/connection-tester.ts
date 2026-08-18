/** Provider 连接测试（5.7）：只读、无生成成本。 */
export const CONNECTION_TEST_TIMEOUT_MS = 10_000;
/** OpenRouter 默认 base_url（5.7 实际接入 provider=openrouter）。 */
export const OPENROUTER_DEFAULT_BASE_URL = 'https://openrouter.ai/api/v1';
/** GLM（智谱 BigModel v4）默认 base_url（5.9 实际接入 provider=glm）。 */
export const GLM_DEFAULT_BASE_URL = 'https://open.bigmodel.cn/api/paas/v4';

export type ConnectionTestStatus = 'ok' | 'error';

export interface ConnectionTestResult {
  status: ConnectionTestStatus;
  /** 失败原因（统一脱敏：不泄漏 Key / 密文 / token）。 */
  detail?: string;
}

export interface ConnectionTesterDeps {
  /** 测试注入 fake fetch（模拟成功 / 失败 / 网络异常）；缺省用 global fetch。 */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/**
 * 5.7 Provider 连接测试：调 Provider 轻量端点（如 OpenRouter `GET /api/v1/models`）
 * → status = ok | error；失败映射统一错误（不泄漏 Key）。
 *
 * adapter 本身通用：5.7 实际接入 provider=openrouter；5.9 接入 provider=glm
 * （GLM 同构 `GET {base}/models`，只读、无生成成本，智谱 BigModel v4 官方端点）。
 */
export async function testProviderConnection(
  connection: { provider: string; baseUrl: string | null },
  apiKey: string,
  deps: ConnectionTesterDeps = {},
): Promise<ConnectionTestResult> {
  if (connection.provider === 'openrouter') {
    return testModelsEndpoint(connection.baseUrl, OPENROUTER_DEFAULT_BASE_URL, apiKey, deps);
  }
  if (connection.provider === 'glm') {
    return testModelsEndpoint(connection.baseUrl, GLM_DEFAULT_BASE_URL, apiKey, deps);
  }
  return {
    status: 'error',
    detail: `provider "${connection.provider}" 连接测试尚未接入`,
  };
}

async function testModelsEndpoint(
  baseUrl: string | null,
  defaultBaseUrl: string,
  apiKey: string,
  deps: ConnectionTesterDeps,
): Promise<ConnectionTestResult> {
  const base = (baseUrl ?? defaultBaseUrl).trim().replace(/\/+$/, '');
  if (base === '') {
    return { status: 'error', detail: 'base_url 未配置' };
  }
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const timeoutMs = deps.timeoutMs ?? CONNECTION_TEST_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${base}/models`, {
      method: 'GET',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      signal: controller.signal,
    });
    if (res.ok) return { status: 'ok' };
    if (res.status === 401) return { status: 'error', detail: '认证失败（API Key 无效或已过期）' };
    if (res.status === 403) return { status: 'error', detail: '无权限（403，请检查 Provider 授权）' };
    if (res.status === 429) return { status: 'error', detail: 'Provider 限流（429）' };
    if (res.status >= 500) return { status: 'error', detail: `Provider 服务错误（HTTP ${res.status}）` };
    return { status: 'error', detail: `Provider 响应异常（HTTP ${res.status}）` };
  } catch (err) {
    const aborted = err instanceof Error && err.name === 'AbortError';
    return { status: 'error', detail: aborted ? '连接超时' : '连接失败（网络不可达？）' };
  } finally {
    clearTimeout(timer);
  }
}
