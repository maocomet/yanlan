/**
 * 7.3（§16 §13 ④）`createExternalRuntimeChatRuntimeFromConfig` resolveTokenByRef 加法路径：
 * - 传 resolveTokenByRef：用它解析 token（fail-closed：返回 undefined / 抛错 → runtime_unavailable）；
 * - 不传 resolveTokenByRef：保持既有 `secretStore.get(authTokenRef)` 路径（fake/test 显式注入兼容）。
 * 纯本地（Mock HTTP on 127.0.0.1:0），不依赖真实互联网 / Provider / DB。
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  ChatRuntimeError,
  createExternalRuntimeChatRuntimeFromConfig,
} from '../src/runtime/index.js';
import { createMockExternalRuntime, type MockExternalRuntimeServer } from '../src/external/index.js';
import { InMemorySecretStore } from '../src/secret/index.js';
import type { AdapterEventSink } from '../src/external/index.js';

const KEY_B64 = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';
const TOKEN = 'external-token-from-service-9f2c';

describe('7.3 · createExternalRuntimeChatRuntimeFromConfig resolveTokenByRef 加法路径（Mock 本地）', () => {
  let mock: MockExternalRuntimeServer | undefined;

  afterEach(async () => {
    if (mock !== undefined) {
      await mock.stop();
      mock = undefined;
    }
  });

  const noopSink: AdapterEventSink = async () => {};

  function makeRequest(generationId: string, model = 'xiaoke-v1') {
    return {
      requestId: `req_${generationId}`,
      generationId,
      conversationId: 'conv_01J',
      agentId: 'agent_01J',
      model,
      systemPrompt: '你是檐岚，一个友好的 AI 助手。',
      messages: [{ messageId: 'msg_01J_input', role: 'user', content: '你好', isTrigger: true }],
      params: {},
    };
  }

  it('传 resolveTokenByRef：返回 token → stream 正常 completed（经回调解析）', async () => {
    mock = createMockExternalRuntime({ serviceToken: TOKEN, defaultScenario: 'normal' });
    await mock.start();
    const secretStore = new InMemorySecretStore(KEY_B64);
    const runtime = await createExternalRuntimeChatRuntimeFromConfig(
      { baseUrl: mock.baseUrl, authTokenRef: 'external:sk_cfg1', name: 'mock-ext' },
      secretStore,
      {},
      async (ref) => {
        expect(ref).toBe('external:sk_cfg1');
        return TOKEN;
      },
    );
    const result = await runtime.stream(makeRequest('gen_1'), { sink: noopSink });
    expect(result.status).toBe('completed');
    expect(result.messageIds).toHaveLength(1);
    // Mock 收到正确 Bearer token（服务间鉴权通过）
    expect(mock.runs.has('gen_1')).toBe(true);
  });

  it('通用 External Runtime 保持 model 透明传递，不应用 Claude 专属版本门禁', async () => {
    mock = createMockExternalRuntime({ serviceToken: TOKEN, defaultScenario: 'normal' });
    await mock.start();
    const runtime = await createExternalRuntimeChatRuntimeFromConfig(
      { baseUrl: mock.baseUrl, authTokenRef: 'external:sk_generic', name: 'generic-ext' },
      new InMemorySecretStore(KEY_B64),
      {},
      async () => TOKEN,
    );
    const result = await runtime.stream(makeRequest('gen_generic', 'claude-code-2.1.231'), { sink: noopSink });
    expect(result.status).toBe('completed');
    expect(mock.runs.has('gen_generic')).toBe(true);
  });

  it('传 resolveTokenByRef：返回 undefined → runtime_unavailable（fail-closed，零 outbound）', async () => {
    mock = createMockExternalRuntime({ serviceToken: TOKEN, defaultScenario: 'normal' });
    await mock.start();
    const secretStore = new InMemorySecretStore(KEY_B64);
    await expect(
      createExternalRuntimeChatRuntimeFromConfig(
        { baseUrl: mock.baseUrl, authTokenRef: 'external:sk_cfg_disabled', name: 'mock-ext' },
        secretStore,
        {},
        async () => undefined,
      ),
    ).rejects.toMatchObject({ code: 'provider_unconfigured', kind: 'runtime_unavailable' });
  });

  it('传 resolveTokenByRef：回调抛错 → runtime_unavailable（fail-closed，零 outbound）', async () => {
    mock = createMockExternalRuntime({ serviceToken: TOKEN, defaultScenario: 'normal' });
    await mock.start();
    const secretStore = new InMemorySecretStore(KEY_B64);
    await expect(
      createExternalRuntimeChatRuntimeFromConfig(
        { baseUrl: mock.baseUrl, authTokenRef: 'external:sk_cfg_bad', name: 'mock-ext' },
        secretStore,
        {},
        async () => {
          throw new Error('revoked');
        },
      ),
    ).rejects.toMatchObject({ code: 'provider_unconfigured', kind: 'runtime_unavailable' });
  });

  it('不传 resolveTokenByRef：保持 secretStore.get 路径（显式注入兼容）', async () => {
    mock = createMockExternalRuntime({ serviceToken: TOKEN, defaultScenario: 'normal' });
    await mock.start();
    const secretStore = new InMemorySecretStore(KEY_B64);
    await secretStore.set('external:sk_cfg_legacy', TOKEN);
    const runtime = await createExternalRuntimeChatRuntimeFromConfig(
      { baseUrl: mock.baseUrl, authTokenRef: 'external:sk_cfg_legacy', name: 'mock-ext' },
      secretStore,
    );
    const result = await runtime.stream(makeRequest('gen_2'), { sink: noopSink });
    expect(result.status).toBe('completed');
  });

  it('不传 resolveTokenByRef：secretStore.get 解析失败（无该 ref）→ runtime_unavailable', async () => {
    mock = createMockExternalRuntime({ serviceToken: TOKEN, defaultScenario: 'normal' });
    await mock.start();
    const secretStore = new InMemorySecretStore(KEY_B64);
    await expect(
      createExternalRuntimeChatRuntimeFromConfig(
        { baseUrl: mock.baseUrl, authTokenRef: 'external:sk_missing', name: 'mock-ext' },
        secretStore,
      ),
    ).rejects.toBeInstanceOf(ChatRuntimeError);
  });
});
