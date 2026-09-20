# 檐岚 Yanlan Frontend v0.1 · 后端接口交接文档

本文档面向负责实现前端的 AI。它以 [`api.md`](api.md)、[`events.md`](events.md) 和当前后端路由为契约来源，说明前端如何安全、完整地接入 Backend v0.1。

> 生产地址：`https://yanlan.maomao.im`。后端为单用户服务；除健康检查外，所有接口都必须携带 Bearer Token。前端不得绕过后端直接访问数据库、Provider、MCP Server、External Runtime 或头像文件目录。

## 1. 通用约定

- API 前缀：`/api/v1`；`/healthz`、`/readyz`、`/meta` 例外。
- 请求与普通响应：`application/json; charset=utf-8`。
- 时间：ISO 8601 字符串；没有值时为 `null`，不要把空字符串当作时间。
- ID：均作为不透明字符串处理，不解析、不排序、不自行生成。
- 分页：列表接口使用 `limit` + `cursor`，继续请求时原样传回 `next_cursor`；`next_cursor === null` 表示结束。
- 服务返回的 `request_id` 用于排障。前端可自行发送 `X-Request-Id`，但不得放入用户隐私或 Secret。
- 写入后以响应 DTO 为准，不要在客户端猜测服务端状态。

## 2. 认证方式

除三个健康检查端点外，每个请求都必须带：

```http
Authorization: Bearer <AUTH_TOKEN>
```

前端实现要求：

1. Token 只能从部署环境或安全运行时配置注入，不得硬编码进仓库、构建产物、URL、日志、埋点或错误上报。
2. 不要把 Token 放到 query 参数。SSE 连接也必须走支持自定义请求头的 `fetch` 流式读取方案；原生 `EventSource` 不能设置 `Authorization`，不适合本项目。
3. 收到 `401 authentication_error` 时停止自动重试，清理当前会话内的认证状态并提示重新配置。
4. 后端响应中的 `key_ref`、`auth_token_ref` 只是脱敏引用，不能当作可用密钥。

## 3. 错误处理规范

所有非成功响应使用统一信封：

```ts
interface ApiErrorEnvelope {
  error: {
    code: string;
    message: string;
    user_message?: string;
    technical_details?: unknown;
    request_id: string;
    retry_after_seconds?: number;
  };
}
```

显示与记录规则：

- 用户提示优先使用 `user_message`，没有时再使用按 `code` 映射的本地文案；不要直接展示 `technical_details`。
- 调试日志只记录 `code`、HTTP 状态、`request_id` 和脱敏上下文；禁止记录 Authorization、API Key、Token、完整请求体或 Secret 字段。
- 网络中断与 HTTP 错误要区分。响应不是 JSON 时使用通用网络错误，并保留 HTTP 状态。
- `400 validation_error`：标记具体表单字段；`401`：停止重试；`404`：刷新对应资源列表；`409`：按业务码处理；`422`：提示缩短上下文；`429`：按 `retry_after_seconds` 延迟；`5xx`：允许有限次数指数退避，不能无限重试写操作。
- `Idempotency-Key` 冲突是 `409 conflict`，不要换 body 后继续复用旧 key。

| code | HTTP | 前端行为 |
|---|---:|---|
| `validation_error` | 400 | 展示字段/输入错误 |
| `payload_too_large` | 413 | 提示缩小头像或请求体 |
| `authentication_error` | 401 | 停止请求并要求重新认证 |
| `forbidden` | 403 | 隐藏无权限动作并提示 |
| `not_found` | 404 | 清除失效详情并刷新列表 |
| `conflict` | 409 | 展示冲突原因，勿盲目重试 |
| `invalid_state` | 409 | 将软删会话切换为只读 |
| `edit_window_expired` | 409 | 关闭编辑态，保留原消息 |
| `avatar_in_use` | 409 | 禁止删除当前正在使用的头像 |
| `generation_in_progress` | 409 | 复用/打开现有生成状态，禁止并发新建 |
| `context_budget_exceeded` | 422 | 提示减少上下文或消息 |
| `rate_limit` | 429 | 按服务端秒数退避 |
| `provider_error` / `stream_interrupted` | 502 | 保留已落库内容，提供重试入口 |
| `provider_overloaded` | 503 | 稍后重试 |
| `timeout` | 504 | 提示超时并允许重试 |
| `mcp_error` / `tool_error` / `search_error` | 502 | 展示工具失败，不伪装为生成成功 |
| `external_runtime_error` | 502 | 提示外部运行时不可达 |
| `database_error` / `internal_error` | 500 | 通用服务错误 + `request_id` |
| `provider_unconfigured` | 500 | 引导完成运行时/Provider 配置 |

## 4. 幂等与写操作

下列 POST 支持可选的 `Idempotency-Key`：

- `POST /api/v1/conversations`
- `POST /api/v1/conversations/:id/messages`
- `POST /api/v1/conversations/:id/messages:batch`
- `POST /api/v1/conversations/:conversation_id/generations`
- `POST /api/v1/generations/:generation_id/retry`

一次用户动作生成一个稳定、随机的 key；网络重试必须复用同一个 key 和完全相同的 body。新动作必须换新 key。消息编辑 PATCH 不使用这套幂等协议。

## 5. 全部可用接口

所有 `/api/v1` 接口均需认证。下表列出 v0.1 的完整公开 HTTP 面。

### 健康检查

| 方法 | 路径 | 认证 | 用途 |
|---|---|---|---|
| GET | `/healthz` | 否 | 进程存活、版本、构建号、运行时长 |
| GET | `/readyz` | 否 | 配置与数据库就绪状态；未就绪为 503 |
| GET | `/meta` | 否 | 服务、Node 版本和启动时间 |

### Agent 与 Profile

| 方法 | 路径 | 用途 |
|---|---|---|
| POST | `/api/v1/agents` | 创建 AI 联系人；body：`slug`、`name` |
| GET | `/api/v1/agents?limit=&cursor=` | Agent 游标列表 |
| GET | `/api/v1/agents/:id` | Agent 详情，含 `profile`、`runtime_config` |
| PATCH | `/api/v1/agents/:id/profile` | 部分更新 `system_prompt`、`tagline`、`about`、`avatar_emoji`、`user_managed` |

`avatar_emoji` 是 Profile 文本字段，不是图片头像状态，不能代替头像图库接口。

### Conversation

| 方法 | 路径 | 用途 |
|---|---|---|
| POST | `/api/v1/conversations` | 创建会话；body：`agent_id`、可选 `title` |
| GET | `/api/v1/conversations?agent_id=&limit=&cursor=` | 指定 Agent 的会话列表，newest-first |
| GET | `/api/v1/conversations/:id?limit=` | 会话详情与最近消息 |
| DELETE | `/api/v1/conversations/:id` | 软删会话；软删后历史只读 |

### Message

| 方法 | 路径 | 用途 |
|---|---|---|
| POST | `/api/v1/conversations/:id/messages` | 写入一条用户消息；不会自动触发生成 |
| POST | `/api/v1/conversations/:id/messages:batch` | 原子写入 1–100 条用户消息 |
| GET | `/api/v1/conversations/:id/messages?limit=&cursor=` | 消息分页，newest-first |
| PATCH | `/api/v1/conversations/:id/messages/:mid` | 在编辑窗口内修改用户消息 |
| DELETE | `/api/v1/conversations/:id/messages/:mid` | 软删消息 |
| GET | `/api/v1/messages/:mid/revisions` | 查看消息修订历史 |

消息与生成是两个明确步骤：先写消息，再创建 Generation。不要假设写消息会让 AI 回复。

### Generation 与 Tool Call

| 方法 | 路径 | 用途 |
|---|---|---|
| POST | `/api/v1/conversations/:conversation_id/generations` | 创建生成，返回 202 与上下文快照；可传 `message_ids` |
| POST | `/api/v1/generations/:generation_id/retry` | 基于原完整快照创建子 Generation |
| GET | `/api/v1/generations/:generation_id` | 获取终态权威快照、输出消息、usage、工具摘要和错误 |
| POST | `/api/v1/generations/:generation_id/abort` | 幂等中止；与完成/失败竞态由服务端裁决 |
| GET | `/api/v1/generations/:generation_id/stream` | SSE 实时流，支持断线续接 |
| GET | `/api/v1/tool-calls/:tool_call_id` | 获取完整、已深度脱敏的工具调用详情 |

Generation 的 `usage` 缺失字段会是 `null`。前端不得自行估算或补造 token、费用与缓存数据。

### Avatar 图库

| 方法 | 路径 | 用途 |
|---|---|---|
| POST | `/api/v1/avatar-assets` | 上传 base64 图片；MIME/魔数/尺寸校验并按 checksum 去重 |
| GET | `/api/v1/avatar-assets?limit=&cursor=` | 获取 active 图片元数据，不含图片字节 |
| DELETE | `/api/v1/avatar-assets/:id` | 软删未被使用的头像；正在使用时返回 409 |
| GET | `/api/v1/agents/:id/avatar` | 获取 AI 当前头像状态与资源元数据；未设置时 `avatar: null` |
| GET | `/api/v1/avatar-assets/:id/content` | 以图片 MIME 返回真实字节；历史已软删头像也可读取 |

### MCP Server 与 Agent 绑定

| 方法 | 路径 | 用途 |
|---|---|---|
| POST | `/api/v1/mcp-servers` | 创建 MCP 配置；Bearer Token 仅写不返 |
| GET | `/api/v1/mcp-servers` | MCP 列表 |
| GET | `/api/v1/mcp-servers/:id` | MCP 详情 |
| PATCH | `/api/v1/mcp-servers/:id` | 更新非 Secret 字段；拒绝 `auth_token`、`auth_type` |
| DELETE | `/api/v1/mcp-servers/:id` | 删除配置及绑定 |
| POST | `/api/v1/mcp-servers/:id/test` | 只读连接测试 |
| POST | `/api/v1/mcp-servers/:id/tools/refresh` | 刷新工具缓存 |
| GET | `/api/v1/agents/:agentId/mcp-links` | 获取 Agent 的 MCP 绑定 |
| PUT | `/api/v1/agents/:agentId/mcp-links/:mcpServerId` | upsert 绑定；body：`enabled` |

### Search Provider

| 方法 | 路径 | 用途 |
|---|---|---|
| POST | `/api/v1/search-provider-configs` | 创建 Tavily 配置；API Key 仅写不返 |
| GET | `/api/v1/search-provider-configs?provider=tavily` | 按 provider 列表 |
| GET | `/api/v1/search-provider-configs/:id` | 配置详情 |
| PATCH | `/api/v1/search-provider-configs/:id` | 更新非 Secret 字段 |
| POST | `/api/v1/search-provider-configs/:id/test` | 零真实搜索的配置/解密检查 |

### External Runtime

| 方法 | 路径 | 用途 |
|---|---|---|
| POST | `/api/v1/external-runtimes` | 创建外部运行时；Token 仅写不返 |
| GET | `/api/v1/external-runtimes` | 列表 |
| GET | `/api/v1/external-runtimes/:id` | 详情 |
| PATCH | `/api/v1/external-runtimes/:id` | 更新非 Secret 字段；拒绝 `auth_token` |
| POST | `/api/v1/external-runtimes/:id/test` | 本地配置/解密检查 |
| GET | `/api/v1/external-runtimes/:id/status` | 实时状态 |
| GET | `/api/v1/external-runtimes/:id/quota` | quota；支持与不支持均可为成功响应 |

### Runtime 与 Provider Connection

| 方法 | 路径 | 用途 |
|---|---|---|
| PUT | `/api/v1/agents/:id/runtime` | 绑定/更新 Agent Runtime；类型为 `openrouter`、`glm`、`deepseek` 或 `external` |
| POST | `/api/v1/provider-connections` | 创建 OpenRouter/GLM/DeepSeek 连接；API Key 仅写不返 |
| GET | `/api/v1/provider-connections` | Provider 连接列表 |
| GET | `/api/v1/provider-connections/:id` | 连接详情 |
| PATCH | `/api/v1/provider-connections/:id` | 更新名称、官方 base URL、状态、启用状态 |
| POST | `/api/v1/provider-connections/:id/test` | 无生成成本的连接测试 |

完整 DTO、字段长度和状态码以 [`api.md`](api.md) 为准；前端类型应从这些响应形态建模，不要依赖数据库字段。

v0.2 只支持 OpenRouter、DeepSeek、GLM 的官方 Provider Origin，不提供任意自定义 OpenAI-compatible URL。UI 可省略 `base_url`；如显示，必须使用后端返回的 canonical 值，不提供 hostname/path/端口自由编辑。DeepSeek canonical 值为 `https://api.deepseek.com`（不要追加 `/v1`）。External Runtime 的 URL 是另一套独立契约，不受此 UI 规则替代。

## 6. SSE 事件协议

连接端点：

```http
GET /api/v1/generations/:generation_id/stream
Authorization: Bearer <AUTH_TOKEN>
Accept: text/event-stream
Last-Event-ID: <lastSeq>  # 重连时可选
```

也可使用 `?after_seq=<lastSeq>`；请求头优先。业务帧格式：

```text
id: <seq>
event: <type>
data: <payload-json>

```

`seq` 是每个 Generation 内从 1 开始单调递增的整数。`ping` 没有 `id`，不落库，也不能推进客户端的 `lastSeq`。

### 事件与 payload

```ts
type GenerationStarted = {
  generation_id: string; agent_id?: string | null; conversation_id: string;
  runtime_type?: string | null; provider?: string | null; model?: string | null;
  started_at: string;
  input_attachments?: Array<{
    attachment_id: string; filename: string; mime_type: string; kind: string;
    processing_mode: 'native' | 'derived_text'; content_url: string;
    size_bytes?: number; sha256?: string;
  }>;
};

type MessageStarted = {
  generation_id: string; message_id: string; seq_in_generation: number;
};

type TextDelta = {
  generation_id: string; message_id: string; delta: string;
};

type MessageCompleted = {
  generation_id: string; message_id: string; role: 'assistant';
  content: string; seq: number;
};

type ToolStarted = {
  generation_id: string; tool_call_id: string; tool_name: string;
  arguments?: unknown; tool_kind?: 'builtin' | 'mcp' | 'external' | string;
  mcp_server_id?: string; idempotency_key?: string;
};

type ToolCompleted = {
  generation_id: string; tool_call_id: string; tool_name: string;
  status: string; result?: unknown; error?: unknown;
};

type ToolApprovalRequired = {
  generation_id: string; agent_id: string; approval_id: string;
  tool_name: 'set_my_avatar'; expires_at: string;
  avatar: { avatar_asset_id: string; original_name: string; content_url: string };
};

type GenerationCompleted = {
  generation_id: string; status: 'completed'; message_ids: string[];
  usage?: unknown; finished_at: string;
};

type GenerationAborted = {
  generation_id: string; status: 'aborted'; finished_at: string;
};

type GenerationError = {
  generation_id: string; status: 'failed';
  error: { code: string; message?: string; user_message?: string; technical_details?: unknown };
  finished_at: string;
};

type Ping = { t: number };
```

事件名共 10 个业务事件和 1 个心跳：

`generation.started`、`message.started`、`text.delta`、`message.completed`、`tool.started`、`tool.completed`、`tool.approval_required`、`generation.completed`、`generation.aborted`、`generation.error`、`ping`。账号同步另使用非 Generation-scoped 的 `sync.updated`，收到后拉取 `/sync/changes`，不要把通知本身当数据。

### 前端状态机要求

1. 典型序列为 `generation.started → message.started → text.delta* → message.completed → generation.completed`；工具事件可能出现在消息开始与完成之间。
2. 每处理一个业务事件后保存 `lastSeq`；忽略 `seq <= lastSeq` 的重复帧。发现 gap 时不要自行补数据，带 `Last-Event-ID` 重新连接，由后端从 DB 重放。
3. 只有 `generation.completed`、`generation.aborted`、`generation.error` 是终态。收到任一终态后停止重连，并请求一次 `GET /generations/:id` 对齐权威快照。
4. SSE 断开不代表生成中止；后端会继续执行并落库。网络恢复后必须续接，不能自动调用 abort，也不能把 UI 标成失败。
5. `text.delta` 只用于即时显示；最终内容以 `message.completed` 或 Generation 快照为准。
6. `tool.completed` 的 result 可能只是摘要；需要详情时再请求 `/tool-calls/:id`。
7. JSON 解析失败、未知事件名或单帧异常不得破坏整个会话；记录 `request_id`/generation id，重新获取快照。
8. `tool.approval_required` 只显示“允许一次/拒绝”；多标签重复决定以服务端首个终态为准。401 要求重新登录，409 表示已决定/上下文冲突，410 表示过期；不得自动批准或重放。
9. `input_attachments` 只用于元数据卡片。字节仍通过受认证 content endpoint 获取；上传的 `queued/uploading/processing/ready/failed` 状态必须可见，失败重试复用同一 `Idempotency-Key` 与原始字节，不得自动创建第二个资产、消息或 Generation。同 key 但文件字节/文件名/MIME 改变时后端返回 409，客户端必须创建新的上传动作。
10. `pending_publish`、`delete_pending` 是服务端内部恢复态，客户端不得构造可读 URL；DTO 没有 `content_url` 即按不可读处理。DELETE 返回 202 时显示“正在清理，可稍后重试”，不能继续把该附件加入消息。
11. 私有附件 Blob URL 在移除、重试替换、消息元素销毁、退出登录和终态认证失败时立即 revoke；不得把附件正文、Blob URL 或受认证响应写入 Cache Storage、Service Worker、localStorage 或日志。

## 7. 头像接口的特殊说明

这是前端最容易接错的部分：头像不是公开静态 URL，列表和 Agent 头像接口只返回元数据。图片必须通过认证端点拉取字节：

```ts
async function loadAvatarBlobUrl(assetId: string, token: string): Promise<string> {
  const response = await fetch(`/api/v1/avatar-assets/${encodeURIComponent(assetId)}/content`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) throw await parseApiError(response);
  return URL.createObjectURL(await response.blob());
}
```

- 不要把 `/api/v1/avatar-assets/:id/content` 直接塞进普通 `<img src>`，因为普通图片请求无法可靠携带 Bearer Header。
- 用 `fetch` 获取 Blob，再用 `URL.createObjectURL(blob)` 显示；组件卸载或更换头像时调用 `URL.revokeObjectURL(oldUrl)`。
- 缓存键至少包含 `avatar_asset_id`；认证身份变化时清空 Blob URL 缓存。
- `GET /agents/:id/avatar` 返回 `avatar: null` 是正常状态，前端显示默认头像。
- 已软删资源仍可能是历史头像，content 端点仍可读；不要仅因资源不在 active 列表就清除历史消息里的头像。
- 上传支持 PNG、JPEG、GIF、WebP；以后端 MIME、魔数、大小和尺寸校验结果为准。

### 身份边界：前端不能替 AI 设置头像

后端故意没有“把某个 asset 设为 AI 当前头像”的 HTTP 接口。当前头像只能由该 AI 在生成过程中调用内置 `set_my_avatar` 工具，或由受控的 system 操作变更。前端只可以：

- 上传图库资源；
- 浏览图库和图片字节；
- 删除未被使用的资源；
- 读取 AI 当前头像。

前端不得伪造工具调用、直接写 `agent_avatar_state`、增加隐藏的“设为当前头像”请求，或把 `avatar_emoji` 当作图片头像设置接口。

## 8. 推荐的聊天调用流程

1. `POST /conversations/:id/messages` 写入用户消息，并为本次点击生成 Idempotency-Key。
2. 用另一个 Idempotency-Key 调用 `POST /conversations/:id/generations`。
3. 立即用带 Authorization 的 fetch 打开 `/generations/:id/stream`。
4. 按 `message_id` 聚合 `text.delta`，按 `seq` 去重并持久化 `lastSeq`。
5. 断线时从 `lastSeq` 续接；不要创建第二个 Generation。
6. 收到任一终态事件后关闭流，调用 `GET /generations/:id` 对齐消息、usage、工具和错误。
7. 用户点击停止时才调用 abort；SSE 自然断开不等于用户停止。

## 9. 前端明确不能做的事情

- 不能替 AI 直接设置当前图片头像，也不能伪造 `set_my_avatar`。
- 不能绕过 `/avatar-assets/:id/content` 拼接磁盘路径、对象存储地址或未经认证的静态 URL。
- 不能把 Provider/MCP/Search/External Runtime 的 Secret 保存到可持久化前端状态、日志、URL 或分析平台；创建 Secret 后服务端不会返明文。
- 不能尝试 PATCH Secret。更换 API Key/Token 的契约是新建配置，再切换绑定。
- 不能在写入消息时假设生成已启动；Message 和 Generation 是两个 API 动作。
- 不能因 SSE 断线自动 abort、自动创建重复 Generation，或把网络中断当作服务端终态。
- 不能忽略 SSE `seq`、凭到达顺序重复拼接 delta，或让 `ping` 推进 last event id。
- 不能自行伪造 usage、费用、工具结果、消息终态或 Agent 状态。
- 不能向浏览器暴露数据库、Provider、MCP 或 External Runtime 的直连凭证。
- 不能展示未脱敏的 `technical_details`，也不能把 Secret 送入错误上报。
- 不能硬删除本地 UI 中仍被服务端软删历史引用的消息、会话或头像；以服务端 DTO 状态为准。

## 10. 验收清单

- [ ] 所有 `/api/v1` 请求均带 Bearer Token，Token 不出现在 URL/日志/构建产物中。
- [ ] 幂等 POST 的重试复用 key 与 body，新动作使用新 key。
- [ ] 401、409、422、429、5xx 均有独立用户体验。
- [ ] SSE 使用 fetch 流读取，可带认证头、按 seq 去重并断线续接。
- [ ] 三种 Generation 终态均能正确收敛，断线不会误 abort。
- [ ] 头像使用认证 content 端点拉 Blob，并正确 revoke Object URL。
- [ ] UI 中不存在“替 AI 设为当前头像”的操作。
- [ ] Secret 创建后不期待明文回显，也不提供原地修改 Secret 的入口。
- [ ] 最终消息、usage、工具摘要和错误均以 Generation 快照对齐。
