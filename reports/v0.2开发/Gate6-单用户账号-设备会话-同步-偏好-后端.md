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

## 0.8 Gate 6 测试基础设施收尾（`codex/gate6-test-infra`）

| 项目 | 收尾结果 |
|---|---|
| beforeAll 失败后 teardown | 审查全部同类 DB 测试：48 处 pool close 中，1 处原本已有 `t !== undefined` 守卫，其余 47 处改为只关闭成功创建的 pool。后续复查所有本轮触及的 afterAll/afterEach，为 `tempDir` / `dir` / 共享 app 补充赋值守卫，已有 Mock 守卫保留。`createTestDb` 失败时保留原始错误。 |
| SSH 隧道前置 | `TEST_DB_SSH_HOST` 仍只读取远程环境，不管理 tunnel。读取远程配置前先跨 Windows/Linux 探测 `127.0.0.1:5433`；不可连时 fail-fast，只提示显式 `ssh -N -o ExitOnForwardFailure=yes -L ...`。不打印 `DATABASE_URL`、口令或 `/etc/yanlan.env` 正文。 |
| generation-lifecycle 收尾 | `waitAllActiveTerminal` 超时明确失败；active 行若 ID 属于 `generationsByApp` 跟踪集合，即使仍为 `pending/startedAt=null` 也必须收尾。abort 不再跳过 tracked pending；app close 后删除对应 map 项。只排除未跟踪且 `startedAt=null` 的手工行。 |

---

## 0.7 Codex 复审修复（第三轮，独立 commit `feat(gate6)` 复审版 R3）

| 审查点 | 修复 |
|---|---|
| **R3-1 MCP 删除 + tombstone 原子化** | `DELETE /mcp-servers/:id` 改为**同一事务**（`deps.tx.tx`）：`findById → delete → sync_tombstone.record → audit`，任一失败整体回滚（不留下「实体已删除但无 tombstone」的永久不同步）；tombstone 用 tx client 构造（必写，非可选 dep）；commit 后才 `discovery.unregister` + `syncNotifier.bump` + 204。`mcpRouteTestHooks.beforeCommit` 提供失败注入 E2E（事务回滚：MCP 仍存在 + 无 tombstone + 无通知） |
| **R3-2 External Runtime test 写路径通知** | `POST /external-runtimes/:id/test` 的 `testConnection` 会把 status（ok/error）写回 DB——成功写回 + 审计后 `syncNotifier.bump()`；DB/审计失败（抛错）不通知。测试覆盖 testConnection（而非仅 create） |
| **R3-3 generation-lifecycle 测试收尾** | ① `TEST_ASYNC_TERMINAL_TIMEOUT_MS` 环境感知终态等待；② `TEST_SSE_READ_TIMEOUT_MS` 环境感知 SSE 读取窗口；③ afterEach 等待 `startedAt` 非空或 ID 已跟踪的所有 active Generation，因此 pending 竞态不会被漏掉；超时明确失败并走真实 abort 路径尽力收尾。**单跑 16/16（真实 PostgreSQL）** |

---

## 0.6 Codex 复审修复（第二轮，独立 commit `feat(gate6)` 复审版）

| 审查点 | 修复 |
|---|---|
| **P0-1 setup 首次初始化授权** | `POST /auth/setup` 要求 **bootstrap 凭证**（复用 `AUTH_TOKEN` 或独立 `BOOTSTRAP_SECRET`，恒定时间比较）；浏览器匿名请求无法抢先 setup；初始化后统一 409（不泄漏凭证校验）；DB singleton（0008）仍为并发第二道防线 |
| **P0-2 Generation lifecycle 事务自锁** | `completeMessage` 事务内改用 **`new ConversationRepository(client).touch()`**（tx client），移除外层 `conversationRepo` dep——不再让外层连接等本事务持有的会话锁（实测无 Lock wait；全链路 lifecycle 测试 25s 通过） |
| **P1-1 恢复码校验与消费竞态** | `consumeRecoveryCode(id, expectedHash)` **原子条件消费**（`WHERE id=? AND recovery_code_hash=?`）；事务内比较本次验证的 hash，验证后轮换 → 旧码 0 行拒绝 |
| **P1-2 增量同步删除 tombstone** | 新增 `sync_tombstone` 表（migration 0009 + 唯一索引 0010）；MCP 硬删除写 tombstone；`sync/changes` 返回 `deleted[{entity_type,entity_id}]`；`wall/next_since` 纳入 tombstone；replace-by-id + deletion 正确收敛 |
| **P1-3 sync.updated 覆盖全部写路径** | `external-runtime-config`、`agent-mcp-link` 路由注入 `syncNotifier`；全部成功写路径（会话/消息/编辑/Agent/偏好/附件/Provider/MCP/runtime-config/External/Agent-MCP-link/Generation lifecycle）均在**事务提交成功后** bump；失败/校验错误不通知 |
| **P2 偏好首次创建并发** | `createFirst` 用 `ON CONFLICT DO NOTHING`；并发两个「无既有行」请求 → 一个成功一个 409 `version_conflict`（非 500）+ 当前版本 |

**新增测试**（`tests/gate6-account-sync.e2e.test.ts` 22 条）：P0-1 凭证拒绝/成功/并发/统一 409；P1-1 轮换后旧码不能消费；P1-2 bootstrap→删除→changes 返回 deleted；P1-3 External/Agent-MCP-link 成功通知 + 失败不通知；P2 首次并发 200+409。

---

## 0.5 Codex 审查修复（第一轮，独立 commit `feat(gate6)` 修复版）

按 Codex 审查逐条修复（新 migration 0008；不改 0007 / 旧 migration）：

| 审查点 | 修复 |
|---|---|
| 公开 setup 抢占 / DB singleton | `user_account` 加 **partial unique index `(true)`**（migration 0008）；并发第二个 setup → 23505 → 409 `account_already_exists`（`AuthService.setupAccount`） |
| 恢复流程事务化 | recover 委托 `AuthService.recoverAccount`：**消费恢复码 + 重置密码 + 吊销设备 + 签发会话同一事务**，任一步失败整体回滚（恢复码不被消耗）；注入 `recoverRepoFactory` 供失败注入测试 |
| 偏好原子 CAS + 强制版本 | `UserPreferencesRepository.putAtomic`：`UPDATE ... WHERE version = expected SET version = version + 1 RETURNING`（原子 CAS）；既有行更新**强制 If-Match/version**（缺省 → 409）；首次写入才免版本 |
| Cookie 写请求 Origin/CSRF | 新增 `applyOriginCheck`：非 GET `/api/` 校验 `Origin` 与 `Host` 同源 + `Sec-Fetch-Site != cross-site`；不匹配 403 `forbidden`（与 SameSite=Strict 纵深） |
| 防枚举 dummy scrypt / 独立 IP·账号限流 | 登录/恢复账号不存在时对 `DUMMY_PASSWORD_HASH` 跑 `verifyPassword`（恒定时间防枚举）；限流拆**独立 IP 桶 + 独立账号桶**（轮换账号打 IP 或被多 IP 打同账号都会被拦） |
| 完整同步游标 / 所有写路径通知 | `wall()`/`changes()` 纳入 `agent_profile` + `user_preferences`；Agent delta 检查 profile `updated_at`；消息编辑/删除、assistant 消息落库**推进 conversation.updated_at**（`ConversationRepository.touch`）；syncNotifier 注入全部写路径（会话/消息/编辑/Agent/偏好/附件/Provider/MCP/runtime-config/Generation lifecycle） |
| MCP needs_authorization 语义 | 改为「需认证（auth_type != none）**且未配置 token**（auth_token_ref 为空）」；已配置 token 视为已配置 |

**新增并发与失败注入测试**（`tests/gate6-account-sync.e2e.test.ts`）：并发 setup（一个 201 一个 409）、并发 preferences CAS（同版本一个 200 一个 409）、Origin/CSRF 403、recover 事务回滚失败注入、无效恢复码不消耗。见 §5。

---

## 1. 完成清单（对照任务书 §8.3 / §8.4 / §8.5）

### §8.3 单用户账号与长期设备会话

- ☑ 只保留一个云端账号，不开放注册/邀请/团队；`POST /api/v1/auth/setup` 仅首次初始化，且 **要求 bootstrap 凭证**（复用 `AUTH_TOKEN` 或 `BOOTSTRAP_SECRET`，P0-1）；已存在 → 统一 409 `account_already_exists`。
- ☑ 云端密码只设置一次；后端 `scrypt` 抗暴力哈希（`src/auth/password.ts`：`scrypt$N$r$p$salthex$hashhex`，N=16384/r=8/p=1，随机 16B salt，恒定时间比较）。新设备登录无需重设密码。
- ☑ 登录签发随机长期 device session（30 天，`SESSION_TTL_SECONDS` 配置，refresh 滚动续期）；服务端只存 token 的 SHA-256 哈希（`device_session.token_hash`）。
- ☑ 浏览器 `HttpOnly + Secure + SameSite=Strict` cookie（`yanlan_session`；Secure 在 production 默认开启，`COOKIE_SECURE` 可覆盖）；长期 token 不进 localStorage（cookie 由服务端 Set-Cookie 下发，API 只返回设备元数据）。
- ☑ `POST /auth/login`、`POST /auth/refresh`、`POST /auth/logout`、`GET /auth/devices`、`DELETE /auth/devices/:id`、`GET /auth/session`。
- ☑ 登录/恢复限流（`AUTH_RATE_LIMIT_PER_MINUTE`，**独立 IP 桶 + 独立账号桶**，轮换账号打 IP / 多 IP 打同账号都会被拦）；恒定时间比较；统一 `invalid_credentials`（**不枚举账号**——账号不存在时对 dummy scrypt 跑 verify，时序一致）；审计 login/refresh/logout/device_revoke/setup/recover 全量落 `audit_log`。
- ☑ Origin/CSRF：SameSite=Strict cookie（纵深）+ **`applyOriginCheck` 显式校验非 GET /api/ 的 Origin 与 Host 同源、拒绝 Sec-Fetch-Site=cross-site**（403 forbidden）。
- ☑ 一次性恢复码（26 字符 Crockford Base32，仅存 SHA-256 哈希，消费后清空）+ 管理员 CLI 恢复（`scripts/account.ts`：create-account / reset-password / generate-recovery / revoke-sessions / list-sessions，离线直连 DB）；恢复流程**事务化**（`AuthService.recoverAccount`：消费码+重置密码+吊销设备+签发会话同一事务，任一步失败整体回滚）。

### §8.4 聊天和设置跨设备同步

- ☑ 后端 DB 是唯一真相源（沿用既有表 + 新增 `user_preferences`；Provider/MCP 不返回 Secret）。
- ☑ `GET /api/v1/sync/bootstrap`：Agent 摘要 / 会话列表+消息数 / 共享偏好 / Provider·MCP 脱敏状态（configured/needs_authorization）/ 设备列表，含 `wall`。
- ☑ `GET /api/v1/sync/changes?since=<ISO>`：watermark 增量（`updated_at > since`，完整游标——含 `agent_profile`、`user_preferences` 与 `sync_tombstone`；消息编辑/删除/assistant 落库推进 `conversation.updated_at`），**幂等重放**（replace-by-id），**硬删除返回 `deleted[]`**（P1-2，另一设备据此收敛本地删除）；`since` 早于保留窗口（`SYNC_RETENTION_SECONDS`）或非法 → `reset=true` 全量重拉。
- ☑ `GET/PUT /api/v1/me/preferences`：version + ETag（`v<N>`）+ **原子 CAS**（`UPDATE ... WHERE version = expected SET version = version + 1`，并发同版本只有一个成功）；**强制版本**（既有行更新必须带 If-Match/version，缺省 → 409）；`merge=true` 深合并（localStorage 一次性迁移协议，失败可重试不丢本地值）。
- ☑ `sync.updated` SSE 失效通知：`GET /api/v1/sync/events`（`src/sse/global-bus.ts` 全局总线 + `src/routes/sync.ts`）；**全部写路径**（会话/消息/编辑/Agent/偏好/附件/Provider/MCP/runtime-config/Generation lifecycle）经 `syncNotifier.bump()` 广播，事件只含 `{ wall }`，**不携带正文或字节**；断线重连后客户端重新 bootstrap/changes（幂等）。
- ☑ localStorage 迁移所需后端协议：preferences GET/PUT + version/If-Match + merge 即协议面（前端侧迁移在另一 Codex 分支）。
- ☑ Provider/MCP 只返回「已配置/需授权」：`provider_connections` / `mcp_servers` DTO 只含 `configured`、`needs_authorization`、状态与时间戳，**绝不返回 api_key / token / 明文**；MCP `needs_authorization` = 需认证（auth_type != none）**且未配置 token**（auth_token_ref 为空）。
- ☑ 冲突策略：消息只追加（`conversation_seq` 单调，既有）；偏好按 version（原子 CAS + If-Match → 409）；删除使用 tombstone/软删（`conversation.deleted_at` / `message.deleted_at` / `device_session.revoked_at`，既有软删语义沿用）。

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
- **防枚举**：`DUMMY_PASSWORD_HASH`（预计算合法 scrypt 串）——账号不存在时对提交密码跑 verify，使「账号存在/不存在」响应时间一致（配合统一 `invalid_credentials`）。
- 恢复码：26 字符（约 130bit 熵），服务端只存 SHA-256；消费原子（`consumeRecoveryCode` WHERE hash IS NOT NULL）；**recover 全流程事务化**（见 §0.5）。

### 2.3 同步协议（`src/sync/sync-service.ts`）

- `wall` = `max(ai_actor/conversation/provider_connection/mcp_server.updated_at)`（跨关键实体聚合，单用户量小）。
- `changes(since)`：`reset = wall - since > retention` 或 `since` 远超前；reset → 全量；否则各实体 `updated_at > since` 增量。
- `next_since` = 本次返回实体中最大 updated_at（客户端下次 `since`）；幂等重放（同一 since → 相同实体集）。
- 偏好变更随 `user_preferences.updated_at` 纳入 delta；`devices` 只在 bootstrap 返回（含 `is_current`）。

### 2.4 冲突策略（任务书 §8.4 明确项）

| 实体 | 策略 | 实现 |
|---|---|---|
| 消息 | 只追加 | `conversation_seq` 单调（既有）；编辑/删除/assistant 落库推进 `conversation.updated_at`（同步游标） |
| 偏好 | 按 version 防覆盖（原子 CAS + 强制版本） | `UPDATE ... WHERE version = expected SET version = version + 1 RETURNING`；既有行更新必须带 If-Match/version → 409 `version_conflict` |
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

## 4. Migration（0007–0010，只新增向前）

`drizzle/0007_ancient_luckman.sql` + `0008_nice_giant_girl.sql` + `0009_unique_excalibur.sql` + `0010_marvelous_gladiator.sql`（均 drizzle-kit generate）+ 各自 snapshot + `meta/_journal.json` 追加：

| 表 / 索引 | 关键列 / 约束 |
|---|---|
| `user_account`（0007） | `username` UNIQUE、`password_hash`、`password_algorithm`(default 'scrypt')、`recovery_code_hash`、`recovery_created_at` |
| `device_session`（0007） | `user_id` FK CASCADE、`token_hash` UNIQUE、`label/user_agent/ip_address`、`expires_at`、`revoked_at`(tombstone) |
| `user_preferences`（0007） | `user_id` PK FK CASCADE、`data` jsonb、`version` CHECK(>0)、`updated_at` |
| `user_account_singleton_idx`（0008） | **partial unique index `(true)`** —— 单用户 DB 级 singleton（并发第二道防线） |
| `sync_tombstone`（0009） | `entity_type` + `entity_id` + `deleted_at`（硬删除实体的删除记录，P1-2） |
| `sync_tombstone_entity_uq`（0010） | `(entity_type, entity_id)` 唯一 —— record 幂等（重复删除更新 deleted_at） |

- 空库全量可执行；v0.1/既有库升级：仅新增表/索引/CHECK，不改任何既有表/列/FK（向前兼容）。
- `tests/schema.test.ts` TABLE_COUNT 27→31；`scripts/verify-migrations.ts` 同步 + 新表索引/CHECK 抽查。
- 已在真实 `chat_backend_test` 应用（0007–0010，见 §5）。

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

### 5.3 真实 DB 测试顺序（显式 SSH tunnel 前置）

`TEST_DB_SSH_HOST` **不会创建 SSH tunnel**。必须按以下顺序使用两个终端。

终端 A（先启动，保持运行）：

```text
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:5433:127.0.0.1:5432 fuxia-vps
```

终端 B（PowerShell）：

```powershell
$env:TEST_DB_SSH_HOST='fuxia-vps'
$env:TEST_ASYNC_TERMINAL_TIMEOUT_MS='60000'
$env:TEST_SSE_READ_TIMEOUT_MS='20000'

npx vitest run tests/gate6-account-sync.e2e.test.ts --no-file-parallelism
npx vitest run tests/generation-lifecycle.test.ts --no-file-parallelism
```

两个测试完成后，回到终端 A 按 `Ctrl+C` 关闭 tunnel。全过程不记录完整远程 IP、`DATABASE_URL` 或任何 Secret。

#### 无 tunnel 失败验证

```powershell
$env:TEST_DB_SSH_HOST='fuxia-vps'
npx vitest run tests/gate6-account-sync.e2e.test.ts tests/generation-lifecycle.test.ts --no-file-parallelism
```

- 结果：exit `1`；2 个 suite 在 collect 前失败，`Tests no tests`。
- 复验结果：Vitest `6.38s`；外部秒表 `8.237s`；exit `1`。
- 唯一核心错误：`SSH 数据库隧道未就绪：127.0.0.1:5433 不可连接`，并给出终端 A 命令及 `Ctrl+C` 收尾提示。
- 未出现 `TypeError: Cannot read properties of undefined (reading 'pool')`，未打印连接串、口令或远程环境正文。

#### beforeAll 内建库失败的真实 teardown 验证

使用本机关闭端口和明确假凭据，数据库名仍为 `chat_backend_test`；这使 `resolveTestDatabaseUrl` 成功，但 `createTestDb` 在 beforeAll 内失败。本验证不读取 SSH 配置，不连接 VPS。

```powershell
$env:TEST_DATABASE_URL='postgresql://fake_user:fake_password@127.0.0.1:1/chat_backend_test'
npx vitest run tests/attachment-route.test.ts tests/attachment-service.test.ts tests/avatar-route.test.ts tests/avatar-tools.test.ts tests/gate9-e2e.test.ts tests/rate-limit.test.ts tests/provider-model-route.test.ts tests/gate6-account-sync.e2e.test.ts tests/generation-lifecycle.test.ts --no-file-parallelism
```

- 结果：9 个 DB suite 均只报原始 `connect ECONNREFUSED 127.0.0.1:1`；exit `1`。
- 混合文件中的非 DB 单测仍为 18 passed；DB 用例 124 skipped。
- 耗时：Vitest `44.26s`；外部秒表 `45.925s`。
- 未出现 undefined `tempDir` / `dir` / `app` / `t.pool` 或其他 teardown 二次异常；未使用或输出真实凭据。

#### Gate 6 E2E 真实结果

```text
Test Files  1 passed (1)
Tests       24 passed (24)
Duration    99.92s (Vitest) / 101.409s (external stopwatch)
Exit code   0
```

覆盖（含三轮 Codex 审查修复的新增用例）：
1. setup → login（cookie）→ devices → 撤销 → 已撤销设备立即 401 `session_invalid`；
2. 登录失败统一 `invalid_credentials`（未知账号同码，不枚举）；
3. 登录限流 429（`AUTH_RATE_LIMIT_PER_MINUTE`，独立 IP + 账号桶）；
4. refresh 滚动续期；
5. recover 一次性恢复码：重置密码 + 吊销全部设备 + 恢复码不可复用（事务化）；
6. **P0-1 setup bootstrap 凭证：无凭证/错误凭证 403，正确凭证 201**；
7. **P0-1 并发正确 setup：一个 201 一个 409；初始化后再调统一 409**；
8. **Cookie 写请求 Origin/CSRF：Origin 不匹配 / Sec-Fetch-Site=cross-site → 403**；
9. **recover 失败注入：事务中途抛错 → 恢复码不被消耗、旧密码仍有效（回滚）**；
10. **无效恢复码不消耗（前后 recovery_code_hash 一致）**；
11. **P1-1 恢复码原子条件消费：验证后轮换 → 旧码不能消费新码，新码仍可用**；
12. preferences：GET null → PUT 创建 v1 → **强制版本（无 If-Match 409）** → merge → **原子 CAS 409** → ETag；
13. **并发 preferences CAS：同版本两个 PUT 一个 200 一个 409**；
14. sync/bootstrap 快照（Agent/会话+消息数/Provider·MCP 脱敏/设备）；
15. **MCP needs_authorization 语义：仅「需认证且未配置 token」为 true；不返回 auth_token_ref**；
16. **P1-2 MCP 硬删除 tombstone：bootstrap → DELETE → changes 返回 deleted ID 供收敛**；
17. **P1-3 External Runtime 成功写触发通知；失败/校验错误不通知**；
18. **P1-3 Agent–MCP Link 成功写触发通知；失败不通知**；
19. **P2 并发首次创建偏好：一个成功一个 409 version_conflict（非 500）**；
20. sync/changes 增量 → 幂等重放 → since 过期 reset；
21. 消息写入触发 `sync.updated`（经 `APP_SYNC_NOTIFIER` 总线）；
22. `/api/` 响应 `Cache-Control: no-store` + `nosniff`。

### 5.4 generation-lifecycle 真实 DB 结果

```text
Test Files  1 passed (1)
Tests       16 passed (16)
Duration    194.75s (Vitest) / 196.276s (external stopwatch)
Exit code   0
```

- `TEST_ASYNC_TERMINAL_TIMEOUT_MS=60000` 与 `TEST_SSE_READ_TIMEOUT_MS=20000` 均保留。
- 16 条仍断言真实 Generation 终态、事件、assistant message、usage、input/output link 及终态事务原子一致性。
- 测试后脱敏查询：`ACTIVE_LIFECYCLE_GENERATIONS=0`，`NON_IDLE_DB_SESSIONS_EXCLUDING_CHECK=0`。
- 随后在终端 A 使用 `Ctrl+C` 关闭 tunnel；实际 TCP 探测确认 5433 已关闭，未发现与本 worktree/tunnel 匹配的 SSH、Node 或 Vitest 残留进程。

### 5.5 退出码

| 命令 | 退出码 |
|---|---|
| `npm run typecheck` | 0（`14.266s`，本轮最终代码 diff） |
| 无 tunnel 双套件 fail-fast | 1（预期失败，无用例收集） |
| beforeAll 内 `createTestDb` 失败（9 suite） | 1（预期失败，只报原始 ECONNREFUSED） |
| Gate 6 E2E 24 条 | 0（24/24） |
| generation-lifecycle 16 条 | 0（16/16） |

### 5.6 【未执行】项

- `verify:migrations`（空库全量 + v0.1 升级）：`chat_backend` role 无 CREATEDB（既往已知限制），归 Gate 8 由 VPS 宿主复核；0007–0010 已在真实 `chat_backend_test` 应用并验证。
- `scripts/account.ts` 的 VPS 真实使用（管理员 CLI 恢复）：API recover 路径已 E2E 覆盖；CLI 为同仓储薄封装，运行时按任务书属人工门禁。
- 前端 manifest / Service Worker：不在本轮（另一 Codex 分支）。

---

## 6. 已知限制（交付自检）

1. **SSH tunnel 是显式人工前置**：测试助手不创建或回收 tunnel。先启动终端 A，再运行终端 B；无 5433 监听时会在读取远程 Secret 前立即报出唯一清晰前置错误。测试后必须在终端 A 按 `Ctrl+C`。
2. **generation-lifecycle 16/16（R3-3，真实 PostgreSQL）**：保留 `TEST_ASYNC_TERMINAL_TIMEOUT_MS`（终态）+ `TEST_SSE_READ_TIMEOUT_MS`（SSE gap catch-up 送达窗口），等待后**仍断言真实终态与 DB 一致性**。tracked ID 不论 `startedAt` 是否为空都参与收尾；超时必定失败，失败前停 Mock、通过业务 abort 取消已跟踪的真实 executor，并再次等待无 active lifecycle。Review A3/A4 只有未跟踪且 `startedAt=null` 的手工 active 行被排除。
3. **单用户假设**：sync/bootstrap 的 `devices()` 不按 user 过滤（单账号下所有设备同属一用户）；`sync/changes` 的 `wall` 跨实体聚合（单用户量小，可接受）。
4. **SSE `sync.updated` 为内存推送**：不持久化、无补播——断线客户端重连后主动 bootstrap/changes（幂等），符合「通知不携带正文、前台恢复可短轮询」语义。
5. **auth.ts 为延续用户工作修改**：`src/server/plugins/auth.ts`（用户未提交文件）被延伸支持设备会话 + 公开认证路径，`/app` 豁免与 cookie 兼容保留；随本 Gate 提交（报告已注明）。
6. **app.ts 选择性暂存**：仅提交 Gate 6 hunks；用户 `registerAppUiRoutes`（`ui.ts` / `/app` 路由）保持未提交。
7. **未部署**：遵守「不部署 VPS、不 tag、不 Release」。

---

## 7. 完成签字区（任务书 §10.2）

| 角色 | 姓名 / 模型 | 日期 | 结论 |
|---|---|---|---|
| 实现 | DeepSeek | 2026-08-23 | ☑ 完成（Gate 6 后端） |
| 审查 | Codex | — | ☐ 待审查 |
| 确认 | 用户 | — | ☐ 待确认 |
