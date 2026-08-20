/**
 * 6.0 大 tool result 摘要原语专项测试（6-8 / §13 #6）：字段裁剪 + 长度截断（默认 8KB）。
 *
 * 覆盖：
 *  A. 小结果 → 原样透传（truncated:false，字节数相等）
 *  B. 超阈值单字符串字段 → 按 maxStringBytes 字节安全截断，摘要序列化 ≤ maxBytes
 *  C. 超 maxItems 数组 → 截尾 + [TRUNCATED_ITEMS] 标记
 *  D. 字段裁剪后仍超限 → 退化为序列化字符串整体字节截断
 *  E. 不可 JSON 序列化（undefined/function）→ 归一化为 null + truncated:true
 *  F. 超深嵌套 → 深度占位符
 *  G. 多字节字符不被切断（截断后仍是合法 UTF-8）
 *  H. 默认阈值 = 8KB（人工确认 TOOL_RESULT_MAX_BYTES）
 *
 * 纯本地。
 */
import { describe, expect, it } from 'vitest';
import { summarizeToolResult, TOOL_RESULT_MAX_BYTES } from '../src/tools/index.js';

const bytes = (s: string): number => Buffer.byteLength(s, 'utf8');

describe('6.0 · summarizeToolResult', () => {
  it('A. 小结果 → 原样透传，truncated:false', () => {
    const result = { query: '猫', results: [{ title: 'a', url: 'https://x' }] };
    const out = summarizeToolResult(result);
    expect(out.truncated).toBe(false);
    expect(out.value).toEqual(result);
    expect(out.originalBytes).toBe(bytes(JSON.stringify(result)));
    expect(out.normalizedBytes).toBe(out.originalBytes);
  });

  it('B. 超阈值单字符串字段 → 字节安全截断，摘要序列化 ≤ maxBytes', () => {
    const result = { note: 'x'.repeat(5000), keep: 1 };
    const out = summarizeToolResult(result, { maxBytes: 2048, maxStringBytes: 500 });
    expect(out.truncated).toBe(true);
    expect(bytes(JSON.stringify(out.value))).toBeLessThanOrEqual(2048);
    expect((out.value as { keep: number }).keep).toBe(1);
    const note = (out.value as { note: string }).note;
    expect(bytes(note)).toBeLessThanOrEqual(500);
    expect(note.length).toBeLessThan(5000);
  });

  it('C. 超 maxItems 数组 → 截尾 + [TRUNCATED_ITEMS] 标记', () => {
    // 原始序列化必须超过 maxBytes 才会触发裁剪（100 项 ≈800B > 600B）
    const result = { items: Array.from({ length: 100 }, (_, i) => `item-${i}`) };
    const out = summarizeToolResult(result, { maxBytes: 600, maxItems: 5, maxStringBytes: 1000 });
    const items = (out.value as { items: unknown[] }).items;
    expect(items.length).toBe(6); // 5 保留 + 1 标记
    expect(items[items.length - 1]).toBe('[TRUNCATED_ITEMS]');
    expect(items[0]).toBe('item-0');
  });

  it('D. 字段裁剪后仍超限 → 退化为序列化字符串整体字节截断', () => {
    // 大量唯一键对象：prune 不削减键，裁剪后仍超 → 字符串兜底
    const result: Record<string, string> = {};
    for (let i = 0; i < 5000; i += 1) result[`k${i}`] = `v${i}`;
    const out = summarizeToolResult(result, { maxBytes: 1024, maxStringBytes: 100, maxItems: 100 });
    expect(out.truncated).toBe(true);
    expect(typeof out.value).toBe('string');
    expect(bytes(out.value as string)).toBeLessThanOrEqual(1024);
  });

  it('E. 顶层不可 JSON 序列化（undefined / function）→ 归一化为 null + truncated:true', () => {
    expect(summarizeToolResult(undefined).value).toBeNull();
    expect(summarizeToolResult(() => 1).value).toBeNull();
    // 嵌套函数按 JSON 语义静默丢弃（序列化为 {}，合法且小 → 不标记 truncated）；
    // passthrough 返回原始对象，JSON 序列化形态才是持久化承诺的 JSON-safe 表示
    expect(JSON.stringify(summarizeToolResult({ fn: () => 1 }).value)).toBe('{}');
    expect(summarizeToolResult({ fn: () => 1 }).truncated).toBe(false);
  });

  it('F. 超深嵌套 → 深度占位符', () => {
    // 深结构 + 大字符串：prune 同时触发深度占位与字符串截断
    const deep = { a: { b: { c: { d: { e: { f: { g: 'x'.repeat(3000) } } } } } } };
    const out = summarizeToolResult(deep, { maxBytes: 1024, maxStringBytes: 100, maxItems: 3 });
    expect(out.truncated).toBe(true);
    expect(JSON.stringify(out.value)).toContain('[TRUNCATED]');
  });

  it('G. 多字节字符不被切断（截断后仍是合法 UTF-8）', () => {
    const unicode = '檐'.repeat(2000); // 每个 3 字节
    const result = { title: unicode };
    const out = summarizeToolResult(result, { maxBytes: 1200, maxStringBytes: 1000 });
    expect(out.truncated).toBe(true);
    const title = (out.value as { title: string }).title;
    expect(bytes(title)).toBeLessThanOrEqual(1000);
    // 不产生替换符 / 半字符（檐 3 字节，截断在完整字符边界）
    expect(title).not.toContain('�');
    expect([...title].every((ch) => ch === '檐')).toBe(true);
  });

  it('H. 默认阈值 = 8KB（人工确认 TOOL_RESULT_MAX_BYTES）', () => {
    expect(TOOL_RESULT_MAX_BYTES).toBe(8 * 1024);
    const big = { data: 'y'.repeat(TOOL_RESULT_MAX_BYTES + 100) };
    const out = summarizeToolResult(big, { maxStringBytes: TOOL_RESULT_MAX_BYTES + 1000 });
    expect(out.normalizedBytes).toBeLessThanOrEqual(TOOL_RESULT_MAX_BYTES);
    expect(out.truncated).toBe(true);
  });
});
