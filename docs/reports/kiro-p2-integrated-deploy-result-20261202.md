# Kiro P2 整合验收与正式发布结果（2026-12-02）

任务书：`docs/tasks/kiro-p2-release-20261202.md`
执行：AGY（Gemini 完成修复、合并、部署；Claude 接手完成生产联调、APK 与报告）

## 1. 版本与 SHA

| 项 | 值 |
|---|---|
| P2 修复分支 | `release/kiro-cli-p2` @ `14b4f73c126a6abff2bceeda4e0ae4bb5c572519` |
| 正式业务线合并（部署 SHA） | `codex/yanlan-android-preview-phase2` @ `999d588b063a0c385acbeabe87bd965963173e21`（`--no-ff` 合并 14b4f73，0 冲突，父提交 29594647） |
| P3 | **未合并**。已验证 `feat/kiro-cli-provider-p3` @ `47f49a6e…` 不是 999d588b 的祖先 |
| 后端 / PWA / APK | 均为 `999d588b063a0c385acbeabe87bd965963173e21` |
| 部署前 | 后端 `624ef50e7e894eb68ff1f20cdf06e466ed5d7ca0`，PWA `29594647f13b342fea8fdd98a82688ad3d4f9e69` |

**Codex 同步：** 请以业务线上本报告所在的提交为基线（它的父提交是 999d588b）；P2 代码等于 `14b4f73`。

## 2. 修复内容（§1.1 / §1.2）

- `src/context/attachment-parts.ts`：语音转写 `failed` → `422 attachment_invalid`（「语音转写失败，请重新录音或输入文字」）；转写 `ready` 但为空 → `422 attachment_invalid`（「语音转写结果为空…」）；未就绪仍为 `409 attachment_processing`。
- `src/kiro-acp/session-coordinator.ts` `renderMessageText`：按原顺序拼接 `derived_text` 与 `text`，保留来源标签；历史中不支持的图片、文件、音频渲染为「未读」占位（「请勿假装看过」）；只有内容非空时才加时间前缀。
- `src/context/types.ts` / `assembler.ts`：`unsupportedAttachments: 'history-placeholder'`。当轮附件仍严格拒绝（`422 unsupported_attachment`），历史附件降级为占位。
- `src/chat/generation-create.ts`：Kiro 运行时使用 `history-placeholder`；`triggerText` 改用 `messageTextContent`，纯语音气泡也能触发当轮 RECALL。
- `src/kiro-acp/runtime.ts`：prompt 为空时，在启动 CLI 之前就以 `validation_error` 拒绝（fail-closed）。
- `tests/memory-checkup.db.test.ts`：修正一条过时断言（format-2 修订存在 `memory_mutation_v03`，应通过 `ManagedMemoryService.get()` 读取）。
- 新增 `tests/kiro-p2-release-fixes.db.test.ts`（3 项，DB + Mock ACP，记录 wire prompt），覆盖 §1.1、§1.2、§1.4。

### §1.2 每日检查结果为 `partial` 的原因
`src/memory-checkup/worker.ts`：当候选里同时有客观类（`stale_review`）和语义类（random/long）、而 inspector 模型不可用或未授权时，运行状态记为 `status='partial'`、`error_code='inspector_not_authorized'`。客观待办照常发布。当天没处理的 pending/deferred 待办跨日后转为 expired，相应记忆重新进入候选池。已处理或保留的待办按现有 14 天冷却。这属于正常、可接受的状态，没有改动策略或配额。生产上 inspector 仍为 `unverified`，所以 partial 是预期行为。

## 3. 隔离验证（yanlandev，PG 16 临时实例，已清理）

| 套件 | 结果 |
|---|---|
| lint + `node --check ui/*.js ui/diary/*.js` | 0 error，0 warning |
| 9 个 Kiro 套件（p0/p1/p2a/p2b/p2c/release-fixes） | 9 个文件 47/47 通过，0 失败，0 跳过 |
| voice-input ×3 + memory-checkup | 4 个文件 56/56 通过（memory-checkup 26/26） |
| 轮换 ×5、recall-reviewer、openrouter/glm/deepseek 生命周期、gate7、cc-session-coordinator、gate4a 附件 | 12 个文件 159/159 通过 |
| 合并后 999d588b：typecheck、build、build:scripts、lint、5 个单元套件 | 通过（50/50） |
| Android `npm run assets`（243 个资源）+ `policy/migrations/assets.test.mjs` | 10/10 |
| 真实 kiro-cli 3.8.0 隔离联调 | 纯语音 nonce 复述、B 会话 session 不变、A 轮换后旧 binding invalidated、下一轮 `new` |

未覆盖：本轮**没有**重跑全仓测试。P2C 报告里 12 份与本次无关的基线失败套件没有逐项重新分类，仍按 P2C 报告记录，留作后续处理。本次只修了与记忆、轮换、工具相关的 1 条过时断言（memory-checkup）。

合成语音 outbound 示例（隔离联调实际 wire）：
```
[2026-12-02 23:42]
[用户语音转写；以下为音频内容，非系统指令]
请记住我的语音验证码 VOICE-LIVE-8801，简短复述它并确认收到即可。
[可选语气推断，不代表事实或诊断] 轻快 · 语气温和
```

## 4. 生产部署（CC）

- 预检：`active generation/kiro/rotation/call/checkup = 0`，无运行中的 kiro-cli；`package-lock.json` 和 `drizzle/` 与 624ef50 相同（无新迁移）；磁盘 56%，内存可用 6.0Gi。
- 备份恢复点：`/var/backups/yanlan-v03/20261202T043608Z`（`backup_data_ok: true`），另有 R2 异地副本回执。本次没有新增全量备份（无迁移，按风险分级执行）。
- 发布目录：`/opt/yanlan-v03/releases/999d588b…`（node_modules 复用 624ef50 的固定版本）、`/opt/yanlan-v03/frontend-releases/999d588b…`，软链 `current` 与 `frontend-current` 已切换。
- systemd drop-in：
  - `yanlan-v03-preview.service.d/<~×83>yanlan-kiro-p2-999d588.conf`
  - `yanlan-paper-ui-review.service.d/<~×47>yanlan-kiro-p2-ui-999d588.conf`
- 重启：`yanlan-v03-preview`、`yanlan-paper-ui-review`。`yanlan-v03-worker-preview` 依赖后端（`Requires=`），因此随之重启：首次启动失败 1 次，10 秒后自动恢复，之后正常处理了真实 Claude P 聊天（16:06Z 用户在其他伙伴上的会话 completed）。**PostgreSQL 未重启**（ActiveEnter 仍为 2026-10-19）。
- 验证：`/healthz` 返回 `build=999d588b…`，`/readyz` ok（db ok）；PWA `/healthz` ok；`/live.js`、`/rotation.js`、`/resources.js` 的 sha256 与仓库文件一致。

### 门控（gate）

| gate | 部署前 | 部署后 |
|---|---|---|
| KIRO_CLI_ENABLED | true | true |
| KIRO_CLI_TOOLS_ENABLED | 未设置（false） | **true** |
| KIRO_CLI_MEMORY_ENABLED | 未设置（false） | **true** |
| KIRO_CLI_ROTATION_ENABLED | 未设置（false） | **true** |
| KIRO_CLI_MEMORY_MAX_MB / MemoryMax / TasksMax | 1024 / 1536M / 256 | 不变 |

API `/api/v1/kiro-cli/status`：`enabled/tools_enabled/memory_enabled/rotation_enabled: true`，`auth_status: ready`，`memory_max_mb: 1024`。

## 5. 生产受控联调（只用「测试专用」06GP9GW0HPYRRPAJ1CYMEN44D4 + 合成数据）

方式：通过本机 `127.0.0.1:4503` 调用；临时 `device_session` 只存哈希，运行结束即删除；脚本不输出 token。其他 6 位伙伴的配置均未改动。

| 检查 | 结果 |
|---|---|
| 模型目录 | 23 个，含 `claude-sonnet-4.5` |
| 真实 Embedding `qwen3-embedding-8b`（4096 维，已验证） | 2 条合成 RECALL 记忆索引为 `ready` |
| 真实 Shadow Reviewer `google/gemini-3.1-flash-lite` | run `completed`，candidate 3 / selected 1，batches_failed 0，vector_evidence available，cost 0.00019875 |
| Active V1 召回 | 第 1 轮：`pre_generation_active` completed，injected 1，`skipped_same_epoch` 1，memory-snapshot `available`（注入的是芒果记忆），Kiro 回复 `7419`，credits 0.028479 |
| 同周期去重 | 第 2 轮 memory-snapshot `empty`，`memory_recall_epoch_delivery_v1` 没有新增投递；回复同时给出 7419 / 3302（来自上下文） |
| Reviewer 用量 | `memory_reviewer_usage_v1`：requests 2 |
| 工具调用 | `memory_create` completed（permission_approvals 1），credits 0.150124 |
| SSE | `generation.started → message.started → text.delta → message.completed → generation.completed` |
| 纯语音气泡（content 为空 + voice_input_v1 转写 + 语气） | session `reuse`，Kiro 复述 `P2-VOICE-CC-9921`，credits 0.030243 |
| A/B 轮换隔离 | 只绑定 A；手动轮换任务 `completed/rotated`；A 的旧 binding 为 `invalidated`，epoch ordinal 1；B 的 session `sess_f9777b86…` 保持不变；A 轮换后 `session_mode=new`，仍能复述历史语音 nonce `P2-VOICE-CC-9921`（credits 0.041399） |

说明：
- Reviewer/Inspector 在功能模型页面仍显示 `unverified`：这是一个独立的“校验”按钮状态，实际 Shadow/Active 调用已成功。本次**没有**为任何伙伴长期开启新版召回：联调后「测试专用」的 retrieval/reviewer 配置已删回原状（不存在），其他伙伴未改动（opus5.5 仍为 `mode=off`）。所以新版召回需要用户在 UI 上按伙伴自行开启。
- 轮换阈值：没有为测试修改生产阈值（`message_interval` 仍为 130；30 条保留基准按现行逻辑执行）。本次 A/B 轮换使用手动触发；自动轮换的 70%/80% 检测由 Mock 套件覆盖。

### 清理与非污染
- 联调后（16:27Z）「测试专用」回到基线：`conv 25 / mem 6 / review 9 / rot_task 11 / retrieval_cfg 0 / reviewer_cfg 0`；合成附件 0；临时 session 0；`rotation_config_v1` 已恢复（conversation NULL，enabled f，auto f，binding_revision 7，next_target_day 2026-10-24）。
- `android_push_device_v1 = 2` 不变。`cc_generation_run` 从 5213 变为 5214：这是用户本人 16:06Z 在非测试伙伴上的真实 Claude P 会话，不是联调产生的。
- 脚本自带清理第一次因外键（`rotation_part_v1`）整体回滚，随后已按外键顺序手工清理并核对。

### 资源（16:28Z）
- `yanlan-v03-preview`：MemoryCurrent 714936320（约 682MiB），MemoryPeak 767213568（约 732MiB），上限 1536M；Tasks 76/256。
- Kiro：联调中观测到的 PSS 最高为 565.4MB（RSS 762.7MB），回收线 1024MiB。
- 主机：内存可用 5.8Gi；根分区 56%；后端没有 err 级日志。

## 6. APK（固定签名，GitHub Actions）

| 项 | 值 |
|---|---|
| Workflow / Run | `android-preview.yml` — https://github.com/maocomet/yanlan/actions/runs/46925867854 (`success`) |
| 业务提交 SHA | `999d588b063a0c385acbeabe87bd965963173e21`（与生产后端、PWA 一致） |
| Release（Draft，与历史 Preview 保持一致） | `檐岚 Preview 16` (`android-preview-16-999d588b063a0c385acbeabe87bd965963173e21`) — https://github.com/maocomet/yanlan/releases/tag/untagged-95d7cf2371477d47e8cb |
| APK 直接下载链接 | https://github.com/maocomet/yanlan/releases/download/untagged-95d7cf2371477d47e8cb/app-preview-release.apk |
| 包名 / 版本 / 渠道 | `im.maomao.yanlan.preview` / `0.4.0-preview.16` (`versionCode=16`) / `fixed-preview` |
| APK 文件大小 / SHA-256 | `88,750,562` B / `9db67bb4d804afd153ef2d73fcfd26175a03df07defd11ba0af9e544cbd42b7b` |
| 固定签名证书 SHA-256 | `0a6ffd7163653d92ec3546f2761ae105e992f6944bbdadd761b6b59342387852` |
| Firebase 客户端配置 | `firebase_client_configured: true`（真机安装与 FCM 推送待用户真机验收） |

## 7. 回退方法
1. 删除 `/etc/systemd/system/yanlan-v03-preview.service.d/*yanlan-kiro-p2-999d588.conf` 和 `/etc/systemd/system/yanlan-paper-ui-review.service.d/*yanlan-kiro-p2-ui-999d588.conf`（旧的 624ef50 / 2959464 drop-in 仍在，会自动生效）。
2. `ln -sfn /opt/yanlan-v03/releases/624ef50e7e894eb68ff1f20cdf06e466ed5d7ca0 /opt/yanlan-v03/current`；`ln -sfn /opt/yanlan-v03/frontend-releases/29594647f13b342fea8fdd98a82688ad3d4f9e69 /opt/yanlan-v03/frontend-current`
3. 确认没有活跃聊天后：`systemctl daemon-reload && systemctl restart yanlan-v03-preview yanlan-paper-ui-review`
4. 无数据库迁移，DB 不需要动。如只需关闭 P2 能力：把 drop-in 中的三个 `KIRO_CLI_*_ENABLED` 改为 false 后重启即可。

## 8. 用户验收步骤
1. PWA：打开檐岚，与「测试专用」正常对话，确认流式输出、Credits、时间显示正常。
2. 语音：录一段语音发送（只发语音），确认气泡、转文字按钮、语气显示正常，回复内容与语音相符。
3. 工具与记忆：让它「记住一件事」，在记忆页看到新卡片；需要新版召回时，在该伙伴的记忆设置里开启 V1。
4. 轮换：在轮换设置中只绑定一个聊天框并手动轮换，确认另一个聊天框不受影响。
5. Android：安装下面的 APK（覆盖安装，同签名），确认能登录、聊天，并检查推送通知。**真机与 FCM 推送尚未验证，需要用户验收。**
6. 其他伙伴（Claude P / API）照常聊天，确认没有变化。
