/**
 * 6.0 统一 ToolExecutor 骨架专项测试（第六关顺序书 §6.0）：纯执行骨架，不写 tool_call 行。
 *
 * 覆盖：
 *  A. fake handler 成功 → completed + result 透传
 *  B. handler 抛错 → failed + tool_error（Secret 脱敏，不入错误体）
 *  C. 未注册 tool_name → tool_not_found
 *  D. 超时注入 → failed + tool_error（短 timeout，不挂起调用方）
 *  E. signal abort 注入：执行中 abort → 不挂起返回 failed；进入时已 aborted → 不调用 handler
 *  F. ctx.agentId / mcpServerId / timeoutMs 正确传递到 handler ctx
 *  G. 返回结构 = NormalizedToolResult（与 ToolResult 结构同构）
 *
 * 纯本地，无 DB / 网络。
 */
import { describe, expect, it, vi } from 'vitest';
import { ToolRegistry, UnifiedToolExecutor } from '../src/tools/index.js';
import type { NormalizedToolCall, NormalizedToolResult } from '../src/runtime/index.js';

const TOOL_CALL: NormalizedToolCall = {
  toolCallId: 'tool_01J',
  externalToolCallId: 'ext_tool_01J',
  toolName: 'echo',
  arguments: { q: 'hello' },
};

function makeExecutor(opts: { defaultTimeoutMs?: number } = {}) {
  const registry = new ToolRegistry();
  return { registry, executor: new UnifiedToolExecutor({ registry, defaultTimeoutMs: opts.defaultTimeoutMs ?? 30_000 }) };
}

describe('6.0 · UnifiedToolExecutor', () => {
  it('A. fake handler 成功 → completed + result 透传', async () => {
    const { registry, executor } = makeExecutor();
    const handler = vi.fn(async () => ({ status: 'completed' as const, result: { answer: 42 } }));
    registry.registerBuiltin('echo', handler);

    const result = await executor.execute(TOOL_CALL);
    expect(result).toEqual({ status: 'completed', result: { answer: 42 } });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0]?.[0]).toEqual({ toolName: 'echo', arguments: { q: 'hello' } });
  });

  it('B. handler 抛错 → failed + tool_error，Secret 脱敏', async () => {
    const { registry, executor } = makeExecutor();
    registry.registerBuiltin('boom', async () => {
      throw new Error('upstream rejected token "Bearer sk-live-abc123"');
    });

    const result = await executor.execute({ ...TOOL_CALL, toolName: 'boom' });
    expect(result.status).toBe('failed');
    expect(result.error?.code).toBe('tool_error');
    expect(result.error?.message).toContain('***');
    expect(JSON.stringify(result)).not.toContain('sk-live-abc123');
  });

  it('C. 未注册 tool_name → tool_not_found', async () => {
    const { executor } = makeExecutor();
    const result = await executor.execute({ ...TOOL_CALL, toolName: 'nope' });
    expect(result.status).toBe('failed');
    expect(result.error?.code).toBe('tool_not_found');
    expect(result.error?.message).toContain('nope');
  });

  it('D. 超时注入 → failed + tool_error（短 timeout，不挂起调用方）', async () => {
    const { registry, executor } = makeExecutor({ defaultTimeoutMs: 40 });
    // handler 永不 settle（非中断型）——超时后调用方必须返回，不得挂起。
    const handler = vi.fn(() => new Promise<never>(() => {}));
    registry.registerBuiltin('hang', handler);

    const startedAt = Date.now();
    const result = await executor.execute({ ...TOOL_CALL, toolName: 'hang' });
    const elapsed = Date.now() - startedAt;

    expect(result.status).toBe('failed');
    expect(result.error?.code).toBe('tool_error');
    expect(result.error?.message).toContain('timed out');
    expect(elapsed).toBeGreaterThanOrEqual(30);
    expect(elapsed).toBeLessThan(2000);
  });

  it('E1. 执行中 signal abort → 不挂起返回 failed tool_error', async () => {
    const { registry, executor } = makeExecutor();
    const handler = vi.fn(() => new Promise<never>(() => {}));
    registry.registerBuiltin('hang', handler);

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 40);
    const result = await executor.execute({ ...TOOL_CALL, toolName: 'hang' }, { signal: controller.signal });

    expect(result.status).toBe('failed');
    expect(result.error?.code).toBe('tool_error');
    expect(result.error?.message).toContain('aborted');
  });

  it('E2. 进入时已 aborted → 不调用 handler', async () => {
    const { registry, executor } = makeExecutor();
    const handler = vi.fn(async () => ({ status: 'completed' as const, result: 'ok' }));
    registry.registerBuiltin('echo', handler);

    const controller = new AbortController();
    controller.abort();
    const result = await executor.execute(TOOL_CALL, { signal: controller.signal });

    expect(result.status).toBe('failed');
    expect(result.error?.code).toBe('tool_error');
    expect(handler).not.toHaveBeenCalled();
  });

  it('F. ctx.agentId / mcpServerId / timeoutMs 正确传递到 handler ctx', async () => {
    const { registry, executor } = makeExecutor({ defaultTimeoutMs: 1234 });
    let seen: unknown;
    registry.registerMCP('read_memory', 'server-9', async (_req, ctx) => {
      seen = { agentId: ctx.agentId, mcpServerId: ctx.mcpServerId, timeoutMs: ctx.timeoutMs, toolCallId: ctx.toolCallId };
      return { status: 'completed', result: 'mem' };
    });

    const result = await executor.execute({ ...TOOL_CALL, toolName: 'read_memory' }, { agentId: 'agent_01J' });
    expect(result.status).toBe('completed');
    expect(seen).toEqual({
      agentId: 'agent_01J',
      mcpServerId: 'server-9',
      timeoutMs: 1234,
      toolCallId: 'tool_01J',
    });
  });

  it('8.0（8-3）：MCP 工具调用 ctx.agentId 贯通——执行归属身份随 executor 注入 handler ctx', async () => {
    const { registry, executor } = makeExecutor();
    let seenAgentId: string | undefined;
    registry.registerMCP('identity_probe', 'server-8', async (_req, ctx) => {
      seenAgentId = ctx.agentId;
      // 8-3：Agent 工具集即权限边界——handler 以 ctx.agentId 为准执行（缺失则 fail-closed）。
      if (ctx.agentId === undefined) {
        return { status: 'failed', error: { code: 'tool_error', message: '调用者身份缺失' } };
      }
      return { status: 'completed', result: { agent_id: ctx.agentId } };
    });

    const result = await executor.execute(
      { toolCallId: 'tc_8', externalToolCallId: 'ext_8', toolName: 'identity_probe', arguments: {}, toolKind: 'mcp', mcpServerId: 'server-8' },
      { agentId: 'agent_8' },
    );
    expect(result).toEqual({ status: 'completed', result: { agent_id: 'agent_8' } });
    expect(seenAgentId).toBe('agent_8');
  });

  it('G. 返回结构兼容 NormalizedToolResult（可直接赋值给 runtime canonical 类型）', async () => {
    const { registry, executor } = makeExecutor();
    registry.registerBuiltin('echo', async () => ({ status: 'completed' as const, result: 1 }));
    const result = await executor.execute(TOOL_CALL);
    expect(result.status).toBe('completed');
    expect(result.result).toBe(1);
    // ToolResult 结构同构 NormalizedToolResult：可直接赋值（6.2 装配 `RuntimeStreamDeps.toolExecutor`）
    const asNormalized: NormalizedToolResult = result;
    expect(asNormalized.status).toBe('completed');
  });
});

describe('6.5 · UnifiedToolExecutor（MCP 归属校验 / mcp 感知 not-found）', () => {
  it('H1. 声明为 MCP（toolKind=mcp）但 registry 未注册 → mcp_error（点 7，不暴露 tool_not_found）', async () => {
    const { executor } = makeExecutor();
    const result = await executor.execute({ ...TOOL_CALL, toolName: 'ghost_mcp', toolKind: 'mcp', mcpServerId: 's1' });
    expect(result.status).toBe('failed');
    expect(result.error?.code).toBe('mcp_error');
  });

  it('H2. 内置/未知工具未注册（无 toolKind）→ 保持 tool_not_found（5.x / 6.0 行为不变）', async () => {
    const { executor } = makeExecutor();
    const result = await executor.execute({ ...TOOL_CALL, toolName: 'nope' });
    expect(result.status).toBe('failed');
    expect(result.error?.code).toBe('tool_not_found');
  });

  it('H3. 声明归属（mcp_server_id）与 registry handler 归属不一致 → mcp_error（快照来自已停用/删除 server 时绝不执行到错误 server）', async () => {
    const { registry, executor } = makeExecutor();
    registry.registerMCP('read_memory', 'server-9', async () => ({ status: 'completed' as const, result: 'mem' }));
    const result = await executor.execute(
      { ...TOOL_CALL, toolName: 'read_memory', toolKind: 'mcp', mcpServerId: 'server-old' },
      { agentId: 'agent_01J' },
    );
    expect(result.status).toBe('failed');
    expect(result.error?.code).toBe('mcp_error');
  });

  it('H4. 归属一致 → 正常执行到目标 server', async () => {
    const { registry, executor } = makeExecutor();
    const handler = vi.fn(async () => ({ status: 'completed' as const, result: 'mem' }));
    registry.registerMCP('read_memory', 'server-9', handler);
    const result = await executor.execute(
      { ...TOOL_CALL, toolName: 'read_memory', toolKind: 'mcp', mcpServerId: 'server-9' },
      { agentId: 'agent_01J' },
    );
    expect(result).toEqual({ status: 'completed', result: 'mem' });
    expect(handler).toHaveBeenCalledTimes(1);
  });
});
