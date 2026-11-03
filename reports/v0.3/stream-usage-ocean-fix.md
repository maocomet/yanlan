# Claude P / DeepSeek 流式回复、用量与海洋翻页修复

日期：2026-10-17。功能分支：`codex/yanlan-stream-usage-ocean-swipe`。

## 结论与证据

用户反馈的两种模式整段弹出，并非后端完全没有流式能力：验收环境两种 Runtime 均配置 stream=true；只读事件计数与时间核查发现 DeepSeek 一次生成有 71 个 reasoning.delta、10 个 text.delta，Claude P 的已记录生成也有几十至上百个增量事件，跨度数秒至二十余秒。此次没有读取或输出真实消息、思考文本或密钥。

当前验收入口使用 Cloudflare Quick Tunnel。官方明确其不支持 SSE，不能用本机 SSE 测试结果代替外网流式验收：[Quick Tunnels 文档](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/)、[临时隧道限制](https://developers.cloudflare.com/sandbox/sdk/api/tunnels/)。这是当前链路整段展示的明确兼容性问题；没有为验证它发起真实模型调用。

已增加同一份持久化事件的分页读取通道：临时隧道直接每 750ms 获取新增事件；普通域名仍使用 SSE，首帧超过 3500ms 时切换备用通道。只切换事件接收，不重新发模型请求。沿用 seq 去重、停止、历史恢复与 Generation 生命周期。

已在实际公网验收地址验证：生成仍为 running 时，先收到虚构 reasoning.delta，再通过游标收到新增 text.delta，最后收到 completed；未登录返回 401。探针只创建和清理自己的虚构记录，模型调用为零。这个结果验证真实网络传输，不等于两种模型已完成人工验收。

## 实现内容与主要文件

- `src/sse/routes.ts`、`src/repository/generation-event.ts`：新增已认证的 `GET /api/v1/generations/:id/events?after_seq=0&limit=100`，limit 上限 200，返回 status/events/last_seq/has_more，禁止缓存；原 SSE 主动刷新响应头。
- `ui/diary/live.js`、`serve.mjs`：增量备用接收、游标去重、断网退避及代理响应头。思考和正文仍消费真实事件；等待时不会虚构思考文本。无思考内容的历史消息不增加假入口。
- `src/cc-worker/public-usage.ts`、`server.ts`、`src/external/protocol.ts`、`adapter.ts`：转发 Claude CLI 公开 result.usage 的输入、输出、缓存读取。没有读取私有推理、修改 session/resume/fork 或触碰其他 Worker。
- `src/runtime/deepseek/usage.ts`：接受官方 prompt_cache_hit_tokens，兼容原嵌套 cached_tokens。[官方字段说明](https://api-docs.deepseek.com/api/create-chat-completion/)。Claude 用量参考[公开 SDK 文档](https://code.claude.com/docs/en/agent-sdk/cost-tracking)。
- `src/repository/message.ts`、`src/routes/message.ts`：为消息查询附加已有 Generation 用量；只标在该 Generation 最后一条输出上，避免工具循环中重复计数。
- `ui/reply-usage.js`、`ui/diary/last-turn.js`、相关样式：左侧 `↑60k tokens ↓101 tokens 59.9k cache read`，右侧圆形双箭头重新生成；与思考入口同字号。未知显示 —，估算有 ≈，不显示缓存建立。Claude P 仍不开放普通 API 的重新生成，避免改变其会话语义。
- `ui/relationship-stars.js`、`ui/memory-scene.js`、相关样式：取消海洋深色底，纸张背景居中；两个完整星图一起随手指移动，拖动可同时看到两页，严格超过一半才切页，否则回弹。保留人物数据绑定、编辑与权限行为。
- `ops/v03/backup-verified-current.py`、`update-stream-preview.py`、`ops/diary/update-paper-ui-review.py`：仅更新本任务专属验收实例，先验证备份恢复、检查无 active Generation、保留回滚版本。无数据库迁移。
- `ops/v03/verify-public-event-pages.mjs`：公网增量传输探针，不调用 Runtime，不读取真实聊天。

用量按提供商原字段展示，不擅自将输入与缓存相加。旧 Claude P 记录此前没有保存的用量不会补造；新回复才可能包含新增字段。是否真正提供公开思考仍取决于模型/CLI。

## 提交

- `100afd7`：功能修复。
- `b1a2123`：流式备用传输、用量、分页、海洋手势测试。
- `a4bb519`：备份恢复验证及隔离部署脚本；本次部署版本。
- 本报告与公网探针为后续交付提交，不改变上述已部署业务代码。

## 验证结果

使用 `/opt/claude-p/runtime/node/current/bin` 下的 Node/npm。

| 验证 | 命令 / 范围 | 结果 |
|---|---|---|
| 类型、构建、静态检查 | npm run typecheck / build / lint | 通过 |
| 连接聊天浏览器 | node ui/diary/browser.test.mjs | 94/94，包含故意缓冲 SSE 后切换备用通道、实时正文/思考、停止、刷新、去重、用量 |
| 纸页交互浏览器 | node prototypes/paper-ui-review/browser.test.mjs | 28/28，包含拖动 40% 回弹、60% 切换、双页同时显示 |
| 隔离数据库集成 | vitest run tests/event-page-usage.db.test.ts tests/sse.test.ts tests/last-turn.test.ts | 39/39 |
| Runtime 单元 | public-cli-usage / cc-worker-server / cc-worker-protocol / external-runtime / deepseek-runtime | 77/77 |
| 客户端用量及协议复核 | reply-usage-client / cc-worker-protocol | 23/23；其中 20 个协议测试与前行重叠，独立单元总数为 80 |
| 公网事件探针 | verify-public-event-pages.mjs | 4 项通过；生成结束前分别收到思考和正文事件，临时记录已清理 |
| 公网手机尺寸浏览器 | 390×844，独立入口 /review/ 及根页面 | 纸张海洋、新增脚本可访问，无页面脚本异常；无模型请求 |

数据库集成只使用本机临时 PostgreSQL 测试库，不使用验收库或正式库作为单元/集成测试库。公网探针仅在已授权的隔离验收库创建自己的虚构数据。

## 部署、备份与回滚

验收入口：**https://dish-fall-mixed-proc.trycloudflare.com/**。交互示例 `/review/` 使用明确的 mock 数据，不代表私人记忆。

已部署后端与专属 Worker：`yanlan-v03-preview.service`、`yanlan-v03-worker-preview.service`；独立新 UI：`yanlan-paper-ui-review.service`。部署提交 `a4bb5190066a9fdc2a0c7bdae8a792f4f4432d34`。

备份 `/var/backups/yanlan-v03/20261017T180453Z`，恢复验证库 `yanlan_v03_stream_restore_20261017t180454z_test`；已验证迁移和行数、5 个附件/头像校验和。备份私有权限保留；活动 Worker 会话文件归档不承诺原子快照。数据库迁移数仍为 20，本次无 Schema 或真实记忆变更。

原后端版本 `/opt/yanlan-v03/releases/3e7bb54a32c2d617c94c9205cf7a6974734a24cb` 保留；原独立 UI 版本 `b73910ec9146ea51fb174088d805af7726d985e5` 保留。回滚应在确认没有活动生成后，恢复原后端 unit/current 指针与原 UI unit，再只重启对应 Yanlan 验收服务；无需逆向数据库迁移。新 UI 发布目录内保留 previous-frontend-unit.txt。不得用回滚操作覆盖数据库或清理备份。

原 `yanlan-diary-connected.service` PID 1228194、独立隧道 PID 1234797 均未变；RikkaHub `claude-p-gateway.service` PID 881334 与 `claude-p-worker.service` PID 836404 均未变且 active。未切换正式域名、DNS 或正式入口。

## 用户人工验收

1. 打开上述独立入口并刷新，分别用 DeepSeek、Claude P 发一条需要几秒回答的消息；确认正文逐段出现，而非最后统一弹出。
2. 发送后立即展开「它在想…」，检查真实公开思考随事件追加；反复收起展开仍保留内容。模型未提供思考时保持空白等待状态，不冒充思考。
3. 生成中停止，检查停止生效、按钮恢复；刷新和重新进入检查已保存文字、思考与用量。断网恢复不应重复发送模型请求。
4. 检查回复下方三个用量字段；普通 API 的双箭头重生成继续可用，未知数字显示 —。旧回复缺少此前未保存的用量属预期。
5. 海洋页在手机上慢慢右拖，确认两幅星图同时跟随，未过半松手回原页，过半切换；左拖返回，点星点仍打开对应人物。

真实模型验收仍待用户操作，未以模拟事件或本机测试宣称真实模型端到端验收完成。完成此范围后停止扩展功能。
