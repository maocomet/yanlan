import { readFileSync } from 'node:fs';

/**
 * 5.7 人工门禁脚本：在 VPS 本机（后端 localhost 已运行 5.7）创建真实 provider 连接 + 连接测试。
 * - **Key 经 `OPENROUTER_API_KEY` 环境变量注入（不入 Git / 日志 / 报告 / 错误体）**；
 * - AUTH_TOKEN / PORT 优先取环境变量，缺省从 `/etc/yanlan.env` 读取；
 * - 经本地 API：`POST /api/v1/provider-connections`（加密落库）→ `POST /:id/test`（连接测试，只读、无生成成本）；
 * - 输出 DTO（不含 Key）；任何失败都以非 0 退出。
 *
 * 用法（VPS 本机）：
 * ```
 * OPENROUTER_API_KEY='sk-or-...' AUTH_TOKEN='...' npm run build:scripts && node dist/scripts/seed-provider-connection.js
 * ```
 */

const API_PORT = readEnvInt('PORT', 4000);
const API_BASE = `http://127.0.0.1:${API_PORT}`;

function readEnv(name: string): string | undefined {
  const fromEnv = process.env[name];
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  try {
    const line = readFileSync('/etc/yanlan.env', 'utf8').split('\n').find((l) => l.startsWith(`${name}=`));
    if (line !== undefined) {
      const v = line.slice(name.length + 1).trim();
      if (v !== '') return v;
    }
  } catch {
    // /etc/yanlan.env 不可读 → 仅用 env
  }
  return undefined;
}

function readEnvInt(name: string, fallback: number): number {
  const v = readEnv(name);
  if (v === undefined) return fallback;
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

const apiKey = process.env.OPENROUTER_API_KEY;
if (apiKey === undefined || apiKey.trim() === '') {
  console.error('[seed-provider-connection] 缺少 OPENROUTER_API_KEY（真实 OpenRouter Key，人工门禁提供）');
  process.exit(1);
}
const authToken = readEnv('AUTH_TOKEN');
if (authToken === undefined) {
  console.error('[seed-provider-connection] 缺少 AUTH_TOKEN（env 或 /etc/yanlan.env）');
  process.exit(1);
}

const provider = process.env.PROVIDER ?? 'openrouter';
const name = process.env.NAME ?? 'openrouter';
const baseUrl = process.env.BASE_URL !== undefined && process.env.BASE_URL !== '' ? process.env.BASE_URL : undefined;

async function main(): Promise<void> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${authToken}`,
    'content-type': 'application/json',
  };

  // 1. 创建连接（api_key 加密落库；响应不含 Key）。
  const createRes = await fetch(`${API_BASE}/api/v1/provider-connections`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ provider, name, base_url: baseUrl, api_key: apiKey }),
  });
  const createBody = (await createRes.json()) as { provider_connection?: { id: string; status: string }; error?: unknown };
  if (!createRes.ok || createBody.provider_connection === undefined) {
    console.error('[seed-provider-connection] 创建连接失败:', JSON.stringify(createBody.error ?? createBody));
    process.exit(1);
  }
  const connectionId = createBody.provider_connection.id;
  console.log(`[seed-provider-connection] 已创建 provider_connection ${connectionId}（status=${createBody.provider_connection.status}）`);

  // 2. 连接测试（只读；status → ok | error）。
  const testRes = await fetch(`${API_BASE}/api/v1/provider-connections/${connectionId}/test`, {
    method: 'POST',
    headers,
  });
  const testBody = (await testRes.json()) as { provider_connection?: { status: string }; test?: { status: string; detail: string | null }; error?: unknown };
  if (!testRes.ok || testBody.test === undefined) {
    console.error('[seed-provider-connection] 连接测试失败:', JSON.stringify(testBody.error ?? testBody));
    process.exit(1);
  }
  console.log(`[seed-provider-connection] 连接测试 → ${testBody.test.status}${testBody.test.detail ? `（${testBody.test.detail}）` : ''}`);
  if (testBody.test.status !== 'ok') process.exit(1);
}

main().catch((err: unknown) => {
  console.error('[seed-provider-connection] 失败:', err instanceof Error ? err.message : err);
  process.exit(1);
});
