# Gate 7.5 助手创建与用户头像本地验收报告（2026-09-08）

## Gate 7.5 R1 复审返修状态

- [~] P1-1：待配置助手跨刷新/跨设备恢复与会话创建 fail-closed。
- [~] P1-2：头像设置/清空与资源软删除竞态。
- [~] R1 追加 P1：普通 profile PATCH 与配置完成并发时不得将 `configuration_state` 从 ready 回退为 pending。
- [x] R1 追加 P2：编辑已 ready 且零会话的助手只保存并刷新原界面，不创建或打开会话。

以上三个 P1 仅在代码、聚焦测试、完整非 DB 回归及可安全执行的隔离 PostgreSQL 验证证据齐全后恢复为 `[x]`；Gate 7.5 总项继续保持未完成。

### R1 实现与当前证据（2026-09-08）

- 分支 `codex/v0.2-gate75-r1-p1-fixes`，独立 worktree `C:\Users\hp\.codex\worktrees\a35e\yannan`，精确基线 `ef0a14c12f9843bc2d5f08a546583b5a6ea6212e`；该提交与 `codex/v0.2-gate7-r3-real-validation` 当时 HEAD 一致且祖先核验 exit 0。未修改 `D:\yannan` 主工作区或其他 worktree。
- 本次追加返修从洁净 HEAD `de0f126ba979604b158cc1bae6851ffc57377156` 开始；分支、精确 HEAD、祖先关系与独立 worktree 均核验通过。仍未修改 `D:\yannan` 主工作区或其他 worktree。
- P1-1 新增唯一 `pending|ready` 解析/写入契约。缺失、未知字符串、非法类型均 fail-closed 为 `pending`；普通 profile patch 禁止写 `configuration_state`。Agent 列表、详情、sync bootstrap/changes 正式返回配置状态，Agent 的同步 `updated_at` 取 actor/profile 较新值。专用完成接口在事务内锁 profile、确认 Runtime 已落库后才置 ready，审计同事务，重复完成不重复审计或通知。会话创建对非 ready 返回项目既有 `409 invalid_state`。
- UI 对 pending 明示“待配置”，点击恢复同一助手的向导，不进入聊天或自动建会话；Runtime/模型/MCP 加载开始时先清空旧选项，任一加载失败均禁止提交。创建/续配仍使用同一助手 ID，各写步骤幂等；ready 后才进入或按需创建会话。
- P1-2 的统一锁序为 `avatar_asset FOR UPDATE` → `user_account` 或 `agent_avatar_state` 引用方行。软删除、本人设置/清空、助手设置/清空均遵守该顺序；资源 active 校验在锁内。软删除数据与 `avatar_asset.delete` 审计同事务；本人变更数据与审计同事务；`sync.updated` 统一只在事务成功返回后触发，幂等无变化、冲突或回滚均不通知。
- 新增 PostgreSQL barrier hooks：`beforeAssetLock` 与 `afterAssetLock` 精确证明第二个事务阻塞在同一资源行，不使用 sleep；用例覆盖本人 PUT-vs-DELETE、助手 set-vs-DELETE、state/history、审计失败回滚及通知次数。
- 追加 P1 将普通 profile PATCH 的 actor/profile 读取、部分合并、upsert 与 AuditLog 全部收进同一事务，并与配置完成接口统一使用 `agent_profile FOR UPDATE`。明确锁序为“事务 → profile 行锁 → 基于锁后最新值合并/写入 → 审计 → commit”；通知只在事务成功返回后一次触发。生产 `AgentProfile` 写路径复查结果：创建事务只插入初始 pending；普通 profile PATCH 使用上述行锁；配置完成使用同一行锁置 ready；不存在其他用陈旧整份 `user_managed` 覆盖配置状态的生产路径。
- 新增不依赖 sleep 的 profile barrier 用例覆盖 PATCH 先锁/complete 等待、complete 先锁提交/PATCH 后读取 ready、普通字段保留、最终 ready，以及审计失败时 profile 回滚且不通知。当前主机无安全 `_test` PostgreSQL，31 个所在 DB 文件用例仅记为 skipped，追加 P1 继续保持 `[~]`。
- 追加 P2 现在仅在“新建助手”或“pending 首次配置完成”时创建并打开默认会话；编辑已 ready 助手只保存、同步刷新并停留原界面。首会话幂等键按 agent ID 稳定生成。浏览器受控 fake API 已验证 ready 助手在保存前后会话数均为 0。
- 已通过：`npm run typecheck`、`npm run build`、`npm run build:scripts`、修改范围 targeted ESLint、`node --check`、完整浏览器自动化（9 + 29 checks）、完整非 DB Vitest（66 files passed / 42 skipped；626 passed / 494 skipped）。
- R1 数据库用例尚未执行：当前主机未设置 `TEST_DATABASE_URL`/`DATABASE_URL`/`TEST_DB_SSH_HOST`，127.0.0.1:5432/5433 均不可达，无 PostgreSQL/psql、Docker 或 Podman。未读取真实 Secret、未复用 staging 隧道；新增 DB tests 在显式 `SKIP_DB_TESTS=1` 运行中为 skipped，绝不记为 passed。因而三个 R1 P1 子项暂保留 `[~]`，等待原 Codex 在安全显式 `_test` 数据库应用 0000–0012 后复审实跑。

### R1 追加复审验证（基线 `de0f126`）

| 命令/范围 | 结果 |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `npm run build` | exit 0 |
| `npm run build:scripts` | exit 0 |
| 修改范围 targeted ESLint | exit 0 |
| `node --check ui/gate75.js` 与浏览器测试脚本 | exit 0 |
| 配置状态聚焦 Vitest（显式 `SKIP_DB_TESTS=1`） | exit 0：2 passed / 31 skipped；31 个 DB 用例只记 skipped |
| `npm test --prefix ui/tests` | exit 0：Gate 5 为 9 checks，Gate 6/7.5 为 29 checks |
| 完整非 DB Vitest（显式 `SKIP_DB_TESTS=1`） | exit 0：66 files passed / 42 skipped；626 passed / 494 skipped |
| 安全 `_test` PostgreSQL 能力探测 | exit 0：三个相关环境变量均未设置，5432/5433 不可达，psql/Docker/Podman 均不存在；未运行 migration/DB tests |
| `git diff --check` | exit 0 |

浏览器用例编写期间有两次真实失败（exit 1）：第一次断言了页面中不存在的 `scr-contacts` 容器，第二次在异步详情加载完成前读取标题；均只修正测试同步/断言目标，随后聚焦 29 checks 与完整 9+29 checks 均通过。首次沙箱内聚焦 Vitest 因 esbuild 子进程权限失败（exit 1），同一命令获准后 exit 0；未将环境失败计为产品测试失败或通过。

## 1. 范围与结论

- 工作树：`D:\yannan.worktrees\gate7-r3-real-validation`
- 分支：`codex/v0.2-gate7-r3-real-validation`
- Gate 7 基线：`e3405d2d856916c638a9c4c8698420253bf7f53d`（已验证为当前工作祖先）
- 本轮仅实现 Gate 7.5；未进入 Gate 8，未部署，未调用 Claude、OB、Quota 或真实 Provider，未读取任何 Secret。
- 本地代码、隔离 PostgreSQL、桌面 Edge 与 390×844 浏览器自动化均已通过。任务书 10.5 的“真实账号在桌面与手机完成闭环”仍未执行，因此 Gate 7.5 总完成项保持未勾选，等待原 Codex 复审及后续真实设备验收。

Gate 7 报告的过期标题先由独立提交 `e90ff228789b168234e5fa0be6d170f444e0520a` 修正；没有改写历史验收正文。

## 2. 实现契约

### 2.1 助手创建与编辑

继续复用 `POST /api/v1/agents`。最小请求为：

```json
{"slug":"my-assistant","name":"我的助手"}
```

完整首步请求可增加 `tagline`、`about`、`system_prompt`，返回 `configuration.state=pending` 和 `next_step=runtime`。创建事务同时写入 `ai_actor`、pending `agent_profile`、AuditLog 与持久幂等记录；提交后仅触发一次 `sync.updated`。同一个 `Idempotency-Key` 与相同请求重放原结果，与不同请求冲突时返回稳定 `409 conflict`。名称空白、slug 格式错误返回 `400 validation_error`，重复 slug 返回 `409 conflict`。

后续正式接口依次配置：

1. `PUT /api/v1/agents/:id/runtime`：选择后端返回的 Runtime、Provider connection 与模型，记忆默认 `off`；
2. `PUT /api/v1/agents/:id/mcp-links/:server_id`：仅展示并绑定后端标记为只读的 MCP；
3. `POST /api/v1/agents/:id/configuration/complete`：后端确认必要 Runtime 已成功落库后，受控写入 `configuration_state=ready`；普通 profile patch 不接受该业务状态；
4. `POST /api/v1/conversations`：仅新建助手或从 pending 首次完成配置时创建首个会话。

中途失败保留可识别的 pending 助手，重试沿用相同助手，并用按 agent ID 稳定的首会话幂等键避免重复创建。编辑复用同一向导和 `PATCH /api/v1/agents/:id`；已 ready 助手即使当前零会话，保存也只刷新原界面，不会创建或打开会话。前端没有替助手设置头像的入口。

### 2.2 用户本人头像

唯一持久化方案是在 `user_account` 增加 nullable `avatar_asset_id` 和 `avatar_updated_at`，字节继续只保存在既有 `avatar_asset`，不复制文件。migration 为 `0012_sharp_magus.sql`，FK 指向 `avatar_asset(id)` 并使用 `ON DELETE RESTRICT`。

正式接口：

- `GET /api/v1/me/avatar`：返回本人头像元数据或 `null`；
- `PUT /api/v1/me/avatar`：请求体只能是 `{"avatar_asset_id":"..."}`；
- `DELETE /api/v1/me/avatar`：幂等清空，成功为 204。

有效资源校验、引用更新与 AuditLog 在同一事务内；事务失败回滚且不发送同步通知。已被用户或助手引用的资源拒绝删除。头像字节仍从认证的 `/api/v1/avatar-assets/:id/content` 获取，响应 `Cache-Control: private, no-store`，API 不返回静态 URL、存储路径或 Secret。

`sync/bootstrap` 始终包含 `user_avatar`；`sync/changes` 按 `avatar_updated_at` 返回变更或显式 null 清空。新增字段对旧客户端是可忽略扩展。前端只创建短生命周期 Blob URL，并在替换、退出、会话失效或页面销毁时撤销；Service Worker、Cache Storage 与 localStorage 均不保存私有头像字节。

## 3. 测试证据

| 命令/范围 | 结果 |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `npm run build` | 首次沙箱写 `dist` 被拒绝（exit 2，环境失败）；获准后原命令 exit 0 |
| `npm run build:scripts` | exit 0 |
| Gate 7.5 修改源文件与测试 targeted ESLint | exit 0；另一次把三个含既有 legacy unused-catch 的整文件纳入时 exit 1（10 个既有 lint 项），未将其冒充本轮代码失败 |
| `node --check`：`ui/gate75.js`、`ui/app.js`、`ui/sw.js`、浏览器测试 | exit 0 |
| 助手创建幂等 + 基础资料编辑 DB 聚焦 | exit 0，2 passed / 23 skipped |
| 本人头像完整旧套件 | exit 0，18/18 passed；新增并发/回滚聚焦另为 1 passed / 18 skipped |
| Gate 6/7.5 account/sync DB 套件 | exit 0，25/25 passed |
| `npm test --prefix ui/tests` | exit 0：Gate 5 为 9 checks；Gate 6/7.5 为 29 checks（桌面与 390×844） |
| `SKIP_DB_TESTS=1 npx vitest run` | exit 0，65 files passed / 42 skipped；624 passed / 483 skipped |
| `git diff --check` | exit 0 |

隔离数据库名为 `gate75_20260907_c0d3_test`。执行前确认名称包含 `_test`、不等于业务/staging/production 库且 public relation 为 0；只在该库应用 migration 0000–0012。迁移后 journal 为 13 条，未向任何业务库应用 migration。收口前确认 active Generation=0、非 idle session=0；首次普通 drop 被 3 个遗留 idle 测试连接拒绝且未删除，随后仅对该已核验测试库使用 PostgreSQL `DROP DATABASE ... WITH (FORCE)`，最终 `remaining=0`，本机 127.0.0.1:5433 专用 listener 也已精确停止。

一次较早的 `agent-runtime-config` 全文件运行得到 20 passed / 4 failed：其中 3 个旧断言未包含新 pending 状态，修正后相关 3 项独立通过；另 1 项为 SSH-stdio 通道超过既有生命周期时间，随后同项独立通过。报告保留这段真实过程，不把通道性能问题写成代码通过或失败。

## 4. 已知限制与未执行项

- 未进行 staging/production 部署、真实 Provider/模型消息、真实手机或跨物理设备 smoke。
- 浏览器首次使用链路使用正式 UI 代码与受控 fake API；它验证状态机、请求结构、防重复、错误恢复、Blob/PWA 边界，但不是外部上游验收。
- migration `0012` 只应用到一次性 `_test` 库，未应用到 staging/production。
- 未 push、tag、Release，未修改 Cloudflare/DNS/GOST/UFW，也未进入 Gate 8。

因此本轮停在 Gate 7.5 本地复审点；只有真实账号在桌面与手机完成“登录 → 创建助手 → 首次聊天 → 设置本人头像”后，才勾选 Gate 7.5 总完成项。
