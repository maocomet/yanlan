/**
 * MockExternalRuntime 独立启动入口（任务书 §4.9 验收：启动 Mock → curl POST /v1/generate）。
 *
 * 用法：
 *   node dist/external/mock-standalone.js
 * 环境变量（可选）：
 *   MOCK_HOST / MOCK_PORT / MOCK_SERVICE_TOKEN / MOCK_SCENARIO
 * 例：
 *   curl -s -X POST http://127.0.0.1:PORT/v1/generate \
 *     -H 'Authorization: Bearer mock-external-runtime-token' \
 *     -H 'Content-Type: application/json' \
 *     -d '{"request_id":"req1","generation_id":"gen1","conversation_id":"c1","agent_id":"a1","model":"xiaoke-v1","system_prompt":"你是檐岚。","messages":[{"role":"user","content":"你好","message_id":"m1","is_trigger":true}],"stream":false}'
 * 仅 fake credential；不接触真实 Provider / Secret。
 */
import { createMockExternalRuntime, type MockScenario } from './mock-runtime.js';

const host = process.env.MOCK_HOST ?? '127.0.0.1';
const port = Number(process.env.MOCK_PORT ?? '0');
const serviceToken = process.env.MOCK_SERVICE_TOKEN ?? 'mock-external-runtime-token';
const scenario = (process.env.MOCK_SCENARIO ?? 'normal') as MockScenario;

const mock = createMockExternalRuntime({ host, port, serviceToken, defaultScenario: scenario });

await mock.start();
// MOCK_SERVICE_TOKEN 也可能由操作者注入真实服务间凭证；日志只报告是否配置，绝不打印值。
console.log(`[mock-external-runtime] listening ${mock.baseUrl} (scenario=${scenario}, auth=configured)`);
console.log(`[mock-external-runtime] GET  ${mock.baseUrl}/status`);
console.log(`[mock-external-runtime] GET  ${mock.baseUrl}/usage`);
console.log(`[mock-external-runtime] GET  ${mock.baseUrl}/quota`);
console.log(`[mock-external-runtime] POST ${mock.baseUrl}/generate (stream:true|false)`);
console.log(`[mock-external-runtime] POST ${mock.baseUrl}/abort`);
console.log(`[mock-external-runtime] POST ${mock.baseUrl}/tool-results`);

function shutdown(): void {
  void mock
    .stop()
    .then(() => process.exit(0))
    .catch(() => process.exit(1));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
