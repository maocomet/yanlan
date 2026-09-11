import { PassThrough, Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { McpStdioBridge, runMcpBridge } from '../src/mcp-bridge/index.js';

function request(id: number, method: string, params?: unknown): Record<string, unknown> {
  return { jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) };
}

describe('Yanlan MCP stdio Bridge (official MCP JSON-RPC shape, fake backend)', () => {
  it('initializes, lists frozen tools, calls a tool, and returns MCP isError for execution failures', async () => {
    const backend = {
      list: vi.fn(async () => [
        { name: 'list_avatar_gallery', description: 'read', parameters: { type: 'object' }, read_only_hint: true },
        { name: 'set_my_avatar', description: 'write', parameters: { type: 'object' }, read_only_hint: false },
      ]),
      call: vi.fn(async (_id: string, name: string) => name === 'list_avatar_gallery'
        ? { status: 'completed' as const, result: { answer: 1 } }
        : { status: 'failed' as const, error: { code: 'tool_error', message: 'failed' } }),
    };
    const bridge = new McpStdioBridge(backend);
    await expect(bridge.dispatch(request(1, 'initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'fake', version: '1' }, capabilities: {} })))
      .resolves.toMatchObject({ result: { protocolVersion: '2025-06-18', capabilities: { tools: { listChanged: false } } } });
    await expect(bridge.dispatch({ jsonrpc: '2.0', method: 'notifications/initialized' })).resolves.toBeUndefined();
    await expect(bridge.dispatch(request(2, 'tools/list'))).resolves.toMatchObject({ result: { tools: [
      { name: 'list_avatar_gallery', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
      { name: 'set_my_avatar', inputSchema: { type: 'object' }, annotations: { readOnlyHint: false } },
    ] } });
    await expect(bridge.dispatch(request(3, 'tools/call', { name: 'list_avatar_gallery', arguments: { q: 'x' } }))).resolves.toMatchObject({
      result: { content: [{ type: 'text', text: '{"answer":1}' }] },
    });
    backend.call.mockResolvedValueOnce({ status: 'failed', error: { code: 'tool_error', message: 'failed' } });
    await expect(bridge.dispatch(request(4, 'tools/call', { name: 'broken', arguments: {} }))).resolves.toMatchObject({ result: { isError: true } });
    expect(backend.call).toHaveBeenCalledWith('mcp:n:3', 'list_avatar_gallery', { q: 'x' }, expect.any(AbortSignal));
  });

  it('negotiates unsupported versions and rejects pre-init, repeated init, malformed, and unknown requests', async () => {
    const bridge = new McpStdioBridge({ list: async () => [], call: async () => ({ status: 'completed' }) });
    await expect(bridge.dispatch(request(1, 'initialize', { protocolVersion: '1900-01-01' }))).resolves.toMatchObject({ result: { protocolVersion: '2025-06-18' } });
    await expect(bridge.dispatch(request(2, 'tools/list'))).resolves.toMatchObject({ error: { code: -32002 } });
    await expect(bridge.dispatch({ jsonrpc: '1.0', id: 3, method: 'initialize' })).resolves.toMatchObject({ error: { code: -32600 } });
    await expect(bridge.dispatch(request(4, 'initialize', { protocolVersion: '2024-11-05' }))).resolves.toMatchObject({ error: { code: -32600 } });
    await bridge.dispatch({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await expect(bridge.dispatch(request(5, 'secrets/list'))).resolves.toMatchObject({ error: { code: -32601 } });
  });

  it('never responds to notifications and ignores initialized before a successful initialize', async () => {
    const bridge = new McpStdioBridge({ list: async () => [], call: async () => ({ status: 'completed' }) });
    await expect(bridge.dispatch({ jsonrpc: '2.0', method: 'notifications/unknown', params: { future: true } })).resolves.toBeUndefined();
    await expect(bridge.dispatch({ jsonrpc: '2.0', method: 'notifications/initialized' })).resolves.toBeUndefined();
    await expect(bridge.dispatch(request(1, 'tools/list'))).resolves.toMatchObject({ error: { code: -32002 } });
    await bridge.dispatch(request(2, 'initialize', { protocolVersion: '2025-06-18' }));
    await bridge.dispatch({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await expect(bridge.dispatch({ jsonrpc: '2.0', method: 'notifications/initialized' })).resolves.toBeUndefined();
    await expect(bridge.dispatch(request(3, 'tools/list'))).resolves.toMatchObject({ result: { tools: [] } });
  });

  it('processes cancellation while a tool call is pending', async () => {
    let seenSignal!: AbortSignal;
    const bridge = new McpStdioBridge({
      list: async () => [],
      call: async (_id, _name, _args, signal) => {
        seenSignal = signal!;
        return new Promise((resolve) => signal?.addEventListener('abort', () => resolve({ status: 'failed', error: { code: 'tool_error', message: 'cancelled' } }), { once: true }));
      },
    });
    await bridge.dispatch(request(1, 'initialize', { protocolVersion: '2025-06-18' }));
    await bridge.dispatch({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const pending = bridge.dispatch(request(9, 'tools/call', { name: 'slow' }));
    await vi.waitFor(() => expect(seenSignal).toBeDefined());
    await bridge.dispatch({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 9 } });
    await expect(pending).resolves.toMatchObject({ result: { isError: true } });
    expect(seenSignal.aborted).toBe(true);
  });

  it('isolates numeric and string request ids for pending calls and cancellation', async () => {
    const signals = new Map<string, AbortSignal>();
    const bridge = new McpStdioBridge({
      list: async () => [],
      call: async (id, _name, _args, signal) => {
        signals.set(id, signal!);
        return new Promise((resolve) => signal?.addEventListener('abort', () => resolve({ status: 'failed', error: { code: 'cancelled', message: id } }), { once: true }));
      },
    });
    await bridge.dispatch(request(1, 'initialize', { protocolVersion: '2025-06-18' }));
    await bridge.dispatch({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const numeric = bridge.dispatch(request(1, 'tools/call', { name: 'slow' }));
    const string = bridge.dispatch({ ...request(1, 'tools/call', { name: 'slow' }), id: '1' });
    await vi.waitFor(() => expect(signals.size).toBe(2));
    await bridge.dispatch({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } });
    await expect(numeric).resolves.toMatchObject({ id: 1, result: { isError: true } });
    expect(signals.get('mcp:s:1')?.aborted).toBe(false);
    await bridge.dispatch({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: '1' } });
    await expect(string).resolves.toMatchObject({ id: '1', result: { isError: true } });
  });

  it('keeps stdout protocol-only for malformed, oversized, and truncated lines without echoing body or Secret', async () => {
    const token = 'fake-secret-never-output';
    const input = Readable.from([
      '{bad json}\n',
      `${JSON.stringify(request(1, 'initialize', { protocolVersion: '2025-06-18', body: token }))}\n`,
      `${'x'.repeat(80)}\n`,
      '{"jsonrpc":"2.0"',
    ]);
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let out = '';
    let err = '';
    stdout.on('data', (chunk) => { out += chunk.toString(); });
    stderr.on('data', (chunk) => { err += chunk.toString(); });
    await runMcpBridge(new McpStdioBridge({ list: async () => [], call: async () => ({ status: 'completed' }) }), {
      input, output: stdout, errorOutput: stderr, maxLineBytes: 64,
    });
    expect(out.split('\n').filter(Boolean).every((line) => { try { JSON.parse(line); return true; } catch { return false; } })).toBe(true);
    expect(out).not.toContain(token);
    expect(err).not.toContain(token);
    expect(out).toContain('Parse error');
    expect(out).toContain('too large');
    expect(out).toContain('Truncated');
  });
});
