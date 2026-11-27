import { redactSecretText } from '../secret/redact.js';
import type { RuntimeToolDeclaration } from '../runtime/types.js';
import type { SearchProvider } from '../search/index.js';
import { LIST_AVATAR_GALLERY_TOOL_NAME, SET_MY_AVATAR_TOOL_NAME } from './avatar-tools.js';
import type { ToolHandler } from './types.js';

/**
 * 6.3 内置 `web_search` Tool（ToolRegistry builtin 注册；Tavily 执行）。
 *
 * 职责：
 * - 声明 `WEB_SEARCH_TOOL_DECLARATION`（Agent 工具集注入用，6.0 `resolveAgentTools` 消费）；
 * - handler：查当前首个 enabled `search_provider_config`（v0.1 首个生效，确定性排序）→
 *   `resolveApiKey`（secret_ref → SecretStore 解密，fail-closed）→ `SearchProvider.search` →
 *   结构化结果 `{ query, results: [{ url, title, snippet }] }`（6-8 摘要语义，完整结果入 tool_call.result
 *   经 GET /tool-calls/:id 取）；失败统一 `search_error` 回灌模型（6-5，不终结 Generation）。
 *
 * Secret 边界（6-7）：apiKey 仅经 `resolveApiKey` 闭包在进程内传递，绝不入 handler 返回值 / 错误体
 * （错误 message 经 `redactSecretText` 脱敏）；配置经 `apiKeyRef` 引用，不持明文。
 */

/**
 * 内置保留工具名（6.5 B1 Review 修复 + 7.2 7-8）：内置工具（web_search / list_avatar_gallery /
 * set_my_avatar）的名字是**保留名**——MCP server 暴露同名工具时，MCP 声明不进 snapshot.tools、
 * handler 不注册、builtin 保留，记录内部 warn；Provider wire 不允许出现两个同名 declaration。
 * 7.2（7-8）：avatar 工具名加入保留名，MCP 不得占用。
 */
export const BUILTIN_RESERVED_TOOL_NAMES: readonly string[] = [
  'web_search',
  LIST_AVATAR_GALLERY_TOOL_NAME,
  SET_MY_AVATAR_TOOL_NAME,
  'get_screen_usage',
];

/** 内置 web_search 工具声明（OpenAI 兼容 parameters；ToolRegistry 注册同名 handler）。 */
export const WEB_SEARCH_TOOL_DECLARATION: RuntimeToolDeclaration = {
  name: 'web_search',
  description: '联网搜索：查询外部网络获取最新信息（可指定返回条数）。',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: '搜索查询词' },
      max_results: { type: 'integer', minimum: 1, maximum: 10, description: '返回结果条数（可选，缺省用配置默认值）' },
    },
    required: ['query'],
  },
};

/** web_search 执行所需的配置句柄（结构化子集，避免 tools 层依赖 repository 全量行）。 */
export interface WebSearchConfigHandle {
  apiKeyRef: string;
  defaultMaxResults: number;
}

/** web_search handler 依赖（composition root 注入；Secret 边界见文件头）。 */
export interface WebSearchToolDeps {
  provider: SearchProvider;
  /** 按 secret_ref 解析明文 Key（fail-closed：非法 / 已撤销 → 抛 provider_unconfigured）。 */
  resolveApiKey: (ref: string) => Promise<string>;
  /** 当前首个 enabled 搜索配置（v0.1 首个生效；无 → undefined）。 */
  findEnabled: () => Promise<WebSearchConfigHandle | undefined>;
  /** 单次搜索超时（ms）；缺省由 provider 默认（Tavily 30s）。 */
  timeoutMs?: number;
}

/**
 * 创建 web_search ToolHandler（registered as `builtin`）。
 * 失败语义（6-5）：搜索失败 / 未配置 / 凭证不可用 / 缺 query → `tool_call` failed + `search_error` 回灌模型，
 * 模型决定继续或收尾（不终结 Generation）。
 */
export function createWebSearchHandler(deps: WebSearchToolDeps): ToolHandler {
  return async (req, ctx) => {
    let config: WebSearchConfigHandle | undefined;
    try {
      config = await deps.findEnabled();
    } catch {
      return { status: 'failed', error: { code: 'search_error', message: '搜索服务配置查询失败' } };
    }
    if (config === undefined) {
      return { status: 'failed', error: { code: 'search_error', message: '搜索服务未配置或已禁用' } };
    }
    let apiKey: string;
    try {
      apiKey = await deps.resolveApiKey(config.apiKeyRef);
    } catch {
      return { status: 'failed', error: { code: 'search_error', message: '搜索服务凭证不可用（已撤销或配置错误）' } };
    }
    const args = (req.arguments ?? {}) as { query?: unknown; max_results?: unknown };
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    if (query === '') {
      return { status: 'failed', error: { code: 'search_error', message: 'web_search 缺少 query 参数' } };
    }
    const maxResults = typeof args.max_results === 'number' ? args.max_results : config.defaultMaxResults;
    try {
      const results = await deps.provider.search(
        { query, maxResults },
        { apiKey, signal: ctx.signal, timeoutMs: deps.timeoutMs },
      );
      return { status: 'completed', result: { query: results.query, results: results.results } };
    } catch (err) {
      return {
        status: 'failed',
        error: { code: 'search_error', message: redactSecretText(err instanceof Error ? err.message : '搜索失败') },
      };
    }
  };
}
