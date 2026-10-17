import { describe, expect, it, vi } from 'vitest';
import { BridgeGenerationRegistry, PrivateToolRuntimeService } from '../src/mcp-bridge/index.js';
import { ToolRegistry, UnifiedToolExecutor } from '../src/tools/index.js';
import type { ChatEventType } from '../src/events/types.js';

const G = '01K00000000000000000000101';
const A = '01K00000000000000000000102';

function harness(tools = [{ name: 'read_memory', parameters: { type: 'object' }, read_only_hint: true }]) {
  const toolRegistry = new ToolRegistry();
  const handler = vi.fn(async () => ({ status: 'completed' as const, result: { answer: 'ok' } }));
  toolRegistry.registerMCP('read_memory', 'server-1', handler);
  toolRegistry.registerMCP('write_memory', 'server-1', handler);
  const events: Array<{ type: ChatEventType; payload: unknown }> = [];
  const audits: unknown[] = [];
  const controller = new AbortController();
  const registry = new BridgeGenerationRegistry();
  registry.register({
    generationId: G, agentId: A,
    tools: tools.map((tool) => ({ ...tool, tool_kind: 'mcp' as const, mcp_server_id: 'server-1' })),
    executor: new UnifiedToolExecutor({ registry: toolRegistry }),
    sink: async (type, payload) => { events.push({ type, payload }); }, signal: controller.signal,
  });
  const service = new PrivateToolRuntimeService({ registry, audit: (record) => { audits.push(record); } });
  return { service, registry, handler, events, audits, controller };
}

describe('private Tool Runtime service (synthetic/fake)', () => {
  it('lists only the frozen declaration without internal server identity', () => {
    const { service } = harness();
    expect(service.list(G, A)).toEqual([{ name: 'read_memory', parameters: { type: 'object' }, read_only_hint: true }]);
    expect(JSON.stringify(service.list(G, A))).not.toContain('server-1');
  });

  it('executes once, persists the existing lifecycle pair, audits, and replays duplicate ids', async () => {
    const { service, handler, events, audits } = harness();
    const one = service.call({ generationId: G, agentId: A, externalToolCallId: 'mcp:7', toolName: 'read_memory', arguments: { q: 'x' } });
    const two = service.call({ generationId: G, agentId: A, externalToolCallId: 'mcp:7', toolName: 'read_memory', arguments: { q: 'x' } });
    expect(one).toBe(two);
    await expect(one).resolves.toEqual({ status: 'completed', result: { answer: 'ok' } });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(events.map((event) => event.type)).toEqual(['tool.started', 'tool.completed']);
    expect(events[0]?.payload).toMatchObject({ generation_id: G, tool_name: 'read_memory', idempotency_key: 'mcp:7' });
    expect(audits).toHaveLength(1);
  });

  it('binds an idempotency id to the canonical request fingerprint', async () => {
    const { service, handler } = harness();
    const one = service.call({ generationId: G, agentId: A, externalToolCallId: 'mcp:n:8', toolName: 'read_memory', arguments: { b: 2, a: 1 } });
    const same = service.call({ generationId: G, agentId: A, externalToolCallId: 'mcp:n:8', toolName: 'read_memory', arguments: { a: 1, b: 2 } });
    expect(one).toBe(same);
    expect(() => service.call({ generationId: G, agentId: A, externalToolCallId: 'mcp:n:8', toolName: 'read_memory', arguments: { a: 9, b: 2 } }))
      .toThrowError(expect.objectContaining({ code: 'idempotency_conflict', status: 409 }));
    expect(() => service.call({ generationId: G, agentId: A, externalToolCallId: 'mcp:n:8', toolName: 'other', arguments: { a: 1, b: 2 } }))
      .toThrowError(expect.objectContaining({ code: 'idempotency_conflict', status: 409 }));
    await expect(one).resolves.toMatchObject({ status: 'completed' });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('runs granted writes without approval but rejects unbound, conflicted, wrong-agent, deleted and aborted contexts', async () => {
    const write = harness([{ name: 'write_memory', read_only_hint: false }]);
    await expect(write.service.call({ generationId:G,agentId:A,externalToolCallId:'1',toolName:'write_memory' })).resolves.toMatchObject({status:'completed'});
    expect(write.events.some(e=>e.type==='tool.approval_required')).toBe(false);
    expect(write.handler).toHaveBeenCalledTimes(1);
    expect(() => write.service.call({ generationId: G, agentId: A, externalToolCallId: '2', toolName: 'missing' })).toThrowError(
      expect.objectContaining({ code: 'tool_not_found', status: 404 }),
    );
    expect(() => write.service.list(G, '01K00000000000000000000103')).toThrowError(expect.objectContaining({ code: 'forbidden' }));
    write.controller.abort();
    expect(() => write.service.list(G, A)).toThrowError(expect.objectContaining({ code: 'generation_aborted' }));
    write.registry.unregister(G);
    expect(() => write.service.list(G, A)).toThrowError(expect.objectContaining({ code: 'generation_not_active' }));

    const conflicted = harness([
      { name: 'read_memory', read_only_hint: true },
      { name: 'read_memory', read_only_hint: true },
    ]);
    expect(() => conflicted.service.call({ generationId: G, agentId: A, externalToolCallId: '3', toolName: 'read_memory' })).toThrowError(
      expect.objectContaining({ code: 'tool_conflict', status: 409 }),
    );
  });

  it('normalizes tool failure and abort without leaving a running lifecycle item', async () => {
    const toolRegistry = new ToolRegistry();
    toolRegistry.registerMCP('read', 's', async (_request, ctx) => new Promise((resolve) => {
      ctx.signal?.addEventListener('abort', () => resolve({ status: 'failed', error: { code: 'tool_error', message: 'aborted' } }), { once: true });
    }));
    const registry = new BridgeGenerationRegistry();
    const generationAbort = new AbortController();
    const events: ChatEventType[] = [];
    registry.register({ generationId: G, agentId: A, tools: [{ name: 'read', read_only_hint: true, tool_kind: 'mcp', mcp_server_id: 's' }],
      executor: new UnifiedToolExecutor({ registry: toolRegistry, defaultTimeoutMs: 1_000 }), signal: generationAbort.signal,
      sink: async (type) => { events.push(type); } });
    const service = new PrivateToolRuntimeService({ registry });
    const call = service.call({ generationId: G, agentId: A, externalToolCallId: 'abort-me', toolName: 'read' });
    generationAbort.abort();
    await expect(call).resolves.toMatchObject({ status: 'failed', error: { code: 'tool_error' } });
    expect(events).toEqual(['tool.started', 'tool.completed']);
  });
});
