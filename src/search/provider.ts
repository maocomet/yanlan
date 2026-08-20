/**
 * 6.3 SearchProvider 接口（预留更换 SearchProvider：第二个 Provider 只加实现，不改调用方）。
 *
 * 职责：定义联网搜索的统一抽象——`search(query, opts)` 输入查询 / 输出归一化结果
 * （query + `[{ url, title, snippet }]`，v0.1 不返回原始长 content——snippet 已截断，6-8 摘要语义延伸）。
 *
 * 依赖方向：本层不依赖 Chat Runtime / Provider 协议；`TavilySearchProvider` 为首实现。
 * `apiKey` 由调用方（web_search handler 经 SearchProviderSecretService 解析 secret_ref）注入，
 * 本层不持有 / 不落库任何 Secret。
 */

/** 搜索查询（web_search 工具参数子集；query 必填，maxResults 可选）。 */
export interface SearchQuery {
  query: string;
  maxResults?: number;
}

/** 单条搜索结果（v0.1 只保留最小字段：来源 URL / title / snippet）。 */
export interface SearchResultItem {
  url: string;
  title: string;
  snippet: string;
}

/** 归一化搜索结果（持久化进 `tool_call.result` 的结构化 jsonb）。 */
export interface SearchResults {
  query: string;
  results: SearchResultItem[];
}

/** 搜索执行选项（Secret 由调用方注入，本层不存储）。 */
export interface SearchProviderOptions {
  apiKey?: string;
  /** generation-scoped 取消信号（6.2 贯通：abort 中断 in-flight 搜索）。 */
  signal?: AbortSignal;
  /** 单次搜索超时（ms）；缺省实现各自默认（Tavily 30s）。 */
  timeoutMs?: number;
}

/** 搜索失败（网络 / 超时 / 非 2xx / 非法响应）统一信封；message 已脱敏（不含 Secret）。 */
export class SearchProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SearchProviderError';
  }
}

/** SearchProvider 抽象：实现可替换（v0.1 首实现 Tavily）。 */
export interface SearchProvider {
  search(query: SearchQuery, opts?: SearchProviderOptions): Promise<SearchResults>;
}
