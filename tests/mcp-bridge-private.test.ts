import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BridgeGenerationRegistry, PrivateToolRuntimeClient, PrivateToolRuntimeClientError, PrivateToolRuntimeServer, PrivateToolRuntimeService } from '../src/mcp-bridge/index.js';

const G = '01K00000000000000000000201';
const A = '01K00000000000000000000202';
const TOKEN = 'fake-private-token-123';
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of closers.splice(0)) await close(); });
function socket(name: string): string { return process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : join(tmpdir(), `${name}.sock`); }

describe('private Tool Runtime Unix-socket transport (fake local only)', () => {
  it('serves authenticated empty tools/list and never returns service configuration', async () => {
    const registry = new BridgeGenerationRegistry();
    registry.register({ generationId: G, agentId: A, tools: [], executor: { execute: async () => ({ status: 'failed' }) }, sink: async () => undefined, signal: new AbortController().signal });
    const server = new PrivateToolRuntimeServer({ serviceToken: TOKEN, service: new PrivateToolRuntimeService({ registry }), chmodSocket: () => undefined });
    const path = socket(`yanlan-private-${process.pid}-${Date.now()}`);
    await server.listen(path);
    closers.push(() => server.close());
    const client = new PrivateToolRuntimeClient({ socketPath: path, serviceToken: TOKEN, generationId: G, agentId: A });
    await expect(client.list()).resolves.toEqual([]);
    await expect(new PrivateToolRuntimeClient({ socketPath: path, serviceToken: 'wrong-token-value-123', generationId: G, agentId: A }).list())
      .rejects.toMatchObject({ code: 'authentication_error', status: 401 });
  });

  it.each([401, 403, 404, 409, 429, 500])('normalizes Backend HTTP %s without leaking its bearer token', async (status) => {
    const path = socket(`yanlan-status-${status}-${process.pid}-${Date.now()}`);
    const server = http.createServer((_req, res) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: `status_${status}`, message: 'safe failure' } }));
    });
    await new Promise<void>((resolve) => server.listen(path, resolve));
    closers.push(() => new Promise<void>((resolve, reject) => server.close((error) => error === undefined ? resolve() : reject(error))));
    const client = new PrivateToolRuntimeClient({ socketPath: path, serviceToken: TOKEN, generationId: G, agentId: A });
    let captured: unknown;
    try { await client.list(); } catch (error) { captured = error; }
    expect(captured).toBeInstanceOf(PrivateToolRuntimeClientError);
    expect(captured).toMatchObject({ code: `status_${status}`, status });
    expect(JSON.stringify(captured)).not.toContain(TOKEN);
  });

  it('fails promptly when the Unix socket is unavailable', async () => {
    const client = new PrivateToolRuntimeClient({ socketPath: socket(`missing-${process.pid}-${Date.now()}`), serviceToken: TOKEN, generationId: G, agentId: A, timeoutMs: 20 });
    await expect(client.list()).rejects.toMatchObject({ code: 'backend_unavailable' });
  });

  it('rejects malformed and oversized private JSON without hanging', async () => {
    const registry = new BridgeGenerationRegistry();
    const server = new PrivateToolRuntimeServer({ serviceToken: TOKEN, service: new PrivateToolRuntimeService({ registry }), maxRequestBytes: 64, chmodSocket: () => undefined });
    const path = socket(`yanlan-private-bad-${process.pid}-${Date.now()}`);
    await server.listen(path);
    closers.push(() => server.close());
    const send = (body: string): Promise<{ status: number; body: string }> => new Promise((resolve, reject) => {
      const req = http.request({ socketPath: path, path: '/v1/tools/list', method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Length': Buffer.byteLength(body) } }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('error', reject);
      req.end(body);
    });
    await expect(send('{bad')).resolves.toMatchObject({ status: 400 });
    await expect(send('x'.repeat(100))).resolves.toMatchObject({ status: 413 });
  });
});
