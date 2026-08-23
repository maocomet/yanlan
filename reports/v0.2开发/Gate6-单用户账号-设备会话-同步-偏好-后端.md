# 檐岚 Yanlan v0.2 · Gate 6 后端报告 —— 单用户账号 · 设备会话 · 跨设备同步 · PWA Cache-Control

- 日期：2026-08-23
- 阶段：v0.2 开发任务书 Gate 6（P0）· **后端部分**（`ui/v6.html` 前端由另一 Codex 在独立分支实现，本报告不涉及）
- 基线：Gate 4b（410400f）已交付；本 Gate 在其上完成账号/会话/同步/偏好后端协议
- 范围：只交付可审查的本地代码与真实 DB E2E 证据；**不部署 VPS、不 tag、不 Release**；只新增向前 migration；不触碰 `ui/v6.html`

---

## 0. 本 Gate 定位（对照任务书 §8.3 / §8.4 / §8.5）

任务书 Gate 6 分三层：
- **§8.3 单用户账号与长期设备会话**（后端，本报告）；
- **§8.4 聊天/设置跨设备同步**（后端协议，本报告；前端消费由另一 Codex 负责）；
- **§8.5 PWA**（本 Gate 只做**后端 Cache-Control**；前端 manifest / Service Worker 不在本轮）。

---

## 1. 完成清单（对照任务书 §8.3 / §8.4 / §8.5）

### §8.3 单用户账号与长期设备会话

- ☑ 只保留一个云端账号，不开放注册/邀请/团队；`POST /api/v1/auth/setup` 仅首次初始化（已存在 → 409 `account_already_exists`）。
- ☑ 云端密码只设置一次；后端 `scrypt` 抗暴力哈希（`src/auth/password.ts`：`scrypt$N$r$p$salthex$hashhex`，N=16384/r=8/p=1，随机 16B salt，恒定时间比较）。新设备登录无需重设密码。
- ☑ 登录签发随机长期 device session（30 天，`SESSION_TTL_SECONDS` 配置，refresh 滚动续期）；服务端只存 token 的 SHA-256 哈希（`device_session.token_hash`）。
- ☑ 浏览器 `HttpOnly + Secure + SameSite=Strict` cookie（`yanlan_session`；Secure 在 production 默认开启，`COOKIE_SECURE` 可覆盖）；长期 token 不进 localStorage（cookie 由服务端 Set-Cookie 下发，API 只返回设备元数据）。
- ☑ `POST /auth/login`、`POST /auth/refresh`、`POST /auth/logout`、`GET /auth/devices`、`DELETE /auth/devices/:id`、`GET /auth/session`。
- ☑ 登录/恢复限流（`AUTH_RATE_LIMIT_PER_MINUTE`，按「来源 IP + 账号」独立滑动窗口）；恒定时间比较；统一 `invalid_credentials`（**不枚举账号**——无账号也走 verify 返回 false）；审计 login/refresh/logout/device_revoke/setup/recover 全量落 `audit_log`。
- ☑ Origin/CSRF 纵深：SameSite=Strict cookie（跨站请求不携带）+ 无跨域 CORS + 服务端不信任任意 Origin。
- ☑ 一次性恢复码（26 字符 Crockford Base32，仅存 SHA-256 哈希，消费后清空）+ 管理员 CLI 恢复（`scripts/account.ts`：create-account / reset-password / generate-recovery / revoke-sessions / list-sessions，离线直连 DB）；恢复成功后吊销全部旧设备。

### §8.4 聊天和设置跨设备同步

- ☑ 后端 DB 是唯一真相源（沿用既有表 + 新增 `user_preferences`；Provider/MCP 不返回 Secret）。
- ☑ `GET /api/v1/sync/bootstrap`：Agent 摘要 / 会话列表+消息数 / 共享偏好 / Provider·MCP 脱敏状态（configured/needs_authorization）/ 设备列表，含 `wall`。
- ☑ `GET /api/v1/sync/changes?since=<ISO>`：watermark 增量（只返回 `updated_at > since`），**幂等重放**（replace-by-id），`since` 早于保留窗口（`SYNC_RETENTION_SECONDS`）或非法 → `reset=true` 全量重拉。
- ☑ `GET/PUT /api/v1/me/preferences`：version + ETag（`v<N>`）+ If-Match 防覆盖（不匹配 → 409 `version_conflict`）；`merge=true` 深合并（localStorage 一次性迁移协议，失败可重试不丢本地值）。
- ☑ `sync.updated` SSE 失效通知：`GET /api/v1/sync/events`（`src/sse/global-bus.ts` 全局总线 + `src/routes/sync.ts`）；写路由（会话/消息/编辑/Agent/偏好）经 `syncNotifier.bump()` 广播，事件只含 `{ wall }`，**不携带正文或字节**；断线重连后客户端重新 bootstrap/changes（幂等）。
- ☑ localStorage 迁移所需后端协议：preferences GET/PUT + version/If-Match + merge 即协议面（前端侧迁移在另一 Codex 分支）。
- ☑ Provider/MCP 只返回「已配置/需授权」：`provider_connections` / `mcp_servers` DTO 只含 `configured`、`needs_authorization`、状态与时间戳，**绝不返回 api_key / token / 明文**。
- ☑ 冲突策略：消息只追加（`conversation_seq` 单调，既有）；偏好按 version（If-Match → 409）；删除使用 tombstone/软删（`conversation.deleted_at` / `message.deleted_at` / `device_session.revoked_at`，既有软删语义沿用）。

### §8.5 PWA（后端部分）

- ☑ `src/server/plugins/cache-control.ts`：所有 `/api/` 响应若无显式 Cache-Control 则 `Cache-Control: no-store` + `X-Content-Type-Options: nosniff`（API JSON、认证、Provider、MCP、同步、偏好均不进入 Service Worker/公共缓存）；路由已显式设置（附件 `private`、SSE `no-cache`）则保留——均满足「不入公共/共享缓存」。
- ☐ 前端 manifest / Service Worker：**未实现**（`ui/v6.html` 前端由另一 Codex 分支负责，本轮明确不做）。

---

## 2. 关键实现说明

### 2.1 认证链（`src/server/plugins/auth.ts` + `src/auth/*`）

```
Bearer AUTH_TOKEN（旧版 API 客户端 / 旧 cookie=AUTH_TOKEN 兼容）
  或
yanlan_session cookie ── SHA-256 ──> device_session.token_hash 查找（未撤销+未过期）
    └── 有效 → request.deviceSession 装饰（供需会话端点）
```
- 公开端点（免认证）：`/api/v1/auth/{setup,login,refresh,logout,recover}`（`PUBLIC_AUTH_PATHS`）。
- cookie 存在但会话无效/撤销/过期 → 明确 401 `session_invalid`（区别于无凭证的 `authentication_error`）。

### 2.2 密码与恢复码（`src/auth/password.ts`）

- `hashPassword`：scrypt + 随机 salt，参数编码进哈希串（算法版本可升级）。
- `verifyPassword`：恒定时间比较；格式损坏 → false（fail-safe，不泄漏）。
- 恢复码：26 字符（约 130bit 熵），服务端只存 SHA-256；消费原子（`consumeRecoveryCode` WHERE hash IS NOT NULL）。

### 2.3 同步协议（`src/sync/sync-service.ts`）

- `wall` = `max(ai_actor/conversation/provider_connection/mcp_server.updated_at)`（跨关键实体聚合，单用户量小）。
- `changes(since)`：`reset = wall - since > retention` 或 `since` 远超前；reset → 全量；否则各实体 `updated_at > since` 增量。
- `next_since` = 本次返回实体中最大 updated_at（客户端下次 `since`）；幂等重放（同一 since → 相同实体集）。
- 偏好变更随 `user_preferences.updated_at` 纳入 delta；`devices` 只在 bootstrap 返回（含 `is_current`）。

### 2.4 冲突策略（任务书 §8.4 明确项）

| 实体 | 策略 | 实现 |
|---|---|---|
| 消息 | 只追加 | `conversation_seq` 单调（既有） |
| 偏好 | 按 version 防覆盖 | PUT + If-Match/`version` → 409 `version_conflict` |
| 删除 | tombstone/软删 | `deleted_at` / `revoked_at`（既有 + 设备会话） |

---

## 3. 新 / 变更 API（请求/响应要点）

### 认证
- `POST /api/v1/auth/setup` `{username, password(≥10)}` → 201 `{account:{id,username}, recovery_code}`（恢复码仅此一次）。
- `POST /api/v1/auth/login` `{username, password}` → 200 `{authenticated, user, device}` + Set-Cookie `yanlan_session`。
- `POST /api/v1/auth/refresh`（cookie）→ 200 `{authenticated, expires_at}`（滚动续期）。
- `POST /api/v1/auth/logout`（cookie）→ 200（撤销当前设备 + 清 cookie）。
- `GET /api/v1/auth/session`（需会话）→ `{authenticated, device_id}`。
- `GET /api/v1/auth/devices`（需会话）→ `{devices:[{id,label,user_agent,ip_address,created_at,last_seen_at,expires_at,revoked_at,is_current}]}`（无 token_hash）。
- `DELETE /api/v1/auth/devices/:id`（需会话）→ 200（撤销；不属本账号 → 404 `device_not_found`）。
- `POST /api/v1/auth/recover` `{username, recovery_code, new_password}` → 200 `{recovered, user, revoked_sessions}`（重置密码 + 吊销全部设备 + 签发新会话）。

### 同步 / 偏好
- `GET /api/v1/sync/bootstrap`（需会话）→ `{sync:{wall, agents, conversations(含 message_count), preferences, providers, mcps, devices}}`。
- `GET /api/v1/sync/changes?since=<ISO>`（需会话）→ `{sync:{reset, wall, next_since, agents, conversations, preferences, providers, mcps}}`。
- `GET /api/v1/sync/events`（需会话，SSE）→ `sync.updated {wall}` / `ping`。
- `GET /api/v1/me/preferences`（需会话）→ `{preferences:{version, etag, data, updated_at}|null}` + `ETag` 头。
- `PUT /api/v1/me/preferences`（需会话）`{data, merge?}` + `If-Match:"v<N>"` → 200（version+1）；版本不匹配 → 409 `version_conflict`。

### 新错误码
`invalid_credentials`(401) / `account_setup_required`(403) / `account_already_exists`(409) / `session_invalid`(401) / `session_revoked`(401) / `device_not_found`(404) / `recovery_code_invalid`(401) / `version_conflict`(409)。

---

## 4. Migration（0007，只新增向前）

`drizzle/0007_ancient_luckman.sql`（drizzle-kit generate 生成）+ `meta/0007_snapshot.json` + `meta/_journal.json` 追加：

| 表 | 关键列 / 约束 |
|---|---|
| `user_account` | `username` UNIQUE、`password_hash`、`password_algorithm`(default 'scrypt')、`recovery_code_hash`、`recovery_created_at` |
| `device_session` | `user_id` FK CASCADE、`token_hash` UNIQUE、`label/user_agent/ip_address`、`expires_at`、`revoked_at`(tombstone) |
| `user_preferences` | `user_id` PK FK CASCADE、`data` jsonb、`version` CHECK(>0)、`updated_at` |

- 空库全量可执行；v0.1/既有库升级：仅新增 3 表 + 索引/CHECK，不改任何既有表/列/FK（向前兼容）。
- `tests/schema.test.ts` TABLE_COUNT 27→30；`scripts/verify-migrations.ts` 同步 + 新表索引/CHECK 抽查。
- 已在真实 `chat_backend_test` 应用（见 §5）。

---

## 5. 测试命令与真实结果

### 5.1 静态检查

| 命令 | 结果 |
|---|---|
| `npm run typecheck` | ✅ exit 0 |
| `npm run build`（main） | ✅ exit 0 |
| `npm run build:scripts`（含 `scripts/account.ts`） | ✅ exit 0 |
| `npm run lint`（本 Gate 文件子集） | ✅ 0 error |

### 5.2 非 DB 单元（`SKIP_DB_TESTS=1` 全量回归）

```
Test Files  44 passed | 40 skipped (84)
     Tests  424 passed | 452 skipped (876)
```
新增 `tests/gate6-password.unit.test.ts`：**8/8 通过**（scrypt 往返/错密码/坏格式/参数异常/恢复码）。

### 5.3 DB E2E（真实 `chat_backend_test`，`TEST_DB_SSH_HOST=fuxia-vps` 隧道；0007 已应用）

```
$ TEST_DB_SSH_HOST=fuxia-vps npx vitest run tests/gate6-account-sync.e2e.test.ts --no-file-parallelism
Test Files  1 passed (1) ; Tests  10 passed (10)
```
覆盖：
1. setup → login（cookie）→ devices → 撤销 → 已撤销设备立即 401 `session_invalid`；
2. 登录失败统一 `invalid_credentials`（未知账号同码，不枚举）；
3. 登录限流 429（`AUTH_RATE_LIMIT_PER_MINUTE`）；
4. refresh 滚动续期；
5. recover 一次性恢复码：重置密码 + 吊销全部设备 + 恢复码不可复用；
6. preferences：GET null → PUT + merge → If-Match 409 `version_conflict` → ETag；
7. sync/bootstrap 快照（Agent/会话+消息数/Provider·MCP 脱敏/设备）；
8. sync/changes 增量 → 幂等重放 → since 过期 reset；
9. 消息写入触发 `sync.updated`（经 `APP_SYNC_NOTIFIER` 总线）；
10. `/api/` 响应 `Cache-Control: no-store` + `nosniff`。

### 5.4 DB 回归（受影响套件，真实测试库）

```
$ TEST_DB_SSH_HOST=fuxia-vps npx vitest run tests/gate4b-provider-multimodal.e2e.test.ts tests/gate6-account-sync.e2e.test.ts
Test Files  2 passed (2) ; Tests  13 passed (13)        # Gate 4b + Gate 6 同时绿

$ TEST_DB_SSH_HOST=fuxia-vps npx vitest run tests/attachment-route.test.ts tests/avatar-route.test.ts --no-file-parallelism
Test Files  2 passed (2) ; Tests  35 passed (35)        # cache-control 未破坏附件/头像既有头

$ TEST_DB_SSH_HOST=fuxia-vps npx vitest run tests/provider-connection.test.ts tests/agent-runtime-config.test.ts --no-file-parallelism
2 文件通过                                            # auth 插件（Bearer + cookie）未破坏既有 API

$ TEST_DB_SSH_HOST=fuxia-vps npx vitest run tests/sse.test.ts --no-file-parallelism
Test Files  1 passed (1) ; Tests  17 passed (17)        # SSE 回归（单跑；合跑会因隧道抖动偶发超时，见 §6）
```

### 5.5 退出码

| 命令 | 退出码 |
|---|---|
| typecheck / build / build:scripts | 0 |
| Gate 6 E2E 10 条（vitest run） | 0 |
| 非 DB 424 条 | 0 |
| DB 回归（Gate4b+Gate6 13 / 附件头像 35 / provider+agent） | 0 |

### 5.6 【未执行】项

- `verify:migrations`（空库全量 + v0.1 升级）：`chat_backend` role 无 CREATEDB（既往已知限制），归 Gate 8 由 VPS 宿主复核；0007 已在真实 `chat_backend_test` 应用并验证 3 表存在。
- `scripts/account.ts` 的 VPS 真实使用（管理员 CLI 恢复）：API recover 路径已 E2E 覆盖；CLI 为同仓储薄封装，运行时按任务书属人工门禁。
- 前端 manifest / Service Worker：不在本轮（另一 Codex 分支）。

---

## 6. 已知限制（交付自检）

1. **VPS SSH 间歇不可达**（进度汇报已记录）：DB 测试合跑偶发 `ECONNREFUSED 5433` / 超时；均已单跑/重跑确认通过，非代码回归。
2. **单用户假设**：sync/bootstrap 的 `devices()` 不按 user 过滤（单账号下所有设备同属一用户）；`sync/changes` 的 `wall` 跨实体聚合（单用户量小，可接受）。
3. **SSE `sync.updated` 为内存推送**：不持久化、无补播——断线客户端重连后主动 bootstrap/changes（幂等），符合「通知不携带正文、前台恢复可短轮询」语义。
4. **auth.ts 为延续用户工作修改**：`src/server/plugins/auth.ts`（用户未提交文件）被延伸支持设备会话 + 公开认证路径，`/app` 豁免与 cookie 兼容保留；随本 Gate 提交（报告已注明）。
5. **app.ts 选择性暂存**：仅提交 Gate 6 hunks；用户 `registerAppUiRoutes`（`ui.ts` / `/app` 路由）保持未提交。
6. **未部署**：遵守「不部署 VPS、不 tag、不 Release」。

---

## 7. 完成签字区（任务书 §10.2）

| 角色 | 姓名 / 模型 | 日期 | 结论 |
|---|---|---|---|
| 实现 | DeepSeek | 2026-08-23 | ☑ 完成（Gate 6 后端） |
| 审查 | Codex | — | ☐ 待审查 |
| 确认 | 用户 | — | ☐ 待确认 |
