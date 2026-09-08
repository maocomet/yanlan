# Gate 7.5 助手创建与用户头像本地验收报告（2026-09-08）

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
3. `PATCH /api/v1/agents/:id/profile`：配置完成后写入 `configuration_state=ready`；
4. `POST /api/v1/conversations`：仅新建助手时创建首个会话。

中途失败保留可识别的 pending 助手，重试沿用相同助手而不重复创建。编辑复用同一向导和 `PATCH /api/v1/agents/:id`，不会额外创建会话；前端没有替助手设置头像的入口。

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
