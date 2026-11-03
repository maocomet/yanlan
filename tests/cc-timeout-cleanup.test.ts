import http from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { CcWorkerServer } from '../src/cc-worker/server.js';
import { FakeCcRuntimeAdapter } from '../src/cc-worker/fake-adapter.js';
import { ExternalRuntimeChatRuntime } from '../src/runtime/external-adapter-runtime.js';
import type { NormalizedGenerateRequest } from '../src/runtime/types.js';

const token = 'fictional-worker-token-123';
const servers: CcWorkerServer[] = [];
afterEach(async () => { for (const server of servers.splice(0)) await server.close(); });
const body = { generation_id: '01K00000000000000000000001', conversation_id: '01K00000000000000000000002', agent_id: '01K00000000000000000000003', messages: [], params: { cc_session: { mode: 'new' }, generation_timeout_ms: 600000 } };
function call(socketPath: string, path: string, data?: unknown): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = http.request({ socketPath, path, method: data ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } }, response => {
      let text = ''; response.on('data', chunk => { text += String(chunk); });
      response.on('end', () => resolve({ status: response.statusCode!, body: text }));
    });
    request.on('error', reject); request.end(data ? JSON.stringify(data) : undefined);
  });
}
async function start(adapter: ConstructorParameters<typeof CcWorkerServer>[0]['adapter']) {
  const socket = join(tmpdir(), `yanlan-cleanup-${process.pid}-${Math.random().toString(36).slice(2)}.sock`);
  const server = new CcWorkerServer({ adapter, serviceToken: token, version: 'fixture', dependencyReady: async () => true, maxActiveProcesses: 1 });
  servers.push(server); await server.listen(socket); return socket;
}

it('passes the frozen maintenance deadline to the child, bounded by the worker ceiling', async () => {
  const adapter = new FakeCcRuntimeAdapter([{ type: 'event', value: { type: 'system', subtype: 'init', session_id: 'fictional-session' } }, { type: 'exit', code: 0 }]);
  const socket = await start(adapter);
  await call(socket, '/v1/generate', body);
  expect(adapter.requests[0]?.timeoutMs).toBe(600000);
  await call(socket, '/v1/generate', { ...body, params: { ...body.params, generation_timeout_ms: 300000, timeout_ms: 120000 } });
  expect(adapter.requests[1]?.timeoutMs).toBe(120000);
  await call(socket, '/v1/generate', { ...body, params: { ...body.params, generation_timeout_ms: -1, timeout_ms: 999999999 } });
  expect(adapter.requests[2]?.timeoutMs).toBe(1800000);
});

it('backend IPC disconnect preserves recovery but the frozen deadline frees capacity without a restart', async () => {
  const adapter = new FakeCcRuntimeAdapter([{ type: 'event', value: { type: 'system', subtype: 'init', session_id: 'fictional-session' } }, { type: 'delay', ms: 60000 }, { type: 'exit', code: 0 }]);
  const socket = await start(adapter);
  await new Promise<void>((resolve, reject) => {
    const req = http.request({ socketPath: socket, path: '/v1/generate', method: 'POST', headers: { authorization: `Bearer ${token}` } }, res => {
      res.once('data', () => { res.destroy(); req.destroy(); resolve(); });
    });
    req.on('error', reject); req.end(JSON.stringify({ ...body, params: { ...body.params, generation_timeout_ms: 1000 } }));
  });
  expect(JSON.parse((await call(socket, '/healthz')).body).active_runs).toBe(1);
  await vi.waitFor(async () => expect(JSON.parse((await call(socket, '/healthz')).body).active_runs).toBe(0), { timeout: 3000 });
});

it('abort does not acknowledge termination or free capacity before actual process completion', async () => {
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  const completion = done.then(() => ({ state: 'aborted' as const }));
  const abort = vi.fn();
  const socket = await start({ run: () => ({ events: { async *[Symbol.asyncIterator]() { await done; } }, completion, abort }) });
  const generating = call(socket, '/v1/generate', body);
  await vi.waitFor(async () => expect(JSON.parse((await call(socket, '/healthz')).body).active_runs).toBe(1));
  let acknowledged = false;
  const cancelling = call(socket, '/v1/abort', { generation_id: body.generation_id }).then(r => { acknowledged = true; return r; });
  await vi.waitFor(() => expect(abort).toHaveBeenCalled());
  expect(acknowledged).toBe(false);
  expect(JSON.parse((await call(socket, '/healthz')).body).active_runs).toBe(1);
  expect((await call(socket, '/v1/generate', { ...body, generation_id: '01K00000000000000000000004' })).status).toBe(503);
  finish(); await generating; await cancelling;
  expect(JSON.parse((await call(socket, '/healthz')).body).active_runs).toBe(0);
});

it('reports worker capacity rejection as provider_overloaded instead of external_runtime_error', async () => {
  const runtime = new ExternalRuntimeChatRuntime({ baseUrl: 'http://fixture.invalid', serviceToken: token, fetchImpl: async () => Response.json({ error: { code: 'provider_overloaded', message: 'worker process limit reached' } }, { status: 503 }) });
  const req: NormalizedGenerateRequest = { requestId: 'fixture', generationId: body.generation_id, conversationId: body.conversation_id, agentId: body.agent_id, model: 'fixture', messages: [], params: {} };
  const result = await runtime.stream(req, { sink: async () => undefined });
  expect(result.status).toBe('error'); expect(result.error?.code).toBe('provider_overloaded');
});
