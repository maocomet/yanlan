/**
 * 6.3 TavilySearchProvider 契约测试（注入 fake fetch，不依赖真实互联网 / 真实 Key / DB）。
 * 覆盖：成功归一化 / Bearer 头 + 请求体 / snippet 字节截断 / 非 2xx / 非法 JSON / 缺 results /
 * fetch 抛错（网络或 abort）/ apiKey 为空。
 */
import { describe, expect, it } from 'vitest';
import { SearchProviderError, TavilySearchProvider, TAVILY_SNIPPET_MAX_BYTES } from '../src/search/index.js';

type FetchImpl = typeof fetch;

function makeProvider(impl: (url: string, init: RequestInit) => Response | Promise<Response>): TavilySearchProvider {
  return new TavilySearchProvider({ baseUrl: 'http://tavily.test', fetchImpl: impl as FetchImpl });
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const API_KEY = 'tvly-fake-key-abcdef';

describe('6.3 · TavilySearchProvider（fake fetch）', () => {
  it('成功：Bearer 头 + 请求体 {query, max_results} + 归一化结果', async () => {
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    const provider = makeProvider((url, init) => {
      capturedUrl = url;
      capturedInit = init;
      return jsonResponse({
        query: '北京天气',
        results: [
          { title: '北京天气网', url: 'https://weather.example.com', content: '北京今天晴，23°C。', score: 0.9 },
        ],
      });
    });
    const out = await provider.search({ query: '北京天气', maxResults: 5 }, { apiKey: API_KEY });
    expect(capturedUrl).toBe('http://tavily.test/search');
    expect(capturedInit?.method).toBe('POST');
    const headers = capturedInit?.headers as Record<string, string>;
    expect(headers['Authorization']).toBe(`Bearer ${API_KEY}`);
    expect(JSON.parse(String(capturedInit?.body))).toEqual({ query: '北京天气', max_results: 5 });
    expect(out).toEqual({
      query: '北京天气',
      results: [{ url: 'https://weather.example.com', title: '北京天气网', snippet: '北京今天晴，23°C。' }],
    });
  });

  it('snippet 长 content 字节安全截断（≤ TAVILY_SNIPPET_MAX_BYTES，不切断多字节）', async () => {
    const longContent = '晴'.repeat(TAVILY_SNIPPET_MAX_BYTES + 500);
    const provider = makeProvider(() =>
      jsonResponse({ query: 'q', results: [{ url: 'u', title: 't', content: longContent }] }),
    );
    const out = await provider.search({ query: 'q' }, { apiKey: API_KEY });
    expect(Buffer.byteLength(out.results[0].snippet, 'utf8')).toBeLessThanOrEqual(TAVILY_SNIPPET_MAX_BYTES);
  });

  it('非 2xx → SearchProviderError（HTTP 状态）', async () => {
    const provider = makeProvider(() => jsonResponse({ error: 'bad' }, 429));
    await expect(provider.search({ query: 'q' }, { apiKey: API_KEY })).rejects.toThrow(/HTTP 429/);
  });

  it('非法 JSON / 缺 results 数组 → SearchProviderError', async () => {
    const badJson = makeProvider(() => new Response('not-json', { status: 200 }));
    await expect(badJson.search({ query: 'q' }, { apiKey: API_KEY })).rejects.toThrow(SearchProviderError);
    const noResults = makeProvider(() => jsonResponse({ query: 'q' }));
    await expect(noResults.search({ query: 'q' }, { apiKey: API_KEY })).rejects.toThrow(/缺少 results/);
  });

  it('fetch 抛错（网络 / 超时 / abort）→ 统一 SearchProviderError（不泄漏原始错误）', async () => {
    const netErr = makeProvider(() => {
      throw new Error('ECONNREFUSED 内部细节');
    });
    const e = await netErr.search({ query: 'q' }, { apiKey: API_KEY }).catch((x) => x);
    expect(e).toBeInstanceOf(SearchProviderError);
    expect(String(e.message)).not.toContain('ECONNREFUSED');

    const abortErr = makeProvider(() => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    });
    await expect(abortErr.search({ query: 'q' }, { apiKey: API_KEY })).rejects.toBeInstanceOf(SearchProviderError);
  });

  it('apiKey 为空 → SearchProviderError（fail-closed）', async () => {
    const provider = makeProvider(() => jsonResponse({ query: 'q', results: [] }));
    await expect(provider.search({ query: 'q' }, { apiKey: '' })).rejects.toThrow(/api_key/);
  });

  it('signal abort 贯通（进入时已 aborted → 立即中断，不等超时）', async () => {
    let called = false;
    const provider = makeProvider((_url, init) => {
      called = true;
      return new Promise<Response>((_resolve, reject) => {
        if (init.signal?.aborted === true) {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
          return;
        }
        init.signal?.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    });
    const ac = new AbortController();
    ac.abort();
    const started = Date.now();
    await expect(provider.search({ query: 'q' }, { apiKey: API_KEY, signal: ac.signal })).rejects.toBeInstanceOf(
      SearchProviderError,
    );
    expect(Date.now() - started).toBeLessThan(5_000); // 不等 30s 超时
    expect(called).toBe(true); // fetch 已发起，fetchImpl 收到已 aborted signal
  });
});
