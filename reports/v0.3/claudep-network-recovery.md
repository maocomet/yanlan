# Claude P 断网后回复恢复修复

2026-10-17；分支 `codex/yanlan-network-recovery`。

## 问题与证据

网页文件由 VPS 提供，但界面代码在手机/电脑浏览器执行。Claude Code → Worker → 后端持久化与后端 → 浏览器收取是两段连接；手机网络中断并不终止服务器生成。同一 VPS 不能消除浏览器与 VPS 之间的断线。

只读元数据检查：最近两次 external 生成均 completed，各有 1 条输出消息关联，分别有 38、48 个 text.delta；没有读取消息或思考正文。该证据说明这些回复已经进入后端记录，不能据此保证某次浏览器已经成功显示。

代码确认的缺口：

1. 增量轮询连续失败四次后停止，且没有联网/页面恢复时自动接续。
2. 完成阶段先删除 flow，再读完整消息；如果后一步断网，丢失恢复状态。
3. SSE 开始前和关闭后的状态读取失败会退出接收器；首字节后没有无响应超时。
4. Claude P 跳过 API 专用 last-turn，刷新恢复主要依赖异步保存的 active 偏好，可能漏掉服务端活动生成。
5. 未确认发送的幂等标识只在内存，刷新后可能丢失。重新发送可能成为真正的新消息，从而让 Claude Code 看见两次输入。

未读取 CLI 私有会话文件，不通过真实模型请求重现，不宣称已确定用户每次异常都属于同一种原因。

## 改动

- `src/routes/conversation.ts`、`src/server/app.ts`：增加认证内的只读 `GET /api/v1/conversations/:id/generation-state`，返回 `{active_generation: {generation_id,status} | null}`；检查会话存在且禁止缓存。只查现有记录，不运行 CLI。
- `ui/diary/live.js`：所有模式统一发现当前活动生成，不依赖 Claude P 的 last-turn；刷新时优先采用服务端编号。
- 接收连接失败后继续带游标退避重试，维持原生成的停止按钮。GET 超时 20 秒；SSE 首帧等待约 3.5 秒、已连接后无数据 20 秒切换事件分页。分页仍使用同一持久化事件与 seq 去重。
- 完成时先成功重载消息，再清除 flow；中途失败保留原编号继续补收。
- 联网、返回浏览器/页面可见时恢复接收并刷新已完成消息。未确认生成的提交也会定期核对。
- 发送前将同一次操作的两个幂等键与必要恢复信息保存到标签页 sessionStorage；收到原生成编号后清理。发送确认丢失和刷新后使用相同消息、相同键查询/重放原请求，不使用 Retry 创建新 Generation。
- 退出登录清理恢复信息；旧登录的异步提交不回填新登录。写入标签页恢复存储失败则拒绝新提交，避免无标识重试。保留未确认提交期间新输入的草稿。
- 幂等重放限于 23 小时安全窗口，短于服务端默认 24 小时保留期；超时拒绝自动重发，要求核对历史。sessionStorage 被清除或换浏览器时无法恢复未知提交的本地幂等键，活动生成仍可从服务端发现。

没有数据库迁移、删除历史数据、修改记忆、Provider、工具权限或 Claude P session/resume/fork。没有为断网自动再启动一轮模型请求；只重放原提交并沿用既有后端幂等机制。本轮不重写现有幂等事务基础设施，不声称处理了服务器在业务提交与幂等记录写入之间崩溃的所有极端故障。

## 验证

- 隔离 PostgreSQL：`TEST_DATABASE_NAME=yanlan_features_20261017_test`，Unix socket `/tmp/yanlan-features-pg`、端口 55481，无 TCP 监听；不使用验收数据库运行集成测试。
- `npx vitest run tests/event-page-usage.db.test.ts tests/sse.test.ts tests/last-turn.test.ts`：40/40，新增认证、缺失会话、活动 external 生成发现、无执行器调用检查。
- `node ui/diary/browser.test.mjs`：99/99 通过。在真实浏览器和模拟服务端检查持续断网超出旧重试次数、服务端断网期间完成、恢复阶段读取消息再次失败、无 active 偏好的 external 刷新恢复、202 响应丢失后刷新恢复；断言消息与 Generation 数量不增加。沿用流式、停止、历史版本、MCP、头像、设置与多尺寸回归。
- `npm run typecheck`、`npm run build`、`npm run lint`：通过。
- 公网虚构 external 探针：5 项通过，包含生成状态发现、认证及增量游标；未调用 Runtime/模型，自己的临时数据已清理。
- 公网 `/live.js` 已核对包含新恢复与安全重放代码。

这些是虚构数据/模拟网络测试，不代表真实 Claude Code 已完成手工断网验收。

## 人工验收

1. 刷新独立新 UI 后，在 Claude P 会话发一条消息。
2. 在回复进行中关闭手机网络 15–30 秒，然后恢复网络；不要重新发送相同文本。检查原回复自动出现，且只保留一条用户消息。
3. 生成中刷新页面，检查仍能找回原回复；也可在生成完成后重新进入会话检查历史。
4. 在回复过程中切到其他手机应用，再返回，检查补收。
5. 如果显示未确认发送，可恢复同一次操作；不要把“重新生成”用于找回未收到的旧回答。

自动唤醒是未来服务器后台任务，手机不需要一直开网页；手机主动提醒需要另外接通知渠道，不在本轮实现。


## 验收部署与回滚

代码提交：`1305bc4646e0f24a0166d2a849557e63ff1b788a`。报告及探针 Runtime 标签修正为后续交付提交，不改变已部署业务代码。

独立验收地址：https://dish-fall-mixed-proc.trycloudflare.com/ 。请刷新后测试；旧 `mods-buffalo…` 前端本轮仍保留且未更新。原有历史数据不删除，不需要为找回旧回复重新发送。

已更新且 active：`yanlan-v03-preview.service`、`yanlan-v03-worker-preview.service`、`yanlan-paper-ui-review.service`。新前后端均使用上述提交，无数据库 Schema 修改；迁移数仍为 20。

备份：`/var/backups/yanlan-v03/20261017T190929Z`；恢复验证库：`yanlan_v03_stream_restore_20261017t190930z_test`。恢复校验通过，5 个附件/头像校验和通过；活动 Worker 会话归档不宣称原子快照。

回滚版本：`a4bb5190066a9fdc2a0c7bdae8a792f4f4432d34` 的前后端发布目录均保留。确认没有活动生成后，可恢复原 backend unit/current 指针及独立 UI 的 previous-frontend-unit.txt，然后仅重启对应 Yanlan 验收服务；不回退/覆盖数据库，不删除聊天和备份。

原 `yanlan-diary-connected.service` PID 1228194、隧道 PID 1234797 未变；RikkaHub Gateway PID 881334、Worker PID 836404 未变且 active。正式域名/DNS/入口未切换。

自动化测试日志：`/tmp/yanlan-recovery-browser-final-pass.log`、`/tmp/yanlan-recovery-db.log`、`/tmp/yanlan-recovery-typecheck.log`、`/tmp/yanlan-recovery-build.log`、`/tmp/yanlan-recovery-lint-done.log`。

结论层级：代码已实现；隔离数据库与浏览器自动化通过；公网虚构数据恢复路径通过；真实 Claude P 手机断网恢复待用户人工验收。未实现手机推送或自动唤醒。
