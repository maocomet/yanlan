> 当前维护说明（2026-10-27）：本页含早期基础 API 规范，并非当前全部路由清单。新增记忆、Skill、轮换、唤醒及 Android 通知接口以 `src/routes/`、对应测试和 [维护说明](maintenance.md) 为准。

# 檐岚 Yanlan Backend v0.2 · API 文档

本文档以 `src/routes/*` + `src/routes/dto.ts` + `src/health/routes.ts` + `src/sse/routes.ts` 为源，描述 v0.2 对外 HTTP API 契约。配套文档：[事件协议](events.md)、[故障排查](troubleshooting.md)、[部署运维 / 备份恢复](../ops/README.md)。

> 版本说明：本后端为单用户自用；对外只提供 API（无正式 UI）。**本仓库不含真实 Key / 口令 / 连接串**，所有 Secret 经 SecretStore 加密落库，响应 DTO / 日志 / 事件只含 `*_ref` 引用。

## 通用约定

- **Base path**：`/api/v1`（健康检查除外）。
- **认证**：浏览器账号使用 HttpOnly device-session cookie，并对写请求执行同源/CSRF 门禁；legacy 管理 API 仍兼容 `Authorization: Bearer <AUTH_TOKEN>`。明确要求 device session 的 sync、preferences、tool approval 等接口，Bearer-only 稳定返回 `401 session_invalid`，不会降级为全局身份。
- **错误信封**：所有错误响应统一为
  ```json
  { "error": { "code": "not_found", "message": "...", "user_message": "（可选，本地化提示）",
               "technical_details": "（可选，脱敏）", "request_id": "<req-id>" } }
  ```
  `request_id` 恒有。错误码 → HTTP 状态映射见下方表格。
- **Idempotency-Key**：带 `Idempotency-Key` 头的**幂等 POST** 路由（conversation 创建 / 消息写入 / generation 创建 / retry）判重：同资源 + 同 key + 同 body → 重放原 status + 原响应；同资源 + 同 key + 不同 body → `409 conflict`。不带该头 → 正常执行（幂等可选）。`scope` 按实际请求路径（去 query）隔离。PATCH（消息编辑）**不扩展**幂等协议。
- **幂等 replay 短路**：命中 replay 后 Fastify `preHandler` 必须直接返回原响应，不再执行业务 handler；响应重放和业务副作用都只能发生一次。
- **时间**：一律 ISO 8601；可空时间字段为 `null`（不做空串兜底）。
- **Rate limit**（8.0，默认关闭，生产开启）：超限 → `429 rate_limit` + `retry_after_seconds`。

## 错误码 → HTTP 状态

| code | HTTP | 典型触发 |
|---|---|---|
| `validation_error` | 400 | 请求体 / query 校验失败 |
| `payload_too_large` | 413 | 请求体超过 `MAX_REQUEST_BODY_BYTES` |
| `authentication_error` | 401 | Bearer 缺失 / 非法 |
| `forbidden` | 403 | 越权（预留） |
| `not_found` | 404 | 资源不存在 |
| `conflict` | 409 | slug 冲突 / Provider 类型错配 / Idempotency-Key 冲突 |
| `invalid_state` | 409 | 已软删会话只读（消息写入 / 编辑 / 删除） |
| `edit_window_expired` | 409 | 消息超过限时编辑窗口 |
| `avatar_in_use` | 409 | 删除被 `agent_avatar_state` 引用的头像资源 |
| `attachment_not_found` | 404 | 附件不存在、未就绪、已删除或不属于当前账号（统一 fail-closed） |
| `attachment_in_use` | 409 | 附件已被消息或 Generation 引用，不能删除 |
| `attachment_processing` | 409 | 附件或所需派生物尚未就绪 |
| `generation_in_progress` | 409 | 同会话已有 active Generation |
| `context_budget_exceeded` | 422 | 上下文超出 token 预算 |
| `rate_limit` | 429 | 滑动窗口限流 |
| `provider_error` | 502 | Provider 5xx |
| `provider_overloaded` | 503 | Provider 过载 |
| `timeout` | 504 | Provider 请求超时 |
| `stream_interrupted` | 502 | 流式响应中断 |
| `mcp_error` | 502 | MCP 工具执行失败 |
| `tool_error` | 502 | 工具执行失败 |
| `search_error` | 502 | 搜索服务失败 |
| `external_runtime_error` | 502 | External Runtime 不可达 / 异常 |
| `database_error` | 500 | DB 连接 / 语句失败（信封含脱敏 details） |
| `internal_error` | 500 | 内部错误 |
| `provider_unconfigured` | 500 | Provider / External 未配置（如 enabled=0 fail-closed） |

---

## 健康检查（无 `/api/v1` 前缀）

### `GET /healthz`
进程存活探针（不查库）。
- 200：`{ "status":"ok", "version", "build", "uptime_s" }`

### `GET /meta`
服务元信息。
- 200：`{ "service", "version", "build", "node", "started_at" }`

### `GET /readyz`
就绪探针：关键配置存在性（`database_url` / `auth_token` / `secret_master_key`）+ DB `SELECT 1`。
- 200：`{ "status":"ok", "checks":{ "config":{...}, "db":"ok" } }`
- 503：`{ "status":"not_ready", "checks":{ "config":{ "database_url":"error", ... }, "db":"error"|"skipped" } }`

---

## Agent

### `POST /api/v1/agents`
创建 AI 联系人（原子创建 `ai_actor` + 空 `agent_profile`）。
- Body：`{ "slug": "string[^a-z0-9-]{1,64}", "name": "string[1,100]" }`
- 201：`{ "agent": { "id","slug","name","kind","status","created_at","updated_at" } }`
- 409 `conflict`（slug 已存在）；400 `validation_error`

### `GET /api/v1/agents?limit=&cursor=`
游标列表。
- 200：`{ "agents":[AgentDto], "next_cursor":"string|null" }`

### `GET /api/v1/agents/:id`
Agent 详情（含 profile / runtime_config）。
- 200：`{ "agent":AgentDto, "profile":ProfileDto|null, "runtime_config":RuntimeConfigDto|null }`
- 404 `not_found`

### `PATCH /api/v1/agents/:id/profile`
部分更新用户可管配置（`system_prompt` / `tagline` / `about` / `avatar_emoji` / `user_managed` jsonb 部分合并；`last_edited_by='user'`）。
- Body（至少 1 项）：`{ "system_prompt"?: "string[<=20000]", "tagline"?: "string|null", "about"?: "string|null", "avatar_emoji"?: "string|null", "user_managed"?: object }`
- 200：`{ "profile": { "agent_id","tagline","about","avatar_emoji","system_prompt","ai_managed","user_managed","last_edited_by","updated_at" } }`
- 400（空 body）；404

---

## Conversation

### `POST /api/v1/conversations`（幂等）
创建会话。
- Body：`{ "agent_id":"string", "title"?: "string[<=200]" }`
- 201：`{ "conversation": { "id","agent_id","title","status","pinned","last_message_at","deleted_at","created_at","updated_at" } }`
- 404（agent 不存在）；400

### `GET /api/v1/conversations?agent_id=&limit=&cursor=`
按 Agent 游标列表（newest-first）。
- 200：`{ "conversations":[ConversationDto], "next_cursor" }`
- 400（缺 `agent_id`）；404（agent 不存在）

### `GET /api/v1/conversations/:id?limit=`
会话详情 + 最近 N 条消息（默认 20，上限 100，按 `conversation_seq` 升序；软删消息携带 `deleted_at`）。
- 200：`{ "conversation":ConversationDto, "recent_messages":[MessageDto] }`
- 404

### `DELETE /api/v1/conversations/:id`
软删（只置 `deleted_at`，不物理删除；幂等重删返回当前状态；deleted 会话历史只读）。
- 200：`{ "conversation":ConversationDto }`
- 404

---

## Message

### `POST /api/v1/conversations/:id/messages`（幂等）
写一条用户消息（只落库，不触发生成）。
- Body：`{ "content":"string[>=1]" }`
- 201：`{ "message": { "id","conversation_id","conversation_seq","author_kind","agent_id","role","content_type","content","status","edited_at","created_at","deleted_at" } }`
- 404（会话不存在）；409 `invalid_state`（会话已软删只读）；400

### `POST /api/v1/conversations/:id/messages:batch`（幂等）
原子批量写（seq 连续递增，与单条共享行锁语义）。
- Body：`{ "messages":[ { "content":"string" } ] }`（1–100 条）
- 201：`{ "messages":[MessageDto], "count" }`
- 404；409 `invalid_state`；400（空内容 / 全空）

### `GET /api/v1/conversations/:id/messages?limit=&cursor=`
分页（newest-first，游标按 `conversation_seq`；软删仍返回并携带 `deleted_at`）。
- 200：`{ "messages":[MessageDto], "next_cursor" }`
- 404

### `DELETE /api/v1/conversations/:id/messages/:mid`
软删消息（幂等：已删返回当前状态；由 ContextAssembler 排除出未来上下文）。
- 200：`{ "message":MessageDto }`
- 404；409 `invalid_state`（会话已软删）

### `GET /api/v1/messages/:mid/revisions`
只读修订历史。
- 200：`{ "revisions":[ { "id","message_id","revision_seq","content_before","edited_at","edited_by" } ] }`
- 404

---

## Attachment

附件端点只接受有效 device-session cookie；legacy Bearer-only 不获得附件身份。`attachment_asset.owner_user_id` 是读取、关联、删除和配额的共同权限边界。服务端只向客户端公开 `ready` 资源；`pending_publish`、`delete_pending` 与 `failed` 是内部可恢复状态，旧客户端按不可读处理。

### `POST /api/v1/attachments`
单文件 `multipart/form-data` 上传，字段名固定为 `file`；额外字段/文件、空文件、超限、声明长度或 MIME 欺骗均 fail-closed。
- 可选 `Idempotency-Key`。指纹绑定用户、路由作用域、规范化文件名、服务端 sniff 后 MIME、实际字节数与流式 SHA-256；同 key 同字节重放原 201，不重复资产/派生/审计/配额/通知；任一绑定字段变化 → `409 conflict`。
- 文件先写随机、有界的内部 staging 路径。资产、派生、幂等记录和 AuditLog 同一 DB 事务提交后，才以同文件系统原子 rename 发布；发布失败保留 `pending_publish` 供 reconciler 幂等恢复，正式读取路径不可见。
- 201：`{ "attachment":AttachmentDto }`，其中 `content_url` 仅在 `ready` 时存在；DTO 不含磁盘路径、`storage_key` 或正文。

### `GET /api/v1/attachments/:id` / `GET|HEAD /api/v1/attachments/:id/content`
仅当前用户的 `ready` 附件可读；正文响应为 `Cache-Control: private, no-store`、`X-Content-Type-Options: nosniff`，支持合法单 Range。不存在、越权、未发布或删除中统一为 `404 attachment_not_found`。

### `GET /api/v1/attachments/:id/thumbnail`
缩略图已就绪时返回私有字节；尚未生成 → `404 thumbnail_not_available`。正文与缩略图均不得进入 Service Worker / Cache Storage / localStorage。

### `DELETE /api/v1/attachments/:id`
锁序固定为 `attachment_asset(id 升序) → 引用主体`。有消息或 Generation 引用 → `409 attachment_in_use`；未引用资源事务内进入 `delete_pending` 并审计，commit 后隔离/删除文件。完成 → 204；文件清理失败 → 202 + 不可读状态，由 reconciler 重试；重复删除幂等。审计失败必须回滚，且不删除文件、不发布 `sync.updated`。

消息 `attachment_ids` 在同一事务内按上述 asset 锁序验证 owner + `ready`，再锁 conversation 并写 message/link；attach-vs-delete 不存在事务外 TOCTOU。成功 commit 后才恰好一次通知，冲突、重放、回滚或无变化不通知。

---

## 消息编辑（限时）

### `PATCH /api/v1/conversations/:id/messages/:mid`
限时编辑用户消息（窗口 `settings.message_edit_window_seconds`，缺省 300s，自 `created_at` 起算）。旧内容写 `message_revision`（`revision_seq` 递增），`message.content` 更新 + `edited_at` 置位。**不扩展 Idempotency-Key**。
- Body：`{ "content":"string[>=1]" }`
- 200：`{ "message":MessageDto }`
- 400（空内容）；404（不存在 / 已软删 / 不属于该会话）；409 `invalid_state`（仅 `author_kind=user` 可编辑 / 会话已软删）；409 `edit_window_expired`

---

## Generation

### `POST /api/v1/conversations/:conversation_id/generations`（幂等）
创建 Generation（自动 / 显式 Trigger；**创建即快照**；单会话 active 唯一）。
- Body（可选）：`{ "message_ids"?: "string[]（显式 Trigger；缺省自动 per-message 未答复判定）" }`（`[]` / `null` 合法）
- 202：`{ "generation": { "generation_id","status","trigger_messages":[ { "message_id","conversation_seq","content" } ],
  "runtime_snapshot","system_prompt_snapshot","context":{ "system_prompt","message_count","assembled_by" } } }`
- 404（会话不存在）；409 `generation_in_progress`；422 `context_budget_exceeded`；Idempotency replay 先于 active 检查

### `POST /api/v1/generations/:generation_id/retry`（幂等）
复用原 Generation 完整 Context Snapshot 创建子 Generation（`parent_generation_id`），不重新拼上下文。
- Body：`null` 或 `{}`
- 202：同创建 DTO
- 404；409 `generation_in_progress`

### `GET /api/v1/generations/:generation_id`
终态权威快照（runtime / system_prompt / trigger / input·output links / usage / 工具摘要 / error）。
- 200：`{ "generation": { "generation_id","status","runtime_snapshot","system_prompt_snapshot","trigger_messages",
  "context":{ "system_prompt","message_count","assembled_by" },"output_messages":[
  { "message_id","conversation_seq","role","content","seq_in_generation" } ],"usage":UsageDto|null,
  "tool_calls":[ { "tool_call_id","call_seq","tool_name","status","result","error" } ]|null,
  "error":{ "code","message","user_message","technical_details","request_id" }|null,
  "started_at","finished_at" } }`
  - `usage`：`{ "input_tokens","output_tokens","total_tokens","reasoning_tokens","cache_read_tokens","cache_creation_tokens","cost_amount","cost_currency","accuracy","derived_fields","estimated_fields" }`（缺值 `null` 不伪造）
  - `tool_calls` 只带**摘要**（6-8）；完整结果经 `GET /tool-calls/:id` 取
- 404；500 `internal_error`（快照 GET 未启用）

### `POST /api/v1/generations/:generation_id/abort`
中止（幂等；唯一终态 `generation.aborted`；abort vs complete/failed 竞态由 DB terminal CAS 裁决，CAS 输方幂等返回当前终态）。
- 200：`{ "generation": { "generation_id","status" } }`
- 404；500（abort 未启用）

### `GET /api/v1/generations/:generation_id/stream`（SSE）
实时事件流（[事件协议](events.md)）。支持 `Last-Event-ID` 头 与 `?after_seq` 续接；已终态 → 重放 + 关闭；进行中 → 实时输出 + `ping` 心跳。客户端断开不 abort（生成继续落库）。
- 200 `text/event-stream`；404

---

## Tool Call

### `GET /api/v1/tool-calls/:tool_call_id`
完整 tool_call 行（arguments / result / error / status / call_seq / 时间）。**Secret 经 `redactDeep` 深脱敏**；SSE 事件 / Generation 快照只带摘要，完整结果只有本端点返回。
- 200：`{ "tool_call": { "tool_call_id","generation_id","call_seq","tool_name","tool_kind","mcp_server_id","arguments","result","error_code","error_detail","status","idempotency_key","parent_call_id","started_at","finished_at" } }`
- 404

---

## Avatar 图库

### `POST /api/v1/avatar-assets`
上传头像资源（base64 JSON；8.0 正式校验：大小上限 → MIME 白名单 → 魔数一致 → 尺寸解析；**checksum 去重**：同 checksum 已有 active → 200 返回既有 id 不重复写盘）。
- Body：`{ "data_base64":"string", "mime_type":"string", "original_name"?: "string[<=255]" }`
- 201：`{ "avatar_asset": { "id","original_name","mime_type","size_bytes","width","height","checksum_sha256","status","created_at" } }`
- 200：`{ "avatar_asset":..., "deduped": true }`
- 413 `payload_too_large`；400 `validation_error`（MIME / 魔数不符）

### `GET /api/v1/avatar-assets?limit=&cursor=`
active 资源游标分页（元数据，不含文件字节）。
- 200：`{ "avatar_assets":[AvatarAssetDto], "next_cursor" }`

### `DELETE /api/v1/avatar-assets/:id`
软删未使用资源（7-5）；被 `agent_avatar_state` 引用 → 409；已 deleted → 幂等 204。
- 204（无 body）；409 `avatar_in_use`；404

### `GET /api/v1/agents/:id/avatar`
当前头像状态 + 关联资源元数据；无状态 → `null`（非 404）。
- 200：`{ "avatar": { "agent_id","avatar_asset_id","changed_by","changed_at","asset":AvatarAssetDto|null } | null }`
- **7-3**：无「直接指定 AI 当前头像」端点（唯一入口 = AI 侧 `set_my_avatar` 工具 / system）。

### `GET /api/v1/avatar-assets/:id/content`
从磁盘流式返回图片字节（active / deleted 均可读，历史头像可显示；短缓存 1h）。
- 200：图片字节（`Content-Type` = 资源 MIME）
- 404（文件缺失）

---

## MCP Server

### `POST /api/v1/mcp-servers`
创建 MCP Server 配置（`auth_token` **仅写不返**，加密落 `auth_token_ciphertext` BYTEA）。
- Body：`{ "name","url", "description"?:,"transport"?:"streamable-http|sse|stdio",
  "auth_type"?: "none|bearer|oauth", "auth_token"?: "string", "enabled"?: bool }`
- 201：`{ "mcp_server": { "id","name","description","url","transport","auth_type","auth_token_ref","status","enabled","created_at","updated_at" } }`
- 400（`auth_type=bearer` 缺 `auth_token`）

### `GET /api/v1/mcp-servers`
- 200：`{ "mcp_servers":[McpServerDto] }`

### `GET /api/v1/mcp-servers/:id`
- 200：`{ "mcp_server":McpServerDto }`；404

### `PATCH /api/v1/mcp-servers/:id`
管理 `name / description / url / transport / status / enabled`。**显式拒绝 `auth_token` / `auth_type`**（Secret version 不可变，换 token = 新建 server）。`enabled` 0→1 触发 server 级工具 discovery（如已注入 discovery）；1→0 注销 registry。
- Body：`{ "name"?:,"description"?:|null,"url"?:,"transport"?:,"status"?: "disconnected|connected|error","enabled"?: bool }`
- 200：`{ "mcp_server":McpServerDto, "refresh"?: { "status","tool_count","detail" } }`
- 400（携带 `auth_token` / `auth_type`）；404

### `DELETE /api/v1/mcp-servers/:id`
明确的配置清理（级联清 `agent_mcp_link`，`tool_call.mcp_server_id` SET NULL；不作为正常 revoke 路径）。
- 204；404

### `POST /api/v1/mcp-servers/:id/test`
连接测试（MCP initialize 握手，只读无工具成本；`enabled=0` fail-closed 不发连接）。
- 200：`{ "mcp_server":McpServerDto, "test": { "status","detail","tested_at" } }`

### `POST /api/v1/mcp-servers/:id/tools/refresh`
手动刷新工具缓存（tools/list 分页 → 归一化 → 原子替换；失败保留上一版缓存）。
- 200：`{ "mcp_server":McpServerDto|null, "refresh": { "status","tool_count","fetched_at","version","detail" } }`
- 500 `provider_unconfigured`（工具发现未启用）

---

## Agent ↔ MCP 绑定

### `GET /api/v1/agents/:agentId/mcp-links`
- 200：`{ "mcp_links":[ { "agent_id","mcp_server_id","enabled","created_at" } ] }`

### `PUT /api/v1/agents/:agentId/mcp-links/:mcpServerId`
upsert 绑定关系（`enabled` 0/1）。
- Body：`{ "enabled": bool|0|1 }`
- 200：`{ "mcp_link": { "agent_id","mcp_server_id","enabled","created_at" } }`
- 404（agent / mcp_server 不存在）

---

## Search Provider Config

### `POST /api/v1/search-provider-configs`
创建搜索配置（`api_key` **仅写不返**，加密落 `api_key_ciphertext` BYTEA）。
- Body：`{ "provider":"tavily", "name", "api_key", "default_max_results"?:[1,20], "enabled"?: bool }`
- 201：`{ "search_provider_config": { "id","provider","name","key_ref","default_max_results","status","enabled","created_at","updated_at" } }`

### `GET /api/v1/search-provider-configs?provider=tavily`
- 200：`{ "search_provider_configs":[SearchProviderConfigDto] }`；400（provider 空）

### `GET /api/v1/search-provider-configs/:id`
- 200；404

### `PATCH /api/v1/search-provider-configs/:id`
管理 `name / default_max_results / status / enabled`（软下 `enabled=0`）；**无 api_key 更新**（换 Key = 新建配置）。
- Body：`{ "name"?:,"default_max_results"?:,"status"?: "untested|ok|error","enabled"?: bool }`
- 200

### `POST /api/v1/search-provider-configs/:id/test`
连接测试（6.3 方案 A：**零真实搜索**——只验证 Secret 解密 / ref 格式 / enabled 门禁）。
- 200：`{ "search_provider_config":..., "test": { "status","detail","tested_at" } }`

---

## External Runtime

### `POST /api/v1/external-runtimes`
创建 External Runtime 配置（`auth_token` **仅写不返**，加密落 `auth_token_ciphertext` BYTEA）。
- Body：`{ "name", "base_url", "auth_token", "capabilities"?: object, "enabled"?: bool }`
- 201：`{ "external_runtime": { "id","name","base_url","auth_token_ref","capabilities","status","enabled","created_at","updated_at" } }`

### `GET /api/v1/external-runtimes`
- 200：`{ "external_runtimes":[ExternalRuntimeDto] }`

### `GET /api/v1/external-runtimes/:id`
- 200；404

### `PATCH /api/v1/external-runtimes/:id`
管理 `name / base_url / capabilities / status / enabled`（软下 `enabled=0`）；**显式拒绝 `auth_token`**（7-4：Secret version 不可变）。
- Body：`{ "name"?:,"base_url"?:,"capabilities"?:,"status"?: "unknown|ok|error","enabled"?: bool }`
- 200；400（携带 `auth_token`）；404

### `POST /api/v1/external-runtimes/:id/test`
连接测试（方案 A 零网络：ref 格式 + decrypt 往返 + enabled 门禁）。
- 200：`{ "external_runtime":..., "test": { "status","detail","tested_at" } }`

### `GET /api/v1/external-runtimes/:id/status`
运行级状态（只读；经 SecretStore 解析 token → adapter.status()）。
- 200：`{ "external_runtime":..., "status": { "status","service","version","active_runs" } }`
- 502 `external_runtime_error`（不可达）；500 `provider_unconfigured`（`enabled=0` fail-closed）

### `GET /api/v1/external-runtimes/:id/quota`
quota 只读（**预留形态**：supported / unsupported 均非失败）。
- 200：`{ "external_runtime":..., "quota": {...} }`
- 502（adapter 不可达）

---

## Runtime Config

### `PUT /api/v1/agents/:id/runtime`
绑定 / 更新 Agent 的 Runtime（upsert，每 Agent 至多一条）。**不影响 AI 身份 / 聊天记录 / Profile / System Prompt**。绑定的 provider_connection 必须存在且 `provider === runtime_type`（错配 → 409）。
- Body：`{ "runtime_type":"openrouter|glm|deepseek|external",
  "provider_connection_id"?: "（openrouter/glm/deepseek 必填）", "external_runtime_config_id"?: "（external 必填）",
  "model":"string", "params"?: object, "capabilities"?: object }`
- 200：`{ "runtime_config": { "id","agent_id","runtime_type","provider_connection_id","external_runtime_config_id","model","params","capabilities","created_at","updated_at" } }`
- 400（缺绑定 / runtime_type 非法 / model 空）；404（agent / connection / external 不存在）；409 `conflict`（provider 不匹配）

---

## Provider Connection

### `POST /api/v1/provider-connections`
创建 Provider 连接（OpenRouter / GLM / DeepSeek；`api_key` **仅写不返**，加密落 `api_key_ciphertext` BYTEA）。
- Body：`{ "provider":"openrouter|glm|deepseek", "name", "base_url"?:, "api_key" }`
- 201：`{ "provider_connection": { "id","provider","name","base_url","key_ref","status","enabled","created_at","updated_at" } }`

v0.2 的 `base_url` 不是任意 OpenAI-compatible 地址。省略时使用官方端点；显式填写只接受下表值（尾斜杠等价），新写入和公开 DTO 均返回 canonical 值：

| Provider | canonical `base_url` | 兼容读取 |
|---|---|---|
| OpenRouter | `https://openrouter.ai/api/v1` | 无 |
| DeepSeek | `https://api.deepseek.com` | 历史精确值 `https://api.deepseek.com/v1` 会在内存中归一化，不回写 DB |
| GLM | `https://open.bigmodel.cn/api/paas/v4` | 无 |

`http`、IP literal、userinfo、非默认端口、query、fragment、其他 hostname/path 均在 Secret 解密及网络请求前拒绝：新写入返回 `400 validation_error`，历史脏配置返回 `500 provider_unconfigured`；携带 Authorization 的 Provider 请求使用 `redirect: error`，不跨 Origin 转发凭证。此策略不适用于独立契约的 External Runtime。

```http
POST /api/v1/provider-connections
Content-Type: application/json

{"provider":"deepseek","name":"DeepSeek","api_key":"<write-only>"}
```

### `GET /api/v1/provider-connections`
- 200：`{ "provider_connections":[ProviderConnectionDto] }`

### `GET /api/v1/provider-connections/:id`
- 200；404

### `PATCH /api/v1/provider-connections/:id`
管理 `name / base_url / status / enabled`（软下 `enabled=0`）；`base_url` 使用与创建相同的官方端点策略。
- Body：`{ "name"?:,"base_url"?:,"status"?: "untested|ok|error","enabled"?: bool }`
- 200

### `POST /api/v1/provider-connections/:id/test`
连接测试（只读、无生成成本）→ `status=ok|error`；GLM capability probe 未确认时带 `indeterminate:true`。失败统一映射，**不泄漏 Key**。
- 200：`{ "provider_connection":..., "test": { "status","detail","indeterminate"?,"tested_at" } }`

连接测试、模型发现和 Generation runtime 共用上述 endpoint policy；历史非法值会 fail-closed，不会先解密 Key 或发起 outbound。
