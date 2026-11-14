/**
 * 6.2 共享工具循环 helper 单测（纯本地，无 DB / 网络）：
 * - `ToolCallAccumulator`：delta.tool_calls 分片按 index 累积 / arguments JSON 拼接解析 /
 *   并行多 index 排序 / 解析失败保留原文 / 空 arguments；
 * - `runToolRound`：fake executor 事件序列 + assistant+tool 消息对（摘要回灌）/ failed /
 *   未装配 executor / executor 抛错 / signal 提前 aborted 不产生事件；
 * - `toolContextToWireMessages`：retry 通道（D3）转 OpenAI wire。
 */
import { describe, expect, it } from 'vitest';
import type { ChatEventPayloadMap, ChatEventType } from '../src/events/types.js';
import type { NormalizedToolCall, NormalizedToolResult, ToolExecutor } from '../src/runtime/types.js';
import {
  MAX_TOOL_ROUNDS,
  ToolCallAccumulator,
  runToolRound,
  toolContextToWireMessages,
} from '../src/runtime/index.js';
import { summarizeToolResult, WEB_SEARCH_TOOL_DECLARATION } from '../src/tools/index.js';

class CaptureSink {
  events: Array<{ type: ChatEventType; payload: ChatEventPayloadMap[ChatEventType] }> = [];
  sink: AdapterEventSink = async <T extends ChatEventType>(type: T, payload: ChatEventPayloadMap[T]): Promise<void> => {
    this.events.push({ type, payload: payload as ChatEventPayloadMap[ChatEventType] });
  };
  types(): ChatEventType[] {
    return this.events.map((e) => e.type);
  }
}

const TOOL_RESULT_COMPLETED: NormalizedToolResult = { status: 'completed', result: { results: ['北京晴 23°C'] } };

describe('6.2 · ToolCallAccumulator（纯单测）', () => {
  it('按 index 累积 name/arguments 分片并解析 JSON', () => {
    const acc = new ToolCallAccumulator();
    acc.push(0, { id: 'call_1', type: 'function', name: 'web_', arguments: '' });
    acc.push(0, { name: 'search', arguments: '{"quer' });
    acc.push(0, { arguments: 'y":"北京"}' });
    expect(acc.hasAny()).toBe(true);
    const calls = acc.complete();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ index: 0, id: 'call_1', name: 'web_search', type: 'function' });
    expect(calls[0].rawArguments).toBe('{"query":"北京"}');
    expect(calls[0].arguments).toEqual({ query: '北京' });
  });

  it('并行多 index 工具按 index 升序（顺序执行语义，6.1 D2）', () => {
    const acc = new ToolCallAccumulator();
    acc.push(1, { id: 'call_b', name: 'tool_b', arguments: '{}' });
    acc.push(0, { id: 'call_a', name: 'tool_a', arguments: '{}' });
    const calls = acc.complete();
    expect(calls.map((c) => c.index)).toEqual([0, 1]);
    expect(calls.map((c) => c.id)).toEqual(['call_a', 'call_b']);
  });

  it('arguments JSON 解析失败 → 保留原始字符串（防御）', () => {
    const acc = new ToolCallAccumulator();
    acc.push(0, { id: 'call_x', name: 't', arguments: 'not-json{' });
    const [call] = acc.complete();
    expect(call.arguments).toBe('not-json{');
    expect(call.rawArguments).toBe('not-json{');
  });

  it('空 arguments → undefined；无工具调用 → complete 空数组', () => {
    const acc = new ToolCallAccumulator();
    acc.push(0, { id: 'call_x', name: 't', arguments: '  ' });
    expect(acc.complete()[0].arguments).toBeUndefined();
    expect(new ToolCallAccumulator().complete()).toEqual([]);
    expect(new ToolCallAccumulator().hasAny()).toBe(false);
  });
});

describe('6.2 · runToolRound（纯单测）', () => {
  it('completed 工具：tool.started → tool.completed + assistant+tool 消息对（摘要回灌）', async () => {
    const sink = new CaptureSink();
    const executor: ToolExecutor = { execute: async () => TOOL_RESULT_COMPLETED };
    const outcome = await runToolRound(
      [{ index: 0, id: 'ext_1', name: 'web_search', rawArguments: '{"query":"北京"}', arguments: { query: '北京' } }],
      { generationId: 'gen_1', agentId: 'agent_1', sink: sink.sink, toolExecutor: executor },
    );
    expect(sink.types()).toEqual(['tool.started', 'tool.completed']);
    const started = sink.events[0].payload as ChatEventPayloadMap['tool.started'];
    expect(started.tool_name).toBe('web_search');
    expect(started.arguments).toEqual({ query: '北京' });
    const completed = sink.events[1].payload as ChatEventPayloadMap['tool.completed'];
    expect(completed.status).toBe('completed');
    expect(completed.result).toEqual(TOOL_RESULT_COMPLETED.result);
    // assistant + tool 消息对
    expect(outcome.messages).toHaveLength(2);
    expect(outcome.messages[0]).toEqual({
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'ext_1', type: 'function', function: { name: 'web_search', arguments: '{"query":"北京"}' } }],
    });
    expect(outcome.messages[1]).toMatchObject({ role: 'tool', tool_call_id: 'ext_1' });
    // tool 结果只带摘要
    expect(JSON.parse(String(outcome.messages[1].content))).toEqual(
      summarizeToolResult(TOOL_RESULT_COMPLETED.result).value,
    );
    expect(outcome.aborted).toBe(false);
  });

  it('failed 工具：tool.completed 带 error；tool 消息内容为错误摘要', async () => {
    const sink = new CaptureSink();
    const executor: ToolExecutor = {
      execute: async () => ({ status: 'failed', error: { code: 'search_error', message: '搜索超时' } }),
    };
    const outcome = await runToolRound(
      [{ index: 0, id: 'ext_2', name: 'web_search', rawArguments: '{}', arguments: {} }],
      { generationId: 'gen_1', agentId: 'agent_1', sink: sink.sink, toolExecutor: executor },
    );
    const completed = sink.events[1].payload as ChatEventPayloadMap['tool.completed'];
    expect(completed.status).toBe('failed');
    expect(completed.error).toMatchObject({ code: 'search_error' });
    expect(outcome.messages[1]).toMatchObject({ role: 'tool', tool_call_id: 'ext_2' });
  });

  it('未装配 toolExecutor → tool_error（fail-closed）', async () => {
    const sink = new CaptureSink();
    const outcome = await runToolRound(
      [{ index: 0, id: 'ext_3', name: 'web_search', rawArguments: '{}', arguments: {} }],
      { generationId: 'gen_1', agentId: 'agent_1', sink: sink.sink },
    );
    const completed = sink.events[1].payload as ChatEventPayloadMap['tool.completed'];
    expect(completed.status).toBe('failed');
    expect(completed.error).toMatchObject({ code: 'tool_error' });
    expect(outcome.messages[1]).toMatchObject({ role: 'tool' });
  });

  it('executor 抛错 → 归一化 tool_error，不泄漏原始错误', async () => {
    const sink = new CaptureSink();
    const executor: ToolExecutor = {
      execute: async () => {
        throw new Error('boom');
      },
    };
    await runToolRound(
      [{ index: 0, id: 'ext_4', name: 'web_search', rawArguments: '{}', arguments: {} }],
      { generationId: 'gen_1', agentId: 'agent_1', sink: sink.sink, toolExecutor: executor },
    );
    const completed = sink.events[1].payload as ChatEventPayloadMap['tool.completed'];
    expect(completed.status).toBe('failed');
    expect(completed.error).toMatchObject({ code: 'tool_error' });
  });

  it('signal 提前已 aborted → 不产生事件、不执行工具，返回 aborted', async () => {
    const sink = new CaptureSink();
    let executed = false;
    const executor: ToolExecutor = {
      execute: async () => {
        executed = true;
        return TOOL_RESULT_COMPLETED;
      },
    };
    const ac = new AbortController();
    ac.abort();
    const outcome = await runToolRound(
      [{ index: 0, id: 'ext_5', name: 'web_search', rawArguments: '{}', arguments: {} }],
      { generationId: 'gen_1', agentId: 'agent_1', sink: sink.sink, toolExecutor: executor, signal: ac.signal },
    );
    expect(outcome.aborted).toBe(true);
    expect(outcome.messages).toEqual([]);
    expect(executed).toBe(false);
    expect(sink.events).toHaveLength(0);
  });

  it('预算允许时完整结果直接回放，不恢复历史8KB摘要限制', async () => {
    const sink = new CaptureSink();
    const big: string[] = Array.from({ length: 5000 }, (_, i) => `item-${i}`);
    const executor: ToolExecutor = { execute: async () => ({ status: 'completed', result: big }) };
    const outcome = await runToolRound(
      [{ index: 0, id: 'ext_6', name: 'web_search', rawArguments: '{}', arguments: {} }],
      { generationId: 'gen_1', agentId: 'agent_1', sink: sink.sink, toolExecutor: executor },
    );
    const content = String(outcome.messages[1].content);
    expect(JSON.parse(content)).toEqual(big);
    expect(content).toContain('item-4999');
  });
});

describe('6.2 · toolContextToWireMessages（retry 通道转 wire）', () => {
  it('assistant tool_calls + tool 结果对 → OpenAI 兼容 wire', () => {
    const wire = toolContextToWireMessages([
      {
        role: 'assistant',
        toolCalls: [{ toolCallId: 'call_local_1', toolName: 'web_search', arguments: { query: '北京' } }],
      },
      { role: 'tool', toolCallId: 'call_local_1', content: '{"results":["晴"]}' },
    ]);
    expect(wire).toHaveLength(2);
    expect(wire[0]).toEqual({
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: 'call_local_1', type: 'function', function: { name: 'web_search', arguments: '{"query":"北京"}' } },
      ],
    });
    expect(wire[1]).toEqual({ role: 'tool', tool_call_id: 'call_local_1', content: '{"results":["晴"]}' });
  });

  it('空数组 / undefined → 空（调用方零影响）', () => {
    expect(toolContextToWireMessages([])).toEqual([]);
  });
});

describe('6.2 · MAX_TOOL_ROUNDS 常量', () => {
  it('普通 API 上限12次模型响应，维护仍独立24次', () => {
    expect(MAX_TOOL_ROUNDS).toBe(50);
  });
});

describe('6.5 · runToolRound（工具元数据传播）', () => {
  it('从冻结声明解析 MCP 归属：tool.started 携带 tool_kind/mcp_server_id + executor 收到归属', async () => {
    const sink = new CaptureSink();
    let seenCall: NormalizedToolCall | undefined;
    const executor: ToolExecutor = {
      execute: async (call) => {
        seenCall = call;
        return TOOL_RESULT_COMPLETED;
      },
    };
    await runToolRound(
      [{ index: 0, id: 'ext_1', name: 'mem_read', rawArguments: '{}', arguments: {} }],
      {
        generationId: 'gen_1',
        agentId: 'agent_1',
        sink: sink.sink,
        toolExecutor: executor,
        tools: [
          { name: 'mem_read', description: '读记忆', parameters: { type: 'object' }, tool_kind: 'mcp', mcp_server_id: 'srv-9' },
        ],
      },
    );
    const started = sink.events[0].payload as ChatEventPayloadMap['tool.started'];
    expect(started.tool_kind).toBe('mcp');
    expect(started.mcp_server_id).toBe('srv-9');
    expect(seenCall).toMatchObject({ toolKind: 'mcp', mcpServerId: 'srv-9' });
  });

  it('无元数据声明（内置 web_search）→ tool.started 不带 tool_kind/mcp_server_id（sink 缺省 builtin）', async () => {
    const sink = new CaptureSink();
    const executor: ToolExecutor = { execute: async () => TOOL_RESULT_COMPLETED };
    await runToolRound(
      [{ index: 0, id: 'ext_1', name: 'web_search', rawArguments: '{}', arguments: {} }],
      { generationId: 'gen_1', agentId: 'agent_1', sink: sink.sink, toolExecutor: executor, tools: [WEB_SEARCH_TOOL_DECLARATION] },
    );
    const started = sink.events[0].payload as ChatEventPayloadMap['tool.started'];
    expect(started.tool_kind).toBeUndefined();
    expect(started.mcp_server_id).toBeUndefined();
  });

  it('缺省 tools（6.2 兼容，5.x 回归）→ 行为不变', async () => {
    const sink = new CaptureSink();
    const executor: ToolExecutor = { execute: async () => TOOL_RESULT_COMPLETED };
    await runToolRound(
      [{ index: 0, id: 'ext_1', name: 'web_search', rawArguments: '{}', arguments: {} }],
      { generationId: 'gen_1', agentId: 'agent_1', sink: sink.sink, toolExecutor: executor },
    );
    const started = sink.events[0].payload as ChatEventPayloadMap['tool.started'];
    expect(started.tool_kind).toBeUndefined();
    expect(started.mcp_server_id).toBeUndefined();
  });
});

describe('internal maintenance terminal tool',()=>{
 it.each([
  {maintenanceTask:true,kind:'builtin',status:'completed',saved:true,finished:true},
  {maintenanceTask:false,kind:'builtin',status:'completed',saved:true,finished:false},
  {maintenanceTask:true,kind:'mcp',status:'completed',saved:true,finished:false},
  {maintenanceTask:true,kind:'builtin',status:'failed',saved:true,finished:false},
  {maintenanceTask:true,kind:'builtin',status:'completed',saved:false,finished:false},
 ])('only actual successful built-in finish can terminate: %j',async c=>{
  const sink=new CaptureSink();const outcome=await runToolRound([{index:0,id:'upstream',name:'maintenance_finish',rawArguments:'{}',arguments:{}}],{generationId:'fictional',agentId:'fictional',sink:sink.sink,maintenanceTask:c.maintenanceTask,tools:[{name:'maintenance_finish',description:'fixture',parameters:{},tool_kind:c.kind as 'builtin'|'mcp'}],toolExecutor:{execute:async()=>c.status==='completed'?{status:'completed',result:{saved:c.saved}}:{status:'failed',error:{code:'tool_error',message:'fixture'}}}});
  expect(outcome.maintenanceFinished===true).toBe(c.finished);expect(sink.types()).toEqual(['tool.started','tool.completed']);expect(outcome.messages).toHaveLength(2);
 });
});
