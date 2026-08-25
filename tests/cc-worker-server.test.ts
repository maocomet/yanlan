import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CcWorkerServer, FakeCcRuntimeAdapter, selectCcPromptMessages } from '../src/cc-worker/index.js';

const servers: CcWorkerServer[] = [];
afterEach(async () => { for (const server of servers.splice(0)) await server.close(); });

function localSocket(name: string): string {
  return process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : join(tmpdir(), `${name}.sock`);
}

function request(socketPath: string, path: string, method = 'GET', body?: unknown, authorized = true): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({
      socketPath, path, method,
      headers: {
        ...(authorized ? { Authorization: 'Bearer local-service-token-123' } : {}),
        ...(payload === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }),
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.once('error', reject);
    req.end(payload);
  });
}

describe('CC Worker local IPC server', () => {
  it('sends full Yanlan context only for new sessions and appends triggers on resume/fork', () => {
    const messages = [
      { content: 'old', is_trigger: false }, { content: 'memory', is_trigger: true }, { content: 'new', is_trigger: true },
    ];
    expect(selectCcPromptMessages(messages, { mode: 'new' }).map((m) => m.content)).toEqual(['old', 'memory', 'new']);
    expect(selectCcPromptMessages(messages, { mode: 'resume', sessionId: 's1' }).map((m) => m.content)).toEqual(['memory', 'new']);
    expect(selectCcPromptMessages(messages, { mode: 'fork', sessionId: 's1' }).map((m) => m.content)).toEqual(['memory', 'new']);
  });

  it('health/ready inspect only local state and never invoke a model process', async () => {
    const adapter = new FakeCcRuntimeAdapter([]);
    const server = new CcWorkerServer({ adapter, serviceToken: 'local-service-token-123', version: 'test', dependencyReady: async () => true });
    servers.push(server);
    const socket = localSocket(`yanlan-health-${process.pid}-${Date.now()}`);
    await server.listen(socket);
    expect(typeof server.server.address()).toBe('string');
    expect((await request(socket, '/healthz', 'GET', undefined, false)).status).toBe(200);
    expect((await request(socket, '/readyz', 'GET', undefined, false)).status).toBe(200);
    expect(adapter.requests).toEqual([]);
  });

  it('requires service auth, captures init session, falls back to result text, and locks a conversation', async () => {
    const adapter = new FakeCcRuntimeAdapter([
      { type: 'event', value: { type: 'system', subtype: 'init', session_id: 'session-42' } },
      { type: 'delay', ms: 100 },
      { type: 'event', value: { type: 'result', result: 'final answer' } },
      { type: 'exit', code: 0 },
    ]);
    const server = new CcWorkerServer({ adapter, serviceToken: 'local-service-token-123', version: 'test', dependencyReady: async () => true, maxActiveProcesses: 2 });
    servers.push(server);
    const socket = localSocket(`yanlan-generate-${process.pid}-${Date.now()}`);
    await server.listen(socket);
    expect((await request(socket, '/v1/usage', 'GET', undefined, false)).status).toBe(401);
    const body = {
      generation_id: 'g1', conversation_id: 'c1', agent_id: 'a1', model: 'sonnet', system_prompt: 'persona',
      messages: [{ role: 'user', content: 'hello', message_id: 'm1' }], params: { cc_session: { mode: 'new' } }, stream: true,
    };
    const first = request(socket, '/v1/generate', 'POST', body);
    await vi.waitFor(() => expect(adapter.requests).toHaveLength(1));
    const locked = await request(socket, '/v1/generate', 'POST', { ...body, generation_id: 'g2' });
    expect(locked.status).toBe(409);
    const response = await first;
    expect(response.status).toBe(200);
    expect(response.body).toContain('"cc_session_id":"session-42"');
    expect(response.body).toContain('event: message.completed');
    expect(response.body).toContain('final answer');
  });
});
