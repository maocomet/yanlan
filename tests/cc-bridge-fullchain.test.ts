import { describe, expect, it, vi } from 'vitest';
import { classifyCcEvent, mapCcProtocolEvent } from '../src/cc-worker/index.js';
import { AvatarToolApprovalService, BridgeGenerationRegistry, McpStdioBridge, PrivateToolRuntimeService } from '../src/mcp-bridge/index.js';
import { ToolRegistry, UnifiedToolExecutor } from '../src/tools/index.js';

const G = '01K00000000000000000000301';
const A = '01K00000000000000000000302';
const U = '01K00000000000000000000303';

describe('CC → stdio Bridge → UnifiedToolExecutor fake full chain', () => {
  it('uses one execution fact source and resumes assistant output after the tool result', async () => {
    const trace: string[] = [];
    const toolRegistry = new ToolRegistry();
    const handler = vi.fn(async () => { trace.push('executor'); return { status: 'completed' as const, result: { memories: ['safe'] } }; });
    toolRegistry.registerMCP('breath_search', 'ob-fixture', handler);
    const registry = new BridgeGenerationRegistry();
    registry.register({
      generationId: G, agentId: A,
      tools: [{ name: 'breath_search', read_only_hint: true, tool_kind: 'mcp', mcp_server_id: 'ob-fixture', parameters: { type: 'object' } }],
      executor: new UnifiedToolExecutor({ registry: toolRegistry }), signal: new AbortController().signal,
      sink: async (type) => { trace.push(type); },
    });
    const service = new PrivateToolRuntimeService({ registry, audit: () => { trace.push('audit'); } });
    const bridge = new McpStdioBridge({
      list: async () => service.list(G, A),
      call: (id, name, args, signal) => service.call({ generationId: G, agentId: A, externalToolCallId: id, toolName: name, arguments: args, signal }),
    });
    await bridge.dispatch({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    await bridge.dispatch({ jsonrpc: '2.0', method: 'notifications/initialized' });

    const ccToolUse = classifyCcEvent({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'breath_search', input: { query: '檐岚' } }] } });
    expect(ccToolUse).toMatchObject({ name: 'assistant.tool_use' });
    trace.push('cc.tool_use');
    const response = await bridge.dispatch({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'breath_search', arguments: { query: '檐岚' } } });
    expect(response).toMatchObject({ result: { content: [{ type: 'text', text: '{"memories":["safe"]}' }] } });
    trace.push('cc.tool_result');
    const delta = mapCcProtocolEvent(classifyCcEvent({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'final answer' } } }));
    trace.push('assistant.delta');
    const final = mapCcProtocolEvent(classifyCcEvent({ type: 'result', subtype: 'success', result: 'final answer' }));
    trace.push('completed');

    expect(delta).toEqual([{ type: 'text.delta', delta: 'final answer' }]);
    expect(final).toEqual([{ type: 'result', content: 'final answer' }]);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(trace).toEqual(['cc.tool_use', 'tool.started', 'executor', 'tool.completed', 'audit', 'cc.tool_result', 'assistant.delta', 'completed']);
  });

  it('holds the CC stdio set_my_avatar call until one narrow approval, then executes once', async () => {
    const trace: string[] = [];
    const toolRegistry = new ToolRegistry();
    const handler = vi.fn(async () => ({ status: 'completed' as const, result: { avatar_asset_id: 'asset_1' } }));
    toolRegistry.registerBuiltin('set_my_avatar', handler);
    const registry = new BridgeGenerationRegistry();
    registry.register({
      generationId: G, agentId: A,
      tools: [{ name: 'set_my_avatar', read_only_hint: false, tool_kind: 'builtin', parameters: { type: 'object' } }],
      executor: new UnifiedToolExecutor({ registry: toolRegistry }), signal: new AbortController().signal,
      sink: async (type) => { trace.push(type); },
    });
    const approvals = new AvatarToolApprovalService({
      registry, ttlMs: 5_000, getPrimaryUserId: async () => U,
      findAvatar: async (id) => ({ id, originalName: 'cat.png', status: 'active' }),
      audit: async (record) => { trace.push(`approval.${record.action}`); },
    });
    const service = new PrivateToolRuntimeService({ registry, approvals });
    const bridge = new McpStdioBridge({
      list: async () => service.list(G, A),
      call: (id, name, args, signal) => service.call({ generationId: G, agentId: A, externalToolCallId: id, toolName: name, arguments: args, signal }),
    });
    await bridge.dispatch({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    await bridge.dispatch({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const pending = bridge.dispatch({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'set_my_avatar', arguments: { avatar_asset_id: 'asset_1' } } });
    await vi.waitFor(() => expect(approvals.listPending(U)).toHaveLength(1));
    expect(handler).not.toHaveBeenCalled();
    await approvals.decide(U, approvals.listPending(U)[0]!.id, 'allow_once');
    await expect(pending).resolves.toMatchObject({ result: { content: [{ type: 'text', text: '{"avatar_asset_id":"asset_1"}' }] } });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(trace).toEqual(['approval.requested', 'tool.approval_required', 'approval.approved', 'tool.started', 'tool.completed', 'approval.executed']);
  });
});
