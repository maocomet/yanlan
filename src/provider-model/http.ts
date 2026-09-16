import { ModelDiscoveryError } from './types.js';

/**
 * 模型发现出站请求客户端（v0.2 Gate 1 §2.1 健壮性）：
 * - AbortController 超时；
 * - 最大响应体限制（流式读取计数，超限即中止，**不整包读入内存**）；
 * - HTTP 状态映射（401/403 → auth、429 → rate_limit、5xx → provider）；
 * - JSON 解析（非法 JSON → malformed）。
 *
 * Secret 边界：`Authorization: Bearer <key>` 仅在本函数出站时存在，不入日志 / 错误体。
 */

export const DEFAULT_DISCOVERY_TIMEOUT_MS = 15_000;
export const DEFAULT_DISCOVERY_MAX_RESPONSE_BYTES = 5 * 1024 * 1024; // 5MB

export interface FetchModelsOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

export interface FetchModelsResult {
  /** 上游 HTTP 状态（供日志只记 connection_id / provider / status / duration）。 */
  status: number;
  parsed: unknown;
}

/** 流式读取并限制总字节；超限抛 too_large（提前 cancel，不读完）。 */
async function readTextLimited(res: Response, maxBytes: number): Promise<string> {
  const body = res.body;
  if (body === null) return '';
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new ModelDiscoveryError('too_large', `上游响应超过大小限制（>${maxBytes} bytes）`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

/** GET {base}/models：返回 `{ status, parsed }`；失败抛 ModelDiscoveryError（脱敏）。 */
export async function fetchModelsJson(
  url: string,
  apiKey: string,
  opts: FetchModelsOptions = {},
): Promise<FetchModelsResult> {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
  const maxBytes = opts.maxResponseBytes ?? DEFAULT_DISCOVERY_MAX_RESPONSE_BYTES;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
      signal: controller.signal,
      redirect: 'error',
    });
    const status = res.status;
    if (status === 401 || status === 403) {
      throw new ModelDiscoveryError('auth', `认证失败（HTTP ${status}）`, { httpStatus: status });
    }
    if (status === 429) {
      throw new ModelDiscoveryError('rate_limit', '上游限流（429）', { httpStatus: status });
    }
    if (status >= 500) {
      throw new ModelDiscoveryError('provider', `上游服务错误（HTTP ${status}）`, { httpStatus: status });
    }
    if (!res.ok) {
      throw new ModelDiscoveryError('provider', `上游响应异常（HTTP ${status}）`, { httpStatus: status });
    }
    const text = await readTextLimited(res, maxBytes);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ModelDiscoveryError('malformed', '上游响应不是合法 JSON');
    }
    return { status, parsed };
  } catch (err) {
    if (err instanceof ModelDiscoveryError) throw err;
    if (err instanceof Error && err.name === 'AbortError') {
      throw new ModelDiscoveryError('timeout', `上游请求超时（>${timeoutMs}ms）`);
    }
    throw new ModelDiscoveryError('network', '连接失败（网络不可达？）', { cause: err });
  } finally {
    clearTimeout(timer);
  }
}
