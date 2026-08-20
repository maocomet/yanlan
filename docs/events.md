# 檐岚 Yanlan Backend v0.1 · Event Schema（SSE 事件协议）

以 `src/events/types.ts` + `src/sse/routes.ts` + `src/sse/live-bus.ts` 为源。配套文档：[API 文档](api.md)、[故障排查](troubleshooting.md)。

## 事件总览

每 Generation 通过 SSE 端点在**同一连接**上按 `seq`（per-Generation 单调递增整数）顺序发送业务事件；`seq` 即 SSE 帧的 `id:`。共 **9 种业务事件 + 1 种 `ping` 心跳**（`ping` 非业务事件、不落库、无 `id:`）。

| 事件 | 含义 | 是否落库 |
|---|---|---|
| `generation.started` | Generation 开始 | 是 |
| `message.started` | assistant 消息开始（气泡创建） | 是 |
| `text.delta` | 流式文本增量 | 是 |
| `message.completed` | assistant 消息完成 | 是 |
| `tool.started` | 工具调用开始 | 是 |
| `tool.completed` | 工具调用完成 | 是 |
| `generation.completed` | Generation 正常完成（**终态**） | 是 |
| `generation.aborted` | Generation 用户中止（**终态**） | 是 |
| `generation.error` | Generation 失败（**终态**） | 是 |
| `ping` | 心跳（无 `id:`，不推进 Last-Event-ID） | 否 |

### 三终态语义

唯一终态事件为 `generation.completed`（正常完成）/ `generation.aborted`（用户中止）/ `generation.error`（失败）。**同一 Generation 只会发出其中恰好一个**（DB terminal CAS 裁决；abort vs complete/failed 竞态由「谁先 active → terminal 谁赢」保证）。客户端收到任一终态事件即可关闭连接 / 停止重试。

### 典型完成序列

```
generation.started → message.started → text.delta* → message.completed → generation.completed
（含工具：tool.started → tool.completed 出现在 message.started 之后 / message.completed 之前）
```

## SSE 帧格式

```
id: <seq>            ← 业务事件恒有；ping 无此行
event: <type>
data: <payload-json>

```

- `GET /api/v1/generations/:generation_id/stream`（200 `text/event-stream`，`Cache-Control: no-cache`）
- **续接**：`Last-Event-ID: <seq>` 头优先，其次 `?after_seq=<seq>`——从 `seq > afterSeq` 重放。
- **已终态** → 重放补发后关闭（若终态事件缺失，防御性**合成**补发，`message_ids` 空）。
- **进行中** → 先订阅 live bus → DB 重放 `afterSeq < seq <= Hdb`（Hdb = DB persisted max seq）→ 之后消费 live（按 `seq` 去重；seq gap → DB catch-up 补缺失区间；空闲回查 DB 兜底防「已 commit 未 publish」丢终态）。
- **客户端断开**（channel close）→ 生成继续执行并落库，**不 abort**（8-6 硬编码 continue）。

## 业务事件 payload

### `generation.started`
```ts
{ generation_id: string; agent_id?: string | null; conversation_id: string;
  runtime_type?: string | null; provider?: string | null; model?: string | null;
  started_at: string /* ISO 8601 */ }
```

### `message.started`
```ts
{ generation_id: string; message_id: string; seq_in_generation: number }
```

### `text.delta`
```ts
{ generation_id: string; message_id: string; delta: string }
```

### `message.completed`
```ts
{ generation_id: string; message_id: string; role: 'assistant'; content: string; seq: number }
```

### `tool.started`
```ts
{ generation_id: string; tool_call_id: string; tool_name: string;
  arguments?: unknown;
  tool_kind?: string;      // 6.1：builtin | mcp | external（缺省 builtin）
  mcp_server_id?: string;  // 6.1：仅 mcp 工具
  idempotency_key?: string // 6.1：同代幂等键
}
```

### `tool.completed`
```ts
{ generation_id: string; tool_call_id: string; tool_name: string;
  status: string; result?: unknown; error?: unknown }
```

### `generation.completed`（终态）
```ts
{ generation_id: string; status: 'completed'; message_ids: string[]; usage?: unknown; finished_at: string }
```

### `generation.aborted`（终态）
```ts
{ generation_id: string; status: 'aborted'; finished_at: string }
```

### `generation.error`（终态）
```ts
{ generation_id: string; status: 'failed';
  error: { code: string; message?: string;
           user_message?: string;      // 8.1（8-4）：本地化用户提示
           technical_details?: unknown // 8.1（8-4）：脱敏调试细节，Secret 零泄漏
         };
  finished_at: string }
```

### `ping`
```ts
{ t: number }  // 毫秒时间戳；无 id:，不推进 Last-Event-ID
```

## seq 语义

- `seq` 为每-Generation **单调递增**整数（1,2,3,…），作为 SSE `id:`。
- `generation_event` 表持久化全部业务事件（`generation_id, seq, event_type, payload`），**DB 是事件真源**；live bus 只是实时通知层（5.4 Review 语义）。
- 客户端断线重连：用 `Last-Event-ID`（或 `?after_seq`）续接，缺失区间按 `seq` 补齐；重放帧与 live 帧按 `seq` 去重，不重不漏。
- `ping` 不占 `seq`、不进 `generation_event`。
