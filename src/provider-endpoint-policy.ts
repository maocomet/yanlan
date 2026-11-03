import { normalizePublicBaseUrl } from './network/public-fetch.js';

/** Strict v0.2 Provider endpoint policy. External runtimes are intentionally out of scope. */
export const PROVIDER_CANONICAL_BASE_URLS = {
  elevenlabs: 'https://api.elevenlabs.io/v1',
  'fish-audio': 'https://api.fish.audio/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  deepseek: 'https://api.deepseek.com',
  glm: 'https://open.bigmodel.cn/api/paas/v4',
} as const;

export type OfficialProvider = keyof typeof PROVIDER_CANONICAL_BASE_URLS;

export class ProviderEndpointPolicyError extends Error {
  readonly code = 'provider_endpoint_not_allowed';
  constructor() {
    super('provider endpoint is not allowed');
    this.name = 'ProviderEndpointPolicyError';
  }
}

export interface ProviderEndpointPolicy {
  normalize(provider: string, baseUrl: string | null | undefined): string;
}

function acceptedValues(provider: OfficialProvider): readonly string[] {
  const canonical = PROVIDER_CANONICAL_BASE_URLS[provider];
  if (provider === 'deepseek') return [canonical, `${canonical}/`, `${canonical}/v1`, `${canonical}/v1/`];
  return [canonical, `${canonical}/`];
}

/** Production policy: official origins only; DeepSeek `/v1` is the sole legacy alias. */
export const strictProviderEndpointPolicy: ProviderEndpointPolicy = {
  normalize(provider, baseUrl) {
    if (provider === 'openai-compatible') { try { return normalizePublicBaseUrl(baseUrl); } catch { throw new ProviderEndpointPolicyError(); } }
    if (!(provider in PROVIDER_CANONICAL_BASE_URLS)) throw new ProviderEndpointPolicyError();
    const typedProvider = provider as OfficialProvider;
    const canonical = PROVIDER_CANONICAL_BASE_URLS[typedProvider];
    if (baseUrl === null || baseUrl === undefined) return canonical;
    if (!acceptedValues(typedProvider).includes(baseUrl)) throw new ProviderEndpointPolicyError();
    return canonical;
  },
};

export function normalizeProviderBaseUrl(provider: string, baseUrl: string | null | undefined, policy: ProviderEndpointPolicy = strictProviderEndpointPolicy): string {
  return policy.normalize(provider, baseUrl);
}

export function providerEndpoint(baseUrl: string, path: '/models' | '/chat/completions'): string {
  return `${baseUrl}${path}`;
}
