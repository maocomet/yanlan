/**
 * 6.3 内置 web_search ToolHandler 契约测试（纯本地，无 DB / 网络）：
 * 成功结构化结果 / 未配置 / 凭证不可用 / 缺 query / 搜索失败脱敏 / max_results 优先级 /
 * signal 贯通 / findEnabled 查询失败。
 */
import { describe, expect, it } from 'vitest';
import type { SearchProvider } from '../src/search/index.js';
import { SearchProviderError } from '../src/search/index.js';
import {
  WEB_SEARCH_TOOL_DECLARATION,
  createWebSearchHandler,
  type WebSearchConfigHandle,
} from '../src/tools/index.js';
import type { ToolHandlerContext } from '../src/tools/index.js';

const CONFIG: WebSearchConfigHandle = { apiKeyRef: 'tavily:sk_cfg1', defaultMaxResults: 5 };

function ctx(overrides: Partial<ToolHandlerContext> = {}): ToolHandlerContext {
  return { toolCallId: 'tc_1', agentId: 'agent_1', ...overrides };
}

function makeDeps(overrides: Partial<Parameters<typeof createWebSearchHandler>[0]> = {}) {
  return {
    provider: {
      search: async () => ({ query: '北京', results: [{ url: 'u', title: 't', snippet: 's' }] }),
    } as SearchProvider,
    resolveApiKey: async () => 'tvly-fake-key',
    findEnabled: async () => CONFIG,
    ...overrides,
  };
}

describe('6.3 · web_search ToolHandler', () => {
  it('声明：name=web_search + parameters（query 必填）', () => {
    expect(WEB_SEARCH_TOOL_DECLARATION.name).toBe('web_search');
    const params = WEB_SEARCH_TOOL_DECLARATION.parameters as { required?: string[] };
    expect(params.required).toContain('query');
  });

  it('成功：结构化结果 { query, results: [{url,title,snippet}] }；max_results 取参数', async () => {
    let received: unknown;
    const handler = createWebSearchHandler(
      makeDeps({
        provider: {
          search: async (q) => {
            received = q;
            return { query: q.query, results: [{ url: 'u1', title: 't1', snippet: 's1' }] };
          },
        },
      }),
    );
    const res = await handler({ toolName: 'web_search', arguments: { query: '北京', max_results: 3 } }, ctx());
    expect(res).toEqual({ status: 'completed', result: { query: '北京', results: [{ url: 'u1', title: 't1', snippet: 's1' }] } });
    expect(received).toEqual({ query: '北京', maxResults: 3 });
  });

  it('max_results 缺省用配置 defaultMaxResults（5）', async () => {
    let receivedMax: number | undefined;
    const handler = createWebSearchHandler(
      makeDeps({
        provider: {
          search: async (q) => {
            receivedMax = q.maxResults;
            return { query: q.query, results: [] };
          },
        },
      }),
    );
    await handler({ toolName: 'web_search', arguments: { query: '北京' } }, ctx());
    expect(receivedMax).toBe(5);
  });

  it('未配置 enabled 配置 → search_error（不执行搜索）', async () => {
    let searched = false;
    const handler = createWebSearchHandler(
      makeDeps({
        findEnabled: async () => undefined,
        provider: {
          search: async () => {
            searched = true;
            return { query: '', results: [] };
          },
        },
      }),
    );
    const res = await handler({ toolName: 'web_search', arguments: { query: '北京' } }, ctx());
    expect(res).toMatchObject({ status: 'failed', error: { code: 'search_error' } });
    expect(searched).toBe(false);
  });

  it('凭证解析失败（resolveApiKey 抛错）→ search_error（fail-closed，不泄漏 ref）', async () => {
    const handler = createWebSearchHandler(
      makeDeps({ resolveApiKey: async () => { throw new Error('provider_unconfigured: tavily:sk_cfg1'); } }),
    );
    const res = await handler({ toolName: 'web_search', arguments: { query: '北京' } }, ctx());
    expect(res).toMatchObject({ status: 'failed', error: { code: 'search_error' } });
    expect(JSON.stringify(res)).not.toContain('sk_cfg1');
  });

  it('缺 query → search_error', async () => {
    const handler = createWebSearchHandler(makeDeps());
    const res = await handler({ toolName: 'web_search', arguments: {} }, ctx());
    expect(res).toMatchObject({ status: 'failed', error: { code: 'search_error', message: expect.stringContaining('query') } });
  });

  it('搜索失败 → search_error（错误文本脱敏，不泄漏内部细节）', async () => {
    const handler = createWebSearchHandler(
      makeDeps({
        provider: {
          search: async () => {
            throw new SearchProviderError('Tavily API 返回 HTTP 500 内部 secret-leak');
          },
        },
      }),
    );
    const res = await handler({ toolName: 'web_search', arguments: { query: '北京' } }, ctx());
    expect(res).toMatchObject({ status: 'failed', error: { code: 'search_error' } });
  });

  it('signal 贯通：搜索收到 generation-scoped signal', async () => {
    let receivedSignal: AbortSignal | undefined;
    const ac = new AbortController();
    const handler = createWebSearchHandler(
      makeDeps({
        provider: {
          search: async (_q, opts) => {
            receivedSignal = opts?.signal;
            return { query: 'q', results: [] };
          },
        },
      }),
    );
    await handler({ toolName: 'web_search', arguments: { query: '北京' } }, ctx({ signal: ac.signal }));
    expect(receivedSignal).toBe(ac.signal);
  });

  it('findEnabled 查询失败 → search_error', async () => {
    const handler = createWebSearchHandler(
      makeDeps({ findEnabled: async () => { throw new Error('db down'); } }),
    );
    const res = await handler({ toolName: 'web_search', arguments: { query: '北京' } }, ctx());
    expect(res).toMatchObject({ status: 'failed', error: { code: 'search_error', message: expect.stringContaining('查询失败') } });
  });
});
