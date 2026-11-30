# MCP 通用 OAuth、Google Workspace 协议适配与底部弹窗改版 — 实现报告（2026-11-30）

## 1. 基线核实与范围

- **代码基线**：`origin/codex/yanlan-android-preview-phase2`（`85459424dcde1f0a67d2e6b26565f11c0d247a93`）；合并前 CC 线上实际运行版本为 `a2e25e7ddfaa8ccf6060fedb4d9ede0b3584e768`，CC Worker 固定于 `fe28e6d682874964936badb8be12955f5fdd7c4e`。
- **集成合并**：PR [#63](https://github.com/maocomet/yanlan/pull/63) -> `603728ba69cd6c5896ff7c434d1b92c21cd0b1d7`。
- **数据保留基线**：线上既有 4 条 `mcp_server` 记录（`1f916`、`github`、`gmail kebao`、`xmcp`）、既有 `agent_mcp_link` 与 `mcp_headers_v03` 凭据完整保留。

---

## 2. 数据库迁移与 Schema（`0050_mcp_oauth_client_v1`）

- 新增 [`drizzle/0050_mcp_oauth_client_v1.sql`](../../drizzle/0050_mcp_oauth_client_v1.sql)：
  - 建表 `public.mcp_oauth_client_v1`（`server_id` 主键外键关联 `public.mcp_server(id) ON DELETE CASCADE`、`mode` 约束 `dcr | preregistered_public | preregistered_confidential`、`provider_profile` 约束 `generic | google_workspace`、`client_id`、`client_secret_ciphertext`、`scopes` jsonb、`updated_at`）。
  - 向非超级用户运行角色（含 `yanlan-v03`）授予 `SELECT, INSERT, UPDATE, DELETE`。
- 同步更新 `drizzle/meta/_journal.json`（`idx: 50`、`tag: "0050_mcp_oauth_client_v1"`）、`src/db/schema/index.ts`（`mcpOauthClientV1`）及 `scripts/verify-migrations.ts`（预期表数升级至 91 个关键基线定义，校验通过 107 表）。

---

## 3. 后端能力升级

1. **通用预注册 OAuth 与 Google Workspace 适配**（[`src/mcp/oauth-config.ts`](../../src/mcp/oauth-config.ts)、[`src/mcp/oauth-discovery.ts`](../../src/mcp/oauth-discovery.ts)、[`src/mcp/oauth.ts`](../../src/mcp/oauth.ts)）：
   - 支持无 DCR 服务（如 Google Workspace Gmail MCP `https://gmailmcp.googleapis.com/mcp/v1`）配置 `preregistered_public`（PKCE S256 无 Secret）与 `preregistered_confidential`（Secret 使用 `SecretStore` AES-GCM 加密落库，DTO 仅暴露 `oauth_configured` / `oauth_mode` / `oauth_has_client_secret`）。
   - 规范化 `issuer` 尾斜杠；仅在 `provider_profile === 'google_workspace'` 且 `issuer === 'https://accounts.google.com'` 时放行 `token_endpoint` / `revocation_endpoint` 位于 `https://oauth2.googleapis.com`，同时对非 Google 资源保持同源 fail-closed 校验，并强制校验 Google Workspace 资源仅信任 `https://accounts.google.com`。
   - 对 Google Workspace 授权请求自动附加 `access_type=offline`、`include_granted_scopes=true`，仅在无现有 `refresh_token` 或用户显式触发 `forceConsent`（重新认证）时发送 `prompt=consent`，且不附带不兼容的 `resource` 参数。
   - Token 刷新未返回新 `refresh_token` 时保留既有 `refresh_token`；遇到 `invalid_grant` 或执行本地撤销时仅清除用户令牌并标记重授权，保留 `mcp_oauth_client_v1` 客户端配置，并在 Google 场景返回 `remote_revoke_url: "https://myaccount.google.com/permissions"` 供用户撤销云端授权。
2. **原子配置接口与安全测试**：
   - [`src/routes/mcp-server.ts`](../../src/routes/mcp-server.ts)、[`src/mcp/server-secret.ts`](../../src/mcp/server-secret.ts)、[`src/mcp/custom-headers.ts`](../../src/mcp/custom-headers.ts)、[`src/routes/dto.ts`](../../src/routes/dto.ts)：
   - 新增 `GET /api/v1/mcp-servers/oauth-meta`、`GET/PUT /api/v1/mcp-servers/:id/oauth/config`、`POST /api/v1/mcp-servers/config`、`PUT /api/v1/mcp-servers/:id/config`。
   - 保持 `Authorization` 请求头与 OAuth 客户端互斥（原子事务失败回滚）。
   - `POST /api/v1/mcp-servers/:id/test` 支持 `{ allow_disabled_probe: true }`：对已保存但未全局启用的连接进行只读探测（`server/discover` 或 `initialize` + 只读 `tools/list`）并返回协议与工具计数，同时维持数据库 `enabled === 0` 不变。
3. **MCP `2026-07-28` Stateless 模式与 MRTR 表单审批**（[`src/mcp/client.ts`](../../src/mcp/client.ts)、[`src/mcp/elicitation.ts`](../../src/mcp/elicitation.ts)、[`src/mcp/discovery.ts`](../../src/mcp/discovery.ts)、[`src/routes/tool-approval.ts`](../../src/routes/tool-approval.ts)）：
   - 对 `google_workspace` 端点或 `initialize` 返回 `-32601` 的端点自动切换至 `stateless` 模式，使用 `server/discover` 并按协议在 `params._meta` 中携带 `io.modelcontextprotocol/protocolVersion`（`2026-07-28`）、`clientInfo` 与 `clientCapabilities.elicitation.form`，禁止在超时/错误后自动重放存在副作用的 `tools/call`。
   - 支持 Google Workspace MRTR 交互审批：`resultType === "input_required"` 且为表单单字段枚举确认时，通过 `McpElicitationApprovalService`（120 秒 TTL，绑定 generation/agent/server/argumentsHash，暂停工具执行超时计时 `pauseTimeout`，审计日志脱敏不记录 `requestState` 与原文）经 SSE 事件 `tool.approval_required`（`kind: "mcp_elicitation"`）推送给前端；支持 `accept`（`ALLOW_ONCE` 等选项）、`decline`、`cancel`，上限 3 轮；超时或中断向远端发送 `cancel` 收尾。

---

## 4. 前端 UI 改版与遵循 `yanlan-ui-design` Skill 说明

遵循 `.agents/skills/yanlan-ui-design/SKILL.md` 及《视觉布局》《交互动效》《审查清单》规范，保持现有日记纸张色彩体系（`--paper: #f5f5f2`、`--ink: #393d42`、`--muted: #747971`、`--rule: #d9ddd6`）与用户输入草绿描边组件规范（`#F9FAF5` 底、1px `#A9C5AF` 边框、`#628C6A` 聚焦、4px 圆角、44px 触控高度、`#DCE9DC` 底部等宽主操作按钮）：

- **MCP 主页面减噪排版**（[`prototypes/diary-v1/app.js`](../../prototypes/diary-v1/app.js)、[`ui/diary/live.css`](../../ui/diary/live.css)）：
  - 在 `page()` 页面集合加入 `"servers"`，移除正文区重复的 `<h1>MCP 连接</h1>`、手绘下划线与副标题，仅保留顶部导航栏 `‹ 返回 / MCP 连接 / 🏠` 及下方“全局配置 + ＋ 添加连接”工具条。
  - 主行 `.mcp-connection-main` 严格双列对齐（左侧连接名称与一句话状态，隐藏行尾多余 `›`；右侧仅保留“启用”开关或紧凑 OAuth 按钮），发现失败/待配置提示通过全宽次行 `.mcp-connection-subrow` 展示并附“重新检查认证”，健康连接默认折叠隐藏次行。
  - 对 `.mcp-connection-row` 页面及 `mcp-editor`/`mcp-approval` 底部弹窗合理避让 `#floatingSpark` 悬浮宠，防止遮挡右侧操作或右上角关闭按钮。
- **统一底部半窗弹窗**（[`ui/diary/resources.js`](../../ui/diary/resources.js)、[`ui/diary/live.js`](../../ui/diary/live.js)）：
  - 统一“添加 MCP 连接”与“编辑 MCP 连接”到 `<dialog id="sheet" data-kind="mcp-editor">`：约 `60–68dvh`（390x844 实测 `0.64` 视口高度），顶部居中拖动把手，中部 `.mcp-sheet-scroll` 独立滚动，底部 `.mcp-sheet-footer` 固定等宽 `[ 保存连接 ][ 测试连接 ]` 并适配安全区与键盘弹起扩容（`84dvh`）。
  - 请求头 `Header Name` 右侧提供 `＋` / `×`（>=44px），`Header Value` 与 `Client Secret` 均提供明文/密文切换眼睛图标（仅对本次键入值生效，绝不回显服务端已存密钥），且在保存、关闭、Android 返回键（监听 `<dialog>` `close` 事件）、锁屏或登出时立即清空内存与 DOM 密钥输入并重置 `type="password"`。
  - 可折叠 `OAuth（可选）` 区域在 Gmail MCP URL 下自动展开常用 Scope 快捷芯片（默认最小权限 `gmail.readonly`），只读回调地址支持一键复制；新建保存后弹窗不关闭、原地平滑切换为编辑态，支持紧接着点击“OAuth 认证”或“测试连接”。
- **聊天中 MCP 交互审批卡片**（[`ui/diary/live.js`](../../ui/diary/live.js)）：
  - 接收 `tool.approval_required`（`kind: "mcp_elicitation"`）事件后弹出安全转义纯文本卡片（禁止原始 HTML 注入），主动作提供“允许一次 / 拒绝 / 取消”，持久化选项（如 `ALLOW_ALWAYS`）收敛于折叠 `<details>`；提交防连点；关闭卡片不丢失审批状态，在输入框上方保留“待确认 MCP 操作”轻量提示条并在 SSE 连接恢复或重进会话时经 `GET /tool-approvals?generation_id=...` 自动恢复。

### 前后对比截图

| 视图 | 改版前（Before） | 改版后（After） |
|---|---|---|
| 手机列表（390px） | ![before-list-mobile](./screenshots/before-list-mobile-390.png) | ![after-list-mobile](./screenshots/after-list-mobile-390.png) |
| 手机编辑（390px） | ![before-edit-mobile](./screenshots/before-edit-mobile-390.png) | ![after-edit-mobile](./screenshots/after-edit-mobile-390.png) |
| 手机 OAuth（390px） | — | ![after-oauth-mobile](./screenshots/after-oauth-mobile-390.png) |
| 桌面列表（1280px） | ![before-list-desktop](./screenshots/before-list-desktop-1280.png) | ![after-list-desktop](./screenshots/after-list-desktop-1280.png) |
| 桌面编辑（1280px） | ![before-edit-desktop](./screenshots/before-edit-desktop-1280.png) | ![after-edit-desktop](./screenshots/after-edit-desktop-1280.png) |
| 聊天确认卡片（390px） | — | ![after-approval-mobile](./screenshots/after-approval-mobile-390.png) |

---

## 5. Android 客户端与离线缓存隔离

- [`YanlanNativePlugin.kt`](../../apps/android-client/android/app/src/main/java/im/maomao/yanlan/YanlanNativePlugin.kt) 与 [`native.js`](../../apps/android-client/src/native.js)：新增仅允许 `https://` 且拒绝嵌入账号信息的 `openExternalUrl` 原生方法；`resumed` 触发 `yanlan:native-resumed` 供前端立即复查 OAuth 状态；`locked` 与退出时清理敏感编辑态。
- [`policy.js`](../../apps/android-client/src/policy.js) 与 [`NetworkPolicy.kt`](../../apps/android-client/android/app/src/main/java/im/maomao/yanlan/NetworkPolicy.kt)：离线响应缓存明确排除 `/oauth`、`/oauth-meta`、`/tool-approvals`、`/config` 及 `/headers`。
