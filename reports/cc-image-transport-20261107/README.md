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
- 当前遗留：大历史图片请求在流式连接建立阶段超时；后续应针对请求接收、校验、CLI 初始化与响应首包分别计时，再做有限范围修复。此次未扩大修改为通用超时/Session 重构。

## 回退

本次无数据库迁移。保留旧发布产物及两项服务的原 systemd 覆盖文件。在安全空闲边界恢复这两个入口并重启檐岚自身后端/Worker即可；不还原旧数据库，不删除新增消息、提案或 Epoch。回退后旧传输限制会再次拒绝大图片请求，应暂停该类补跑而非删除附件。
