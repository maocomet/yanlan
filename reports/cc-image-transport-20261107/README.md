# Claude P 历史图片传输上限修复（2026-11-07）

## 原因与范围

生产 `3ba4606` 的一次自动轮换在 Claude 启动之前被 `validateCcImages()` 拒绝：18 张历史图片共 28,251,011 字节，超过原合计 15 MiB 上限。维护 Generation 失败，没有发布提案或建立 Epoch。错误被外围归一化为 `provider_error`，不能据此认定上游 Claude 拒绝。

用户授权提高合计上限并补跑一次。代码提交 `89b7a64d52b2529e794c4bd2ad962381e7bf6efa`：

- `src/cc-worker/input.ts`：合计图片上限 30 MiB；整包上限 48 MiB，容纳 Base64 约 40 MiB 及文本/JSON；每张 5 MiB、最多 20 张不变。
- `tests/cc-attachments.test.ts`：验证恰好 30 MiB 可接受，超出一个小图片仍拒绝；编码后的上界留有文本空间；原鉴权、格式、哈希、new/resume/fork 和 CLI 输入测试保留。
- 复用同一常量，后端、Worker HTTP 接收及 CLI 输入校验同步生效。不修改 Claude 二进制、模型、凭据、代理、Session、数据库结构、图片原文件或前端。

## 必要验证

- 附件专项 8 项通过。
- Worker 服务端 17 项及 CLI 适配 17 项通过，共 42 项。
- TypeScript、构建、修改文件 ESLint、diff 检查通过。
- 未执行无关浏览器、Android 或全套业务测试。

## 发布与补跑

- 正式后端和檐岚自有 Worker 已部署 `89b7a64d52b2529e794c4bd2ad962381e7bf6efa`，已用实际进程 cwd 与 systemd 合并入口核对；前端保持 `3ba4606`，无 UI/APK 更新。
- 加密数据库/文件备份真实恢复至独立无 TCP PostgreSQL，全部表多重集、ACL、外键与文件均通过校验。原备份程序最后的零漂移检查未通过：后续逐表/逐列核对仅 `user_preferences` 的 data/version/updated_at 和 `user_usage_daily.active_seconds` 更新，文件与其他表完全不变。此限制保留为独立补充验证记录，未伪造原程序成功；热修复不迁移数据库、不还原备份，保留这些线上新增更新。
- 在实际空闲边界短暂阻止新 Generation，切换且清除临时门禁；迁移数保持 41。Worker 版本配置、凭据和代理环境与切换前逐项一致。
- 用户授权的一次恢复已实际执行，原失败任务与草稿保留。新请求越过旧图片总大小校验，但约 21 秒后因 `external runtime stream connect timed out (/v1/generate)` 失败：`timeout`，无工具调用、无提案、无 Epoch 切换。没有追加第二次恢复或自动重试。
- 终态再次检查：Worker ready，active_runs=0；数据库 active Generation=0，无遗留运行任务。尚未取得上游成功响应，不能声称图片请求已获 Claude 接受、整理成功或不存在费用。
- 首轮补跑遗留：大历史图片请求在流式连接建立阶段超时；已由下节最小响应头刷新修复处理，未扩展为通用超时/Session 重构。

## 回退

本次无数据库迁移。保留旧发布产物及两项服务的原 systemd 覆盖文件。在安全空闲边界恢复这两个入口并重启檐岚自身后端/Worker即可；不还原旧数据库，不删除新增消息、提案或 Epoch。回退后旧传输限制会再次拒绝大图片请求，应暂停该类补跑而非删除附件。

## 流式连接超时的后续最小修复

- 旧 Worker 只调用 `writeHead()`，未刷新响应头；Node HTTP 实际等待首个 Claude 事件才发送响应。后端 10 秒“连接”定时器因此覆盖了 CLI 初始化过程。带 500ms 延迟初始化/150ms 连接限时的真实 Unix Socket 回归，在修改前可复现 `runtime_timeout`，修改后正常完成，且未提前伪造 `generation.started`。
- 修复提交 `fe28e6d682874964936badb8be12955f5fdd7c4e` 仅在已鉴权、已校验、进程已创建且登记之后调用 `res.flushHeaders()`。没有提高任何模型时限、改变 Session 或取消机制。原有“后台消费者断线不等同于主动取消”的回归保持通过。
- 18 张合计 27 MiB 虚构图片通过真实 Unix Socket + 模拟 CLI 闭环，耗时约 3–4.8 秒；这是传输与编排测试，不是上游真实模型图片验收。
- 44 项专项测试、TypeScript、构建与修改文件 ESLint 通过；未跑无关 UI/Android 或数据库迁移。
- 首次正式切换在原脚本约 10 秒冷启动健康窗口内未 ready，自动回退到 `89b7a64` 并确认健康；无模型调用。核对无启动错误后保留相同门禁，以有界 30 秒冷启动 readiness 再次切换成功。这只改变一次性发布检查等待，不改变服务/模型超时配置。
- 实际后端与檐岚自有 Worker 已核对运行 `fe28e6d`；前端仍是 `3ba4606`。两个既有公网健康入口均返回 200；无数据库结构变化。使用本轮已经真实恢复验证的加密备份，并额外保存切换前 `89b7a64` 两项服务覆盖文件。禁止通过旧数据库恢复回退。
- 用户再次明确授权的一次补跑已真实完成，任务为 completed / rotated：
  - 仅一次维护 Generation，正常 completed；5 次工具调用全部 completed，无工具错误。
  - 3 条提案全部 pending，尚未应用至正式记忆；没有绕过湖泊审核。
  - 新 Epoch 已成为原 Conversation 当前周期，固定保留 30 条可见消息（对应 16 个因果 Generation）。
  - 自动轮换仍开启，原绑定 Conversation 不变，原有 1 个定时唤醒计划仍开启。
  - 维护原生 Session 与正常聊天绑定 Session 不同；下次正常聊天依据既有 Epoch 协调器新建会话，不修改旧 Session 文件。
  - 两次旧失败记录均保留；Worker ready、active_runs=0，无遗留后台运行。
  - 私有核验与恢复审计位于受保护的运维目录，不向仓库提交真实聊天、图片、记忆正文、原生 Session ID 或凭据。

最终：代码已推送且正式后端/自有 Worker 已运行 `fe28e6d`；手机可刷新现有 PWA/APK 的运行记录和湖泊查看结果，无须重装或下载 APK。
