/**
 * 6.3 搜索领域层统一出口：SearchProvider 抽象 + Tavily 首实现 + Secret persistence adapter。
 * 依赖方向：本层可 import repository / secret（SecretStore 边界）；被 tools（web_search handler）与
 * routes（管理 API）/ server（composition root）消费；**不反向依赖 Runtime / Provider 协议**。
 */
export {
  SearchProviderError,
  type SearchProvider,
  type SearchProviderOptions,
  type SearchQuery,
  type SearchResults,
  type SearchResultItem,
} from './provider.js';
export { TavilySearchProvider, TAVILY_DEFAULT_BASE_URL, TAVILY_SEARCH_TIMEOUT_MS, TAVILY_SNIPPET_MAX_BYTES } from './tavily.js';
export {
  SearchProviderSecretService,
  SEARCH_PROVIDER_PROVIDERS,
  type SearchProviderProvider,
  type SearchProviderConfigCreateInput,
  type SearchProviderConfigUpdateInput,
  type SearchConnectionTestResult,
} from './search-provider-secret.js';
