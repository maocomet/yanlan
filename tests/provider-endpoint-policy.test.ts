import { describe, expect, it, vi } from 'vitest';
import {
  normalizeProviderBaseUrl,
  providerEndpoint,
  ProviderEndpointPolicyError,
  PROVIDER_CANONICAL_BASE_URLS,
} from '../src/provider-endpoint-policy.js';
import { ProviderConnectionSecretService } from '../src/secret/index.js';
import { createDeepSeekRuntimeFromSnapshot, type NormalizedGenerateRequest } from '../src/runtime/index.js';

describe('Gate 8 Provider official endpoint policy', () => {
  it('accepts only official canonical URLs and trailing slash equivalents', () => {
    for (const [provider, canonical] of Object.entries(PROVIDER_CANONICAL_BASE_URLS)) {
      expect(normalizeProviderBaseUrl(provider, undefined)).toBe(canonical);
      expect(normalizeProviderBaseUrl(provider, canonical)).toBe(canonical);
      expect(normalizeProviderBaseUrl(provider, `${canonical}/`)).toBe(canonical);
    }
  });

  it('normalizes the sole DeepSeek /v1 legacy alias to the canonical root', () => {
    expect(normalizeProviderBaseUrl('deepseek', 'https://api.deepseek.com/v1')).toBe('https://api.deepseek.com');
    expect(normalizeProviderBaseUrl('deepseek', 'https://api.deepseek.com/v1/')).toBe('https://api.deepseek.com');
    expect(providerEndpoint(normalizeProviderBaseUrl('deepseek', 'https://api.deepseek.com/v1'), '/models'))
      .toBe('https://api.deepseek.com/models');
  });

  it.each([
    'http://api.deepseek.com',
    'https://user@api.deepseek.com',
    'https://api.deepseek.com:443',
    'https://api.deepseek.com/v2',
    'https://api.deepseek.com/v1/models',
    'https://api.deepseek.com?x=1',
    'https://api.deepseek.com#x',
    'https://127.0.0.1',
    'https://[::1]',
    'https://169.254.169.254',
    'https://10.0.0.1',
  ])('rejects unsafe or noncanonical variant %s', (value) => {
    expect(() => normalizeProviderBaseUrl('deepseek', value)).toThrow(ProviderEndpointPolicyError);
  });

  it('rejects an invalid create before encryption or repository write', async () => {
    const repo = { create: vi.fn() };
    const secretStore = { encrypt: vi.fn(), decrypt: vi.fn(), get: vi.fn(), set: vi.fn(), delete: vi.fn() };
    const service = new ProviderConnectionSecretService(repo as never, secretStore as never);
    await expect(service.create({
      provider: 'openrouter', name: 'unsafe', baseUrl: 'http://127.0.0.1', apiKey: 'secret',
    })).rejects.toMatchObject({ code: 'validation_error' });
    expect(secretStore.encrypt).not.toHaveBeenCalled();
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('validates a runtime snapshot before resolving Secret and makes DeepSeek legacy alias use root chat path', async () => {
    const resolveApiKey = vi.fn(async () => 'test-key');
    await expect(createDeepSeekRuntimeFromSnapshot({
      runtime_type: 'deepseek', model: 'deepseek-chat', base_url: 'http://127.0.0.1', key_ref: 'deepseek:sk_x',
    }, { resolveApiKey })).rejects.toMatchObject({ kind: 'runtime_unavailable' });
    expect(resolveApiKey).not.toHaveBeenCalled();

    let requestUrl = '';
    let requestRedirect: RequestRedirect | undefined;
    const runtime = await createDeepSeekRuntimeFromSnapshot({
      runtime_type: 'deepseek', model: 'deepseek-chat', base_url: 'https://api.deepseek.com/v1', key_ref: 'deepseek:sk_x',
    }, {
      resolveApiKey,
      fetchImpl: (async (input, init) => {
        requestUrl = String(input);
        requestRedirect = init?.redirect;
        return new Response(JSON.stringify({ id: 'x', choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    });
    const req: NormalizedGenerateRequest = {
      requestId: 'r', generationId: 'g', conversationId: 'c', agentId: 'a', model: 'deepseek-chat',
      systemPrompt: 'system', messages: [{ messageId: 'm', role: 'user', content: 'hi', isTrigger: true }], params: {},
    };
    await runtime.generate(req);
    expect(requestUrl).toBe('https://api.deepseek.com/chat/completions');
    expect(requestRedirect).toBe('error');
  });
});
