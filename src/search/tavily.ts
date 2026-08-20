import {
  SearchProviderError,
  type SearchProvider,
  type SearchProviderOptions,
  type SearchQuery,
  type SearchResults,
} from './provider.js';

/** Tavily 默认端点（REST `POST {base}/search`）。 */
export const TAVILY_DEFAULT_BASE_URL = 'https://api.tavily.com';

/** 单次搜索默认超时（ms；与工具默认超时同量级）。 */
export const TAVILY_SEARCH_TIMEOUT_MS = 30_000;

/** snippet 截断上限（字节，6-8 摘要语义：大 content 不原样入 result / 回灌模型）。 */
export const TAVILY_SNIPPET_MAX_BYTES = 2000;

/** Tavily `POST /search` 响应（子集；`content` 可能很长，需截断）。 */
interface TavilySearchResponse {
  query?: string;
  results?: Array<{ title?: string; url?: string; content?: string; score?: number }>;
  answer?: string | null;
  response_time?: number;
}

/** UTF-8 字节安全截断（不切断多字节字符）。 */
function truncateToBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) low = mid;
    else high = mid - 1;
  }
  return text.slice(0, low);
}

/** 归一化 Tavily 响应 → SearchResults（query / url / title / snippet；缺失字段防御为空串）。 */
function normalizeTavilyResults(query: string, data: unknown): SearchResults {
  const d = data as TavilySearchResponse;
  if (d === null || typeof d !== 'object' || !Array.isArray(d.results)) {
    throw new SearchProviderError('Tavily 响应缺少 results 数组');
  }
  const results = d.results
    .filter((r) => r !== null && typeof r === 'object')
    .map((r) => ({
      url: typeof r.url === 'string' ? r.url : '',
      title: typeof r.title === 'string' ? r.title : '',
      snippet: truncateToBytes(typeof r.content === 'string' ? r.content : '', TAVILY_SNIPPET_MAX_BYTES),
    }));
  return {
    query: typeof d.query === 'string' && d.query !== '' ? d.query : query,
    results,
  };
}

/**
 * Tavily SearchProvider 首实现（6.3）。
 *
 * 实现（§13 直接 fetch 模式延续）：
 * - `POST {base}/search`，`Authorization: Bearer <apiKey>`（**Key 只进请求头，绝不入 body / 日志 / 错误体**）；
 * - 请求体 `{ query, max_results }`（`include_answer=false` 默认，最小成本 / 最小返回）；
 * - `signal` 贯通（6.2 abort → 中断 in-flight 搜索）+ 超时（30s）→ 统一 `SearchProviderError`（不泄漏）；
 * - 非 2xx / 非法 JSON / 缺 results → `SearchProviderError`（由 web_search handler 归一化为 `search_error`）。
 */
export class TavilySearchProvider implements SearchProvider {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: { baseUrl?: string; fetchImpl?: typeof fetch } = {}) {
    this.baseUrl = (opts.baseUrl ?? TAVILY_DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async search(query: SearchQuery, opts: SearchProviderOptions = {}): Promise<SearchResults> {
    const apiKey = (opts.apiKey ?? '').trim();
    if (apiKey === '') {
      throw new SearchProviderError('搜索服务未提供 api_key');
    }
    const controller = new AbortController();
    const onExternalAbort = (): void => controller.abort();
    if (opts.signal !== undefined) opts.signal.addEventListener('abort', onExternalAbort, { once: true });
    // 进入时已 aborted（generation 取消赢于搜索之前）→ 立即中断（fetch 收到已 aborted signal 即拒绝）。
    if (opts.signal?.aborted === true) controller.abort();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? TAVILY_SEARCH_TIMEOUT_MS);
    try {
      let res: Response;
      try {
        res = await this.fetchImpl(`${this.baseUrl}/search`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({ query: query.query, max_results: query.maxResults ?? 5 }),
          signal: controller.signal,
        });
      } catch {
        // 连接失败 / AbortError（signal 取消或超时）→ 统一搜索失败（不泄漏原始错误 / Key）。
        throw new SearchProviderError('搜索请求失败或超时');
      }
      if (!res.ok) {
        throw new SearchProviderError(`Tavily API 返回 HTTP ${res.status}`);
      }
      let data: unknown;
      try {
        data = await res.json();
      } catch {
        throw new SearchProviderError('Tavily 响应不是合法 JSON');
      }
      return normalizeTavilyResults(query.query, data);
    } finally {
      clearTimeout(timer);
      if (opts.signal !== undefined) opts.signal.removeEventListener('abort', onExternalAbort);
    }
  }
}
