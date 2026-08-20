/**
 * 6.0 ToolRegistry 专项测试（第六关顺序书 §6.0）：`tool_name → ToolHandler` 注册表。
 *
 * 覆盖：
 *  A. 注册 / resolve / has / list（builtin + mcp 两类，含 mcpServerId 归属）
 *  B. 未注册 tool_name → resolve undefined（不抛；由 executor 映射 tool_not_found）
 *  C. 同 name 重复注册 → 后者覆盖前者（MCP 跨服务器冲突策略留 6.5）
 *  D. list 字典序稳定输出
 *
 * 纯本地，无 DB / 网络。
 */
import { describe, expect, it } from 'vitest';
import { ToolRegistry } from '../src/tools/index.js';
import type { ToolHandler } from '../src/tools/index.js';

const okHandler: ToolHandler = async () => ({ status: 'completed', result: 'ok' });

describe('6.0 · ToolRegistry', () => {
  it('A. 注册 builtin / mcp 并正确解析（含 mcpServerId 归属）', () => {
    const registry = new ToolRegistry();
    registry.registerBuiltin('web_search', okHandler);
    registry.registerMCP('read_memory', 'server-01', okHandler);

    expect(registry.has('web_search')).toBe(true);
    const builtin = registry.resolve('web_search');
    expect(builtin?.toolName).toBe('web_search');
    expect(builtin?.kind).toBe('builtin');
    expect(builtin?.mcpServerId).toBeUndefined();

    const mcp = registry.resolve('read_memory');
    expect(mcp?.kind).toBe('mcp');
    expect(mcp?.mcpServerId).toBe('server-01');
    expect(mcp?.handler).toBe(okHandler);
  });

  it('B. 未注册 tool_name → resolve undefined（不抛错）', () => {
    const registry = new ToolRegistry();
    registry.registerBuiltin('web_search', okHandler);
    expect(registry.resolve('nope')).toBeUndefined();
    expect(registry.has('nope')).toBe(false);
  });

  it('C. 同 name 重复注册 → 后者覆盖前者', () => {
    const a: ToolHandler = async () => ({ status: 'completed', result: 'a' });
    const b: ToolHandler = async () => ({ status: 'completed', result: 'b' });
    const registry = new ToolRegistry();
    registry.registerBuiltin('dup', a);
    registry.registerMCP('dup', 'server-x', b);
    expect(registry.resolve('dup')?.handler).toBe(b);
    expect(registry.resolve('dup')?.kind).toBe('mcp');
  });

  it('D. list 按 tool_name 字典序稳定输出', () => {
    const registry = new ToolRegistry();
    registry.registerBuiltin('zeta', okHandler);
    registry.registerBuiltin('alpha', okHandler);
    registry.registerBuiltin('Mike', okHandler);
    // localeCompare 默认 collation：小写在前 → alpha < Mike < zeta
    expect(registry.list().map((t) => t.toolName)).toEqual(['alpha', 'Mike', 'zeta']);
  });
});
