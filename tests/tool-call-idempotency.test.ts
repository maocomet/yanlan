import { describe, expect, it, vi } from 'vitest';
import type { NormalizedToolCall, NormalizedToolResult, ToolExecContext } from '../src/runtime/types.js';
import { IdempotentToolExecutor } from '../src/tools/index.js';

/**
 * 6.1 幂等执行编排（6-6 / D2 应用层去重）：包装纯 executor，同 generation + 同
 * `idempotency_key` 已有 completed 结果 → 直接返回存储结果、**不调用内层**（不重复执行）。
 * 纯单元测试，无 DB / 网络。
 */

function call(over: Partial<NormalizedToolCall> = {}): NormalizedToolCall {
  return { toolCallId: 'tc1', externalToolCallId: 'ext1', toolName: 'search', arguments: { q: 'x' }, ...over };
}

function result(status: 'completed' | 'failed'): NormalizedToolResult {
  return status === 'completed' ? { status: 'completed', result: { ok: true } } : { status: 'failed', error: { code: 'tool_error' } };
}

/** 内层纯 executor mock：带 execute 方法的 ToolExecutor 对象。 */
function innerMock(impl: () => Promise<NormalizedToolResult>): { execute: ReturnType<typeof vi.fn> } {
  return { execute: vi.fn(impl) };
}

describe('6.1 · IdempotentToolExecutor（应用层 idempotency_key 去重）', () => {
  it('无 idempotencyKey → 不去重，内层被调用一次并返回其结果', async () => {
    const inner = innerMock(async () => result('completed'));
    const findCompleted = vi.fn(async () => undefined);
    const exec = new IdempotentToolExecutor({ inner, findCompleted, generationId: 'g1' });

    const out = await exec.execute(call({ idempotencyKey: undefined }));
    expect(out).toEqual(result('completed'));
    expect(inner.execute).toHaveBeenCalledTimes(1);
    expect(findCompleted).not.toHaveBeenCalled();
  });

  it('有 idempotencyKey 但无 completed 记录 → 内层被调用一次', async () => {
    const inner = innerMock(async () => result('completed'));
    const findCompleted = vi.fn(async () => undefined);
    const exec = new IdempotentToolExecutor({ inner, findCompleted, generationId: 'g1' });

    const out = await exec.execute(call({ idempotencyKey: 'k1' }));
    expect(out).toEqual(result('completed'));
    expect(inner.execute).toHaveBeenCalledTimes(1);
    expect(findCompleted).toHaveBeenCalledWith('g1', 'k1');
  });

  it('幂等命中 → 不调内层，返回存储结果（不重复执行）', async () => {
    const inner = innerMock(async () => {
      throw new Error('不应执行');
    });
    const findCompleted = vi.fn(async () => ({ result: { stored: true, v: 42 } }));
    const exec = new IdempotentToolExecutor({ inner, findCompleted, generationId: 'g1' });

    const out = await exec.execute(call({ idempotencyKey: 'k1' }));
    expect(out).toEqual({ status: 'completed', result: { stored: true, v: 42 } });
    expect(inner.execute).not.toHaveBeenCalled();
    expect(findCompleted).toHaveBeenCalledTimes(1);
  });

  it('generationId 绑定正确：按绑定代查 completed 记录', async () => {
    const inner = innerMock(async () => result('completed'));
    const findCompleted = vi.fn(async () => undefined);
    const exec = new IdempotentToolExecutor({ inner, findCompleted, generationId: 'gen-42' });

    await exec.execute(call({ idempotencyKey: 'k2' }), { agentId: 'ag' } as ToolExecContext);
    expect(findCompleted).toHaveBeenCalledWith('gen-42', 'k2');
  });

  it('内层异常原样透传（幂等编排不做错误归一化，纯执行边界不变）', async () => {
    const inner = innerMock(async () => result('failed'));
    const findCompleted = vi.fn(async () => undefined);
    const exec = new IdempotentToolExecutor({ inner, findCompleted, generationId: 'g1' });

    const out = await exec.execute(call({ idempotencyKey: 'k3' }));
    expect(out).toEqual(result('failed'));
    expect(inner.execute).toHaveBeenCalledTimes(1);
  });
});
