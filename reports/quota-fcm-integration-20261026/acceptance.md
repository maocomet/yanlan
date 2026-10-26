> 更新：当前凭据核验、额度过期状态和最终发布门槛见 [final-release-preparation.md](final-release-preparation.md)。下文旧依赖告警已由 security/assessment.md 的修复结果替代；原始旧构建不能直接充当安全回退产物。

# Claude P 额度与 Android FCM 联调／上线准备

后续依赖安全修复已完成：原 7 high／2 critical 的最新结论见 [专项安全报告](security/assessment.md)。本文件中依赖数量描述为修复前历史状态；正式部署及凭据门槛仍有效。

本轮使用 `codex/yanlan-quota-fcm-integration`，从 `5f12ee2` 继承 Preview 3；正式后端、前端和 Worker 的提交均是其祖先。未使用 dev，未重建 APK，未修改已验收 UI、正式服务、正式数据库或任何网络配置。

## 真实只读证据

2026-10-26 在实际 CC 主机本地检查 systemd 与进程环境；SSH 别名不可解析时没有把连接失败当作服务故障。仅记录开关、版本、数量和脱敏状态，不记录凭据及私人内容。

| 组件 | 实际状态 |
|---|---|
| 正式后端、纸页前端 | active；`b1965937b2e9018d2ec13d5ff344f4a6ef4f2400` |
| 自有 Claude P Worker | active；`fad92c6b5cdd8cb12b9475e5c8864cb7a50d8c24` |
| 正式迁移 | 31 项，最后 0030；0031、0032 均未执行 |
| 正式应用角色 | 与新迁移授权目标一致 |
| 活跃任务快照 | 普通 Generation、轮换 queued/waiting/retry_wait/running、唤醒 queued/waiting/running、自有 Worker active_runs 均为 0；上线前必须重查 |
| 磁盘 | 可用约 51 GiB；不是后续备份足够空间的永久保证 |
| 额度配置 | 额度端点开关已开，但独立授权文件尚未配置到 Worker；仍使用聊天注入 Token |
| Firebase | 正式推送关闭；项目 ID、ADC 文件配置均不存在 |
| Preview 3 | 继承 `52fc6f7`；客户端 Firebase 资源已构建验证。用户确认覆盖安装保留资料、截图正常；并未确认真实推送 |

### 额度不可用：确定结论与未知项

1. 正式 Worker 没有发布新的独立授权读取代码及其配置，这是独立额度授权成功却无法在正式应用生效的直接配置缺口。
2. 22:01:39Z 经 Worker **原有 HTTPS 代理**对独立 profile 作只读 GET，HTTP 200，实际返回 `five_hour`、`seven_day` 的使用百分比与重置时间；未返回 Opus 独立额度。数据不写死到 UI。
3. 同一调查中，使用正式聊天 Token 访问额度端点得到 **HTTP 429**。此次不能断言 429 是 scope 错误，也不能仅据此判断账号无额度；没有反复请求绕过限流。
4. 独立 profile 的 `user:profile` scope、有效期、refresh credential 存在性已核对。检查时剩余有效期约 96 分钟；不代表未来批准上线时仍有效。
5. **技术上尚未证明两个授权属于同一账号**：聊天 profile 的 oauthAccount 元数据为空，独立 profile 有账号元数据，无法直接比较 UUID。用户此前口头确认不能替代本次技术核验；不存在“不一致”的证据，也没有“已一致”的技术证明。核验前不把独立额度接入正式聊天账号。
6. 用量端点是兼容接口，不能声称是稳定公开 API。401/403、429、网络失败、过期授权及旧缓存须分别对待。旧 Worker 将部分失败统一归为 request_failed，不能从其 UI 还原缺失的原始原因。

## 本轮代码

- `src/cc-worker/quota.ts`：保留单飞、10 分钟成功缓存、退避和有限陈旧数据；只允许内部定义的错误类型向外暴露 `usage_rate_limited`、`usage_upstream_error`，不透传上游正文。其他未知错误仍为 request_failed。
- `src/cc-worker/quota-auth.ts`、`main.ts`：独立授权目录增加属主检查；可配置 `CC_QUOTA_EXPECTED_ACCOUNT_ID`，只接受已核验账号对应的私有 profile 元数据。缺失、不同账号、过期、scope 错误、宽权限或链接都拒绝读取；独立授权失败不回退到聊天凭据。账号 pin 只是防止之后续授权换错账号，**不能证明初次绑定与聊天账号一致**。
- 续授权后每次实际刷新重读文件，支持安全的原子替换，不需为换 access token 重启聊天 Worker；仍有缓存周期，不承诺替换后立刻刷新。配置中的账号 pin 不传入 Claude 聊天子进程。
- `src/android-push/fcm.ts`：将 Firebase ADC 查找、初始化也纳入错误脱敏边界；配置凭据错误进入明确的永久失败类别，不把私钥路径或 SDK 原始异常透出，不影响模型再次生成。
- 专项测试、隔离恢复脚本、既有回归 CI 增加本分支和恢复检查。没有新增迁移，仍复用 0031／0032；没有修改已验收 UI。

### 授权维护方案

首次接入必须先在用户可控的安全渠道核对聊天账号身份，再把**同一账号**的独立额度 profile 绑定到 Worker，固定该账号 UUID。UUID 由受控配置流程读取并固定，用户无需手填；仅留在安全配置中，报告不公开其值。保留聊天凭据和现有 Session 不变，继续走原代理。

当前实现**不会自动调用未验证的 OAuth refresh 端点**，也不会为了续期发送模型消息。具备 refresh credential 不等于已有自动续期能力；`auth status` 也不被当成保证续期的命令。第一版安全维护方式是在独立 profile 中通过官方 `claude auth login` 续授权，清除该维护子进程中可能抢占身份的聊天 Token/API Key，仅保留既有代理；此操作涉及 OAuth 写入，仍需用户本轮单独批准。更新后检查账号 pin、文件权限、有效期，再做一次只读额度查询。失效时显示需重新授权；额度故障不阻止聊天。以后若实现自动续期，须单独验证官方 CLI 的刷新行为、单写入者、刷新凭据轮换、原子替换和撤销恢复，不能宣称本轮已经完成。

官方参考：[Claude Code 登录与独立账号](https://code.claude.com/docs/en/authentication)。不向用户索取 Token 正文。

## FCM 联调与真实边界

复用 Preview 3 的设备注册、加密 Token、限定用途 renewal secret、设备注销、完成事务内 outbox、单调已读游标、有限重试和原生通知。普通回复只在 Generation 已完成、有实际可见输出时入队；维护任务排除；唤醒仅 sent 入队，silent／failed 不入队。读取历史不补发通知；发送通知不再次调用模型。

- 看见消息末尾并确认已读后，服务端／客户端抑制多余提醒。
- 前台其他页面由客户端轻提醒与未读标记；后台由 Android FCM 接收器决定系统通知。
- 生成中切后台不影响服务端完成后入队；弱网已读上报延迟仍存在提醒竞态，不承诺绝无多余提醒。
- 默认隐藏正文；只有用户明确选择才发送伙伴名或短预览。
- outbox 的 `accepted_at` 只是 FCM 接受；`received_at`、`displayed_at`、`opened_at` 分开，后者是客户端回执而非 FCM 保证。data-only 受系统、省电、网络和强行停止限制，回执也可能延迟；没有真实手机送达证据。
- 应用内提醒、服务端 outbox 和数据库仍是已实现／模拟验证；本轮没有 Firebase 服务端私钥，没有发送真实 FCM。

### 需要用户准备的 Firebase 配置

1. 在与 Preview 3 客户端一致的 Firebase **项目 ID** 下确认 HTTP v1 API 已启用；项目显示名称不等同于项目 ID。
2. 建立专用发送服务账号；采用 `roles/firebasecloudmessaging.admin`（Firebase Cloud Messaging API Admin），不要授予 Owner、Editor、Firebase 全局管理员。若采用自定义最小角色，需单独验证必需权限，不能猜测。
3. 优先受控的无长期私钥身份；当前非 Google VPS 若需 JSON 私钥，由用户在可信电脑生成并通过安全文件传输送至服务器受保护位置。**不要发在聊天、Git、APK、Android 构建 Secrets 或普通环境变量正文中**。
4. 批准后用 systemd 凭据文件挂载或等效的最小权限读取，Admin SDK 使用 ADC；只给 Yanlan 后端，不给 Worker、网页或 APK。凭据可单独撤销轮换。
5. 配置 Firebase 项目及凭据后，先校验项目匹配，再用不运行模型的测试通知验证。只有 FCM 接受／手机接收／显示／点击分别有证据，才能写成对应状态成功。

[官方 Admin SDK 发送与身份](https://firebase.google.com/docs/cloud-messaging/send/admin-sdk) · [官方角色权限](https://docs.cloud.google.com/iam/docs/roles-permissions/firebasecloudmessaging)。本轮未创建服务账号或私钥。

## 测试与恢复验证

命令（只连接 `_test` 独立本地 cluster，所有数据虚构）：

```sh
npm run typecheck && npm run lint && npm run build && npm run build:scripts
npx vitest run tests/android-push.test.ts tests/cc-worker-quota.test.ts tests/cc-worker-quota-auth.test.ts tests/cc-worker-config.test.ts tests/wakeup.db.test.ts tests/wakeup-cc.db.test.ts tests/release-upgrade-rollback.db.test.ts
node reports/android/preview3-20261026/application-role-check.mjs
DATABASE_URL="$TEST_DATABASE_URL" node dist/scripts/verify-migrations.js
node reports/quota-fcm-integration-20261026/restore-rehearsal.mjs
node tests/browser/subscription-quota.browser.mjs
node tests/browser/preview3-status.browser.mjs
node apps/android-client/test/notifications-browser.mjs
```

已完成第一批专项 6 文件 62 测试；迁移空库／旧库／重复执行，60 表、31 关键索引、28 CHECK 通过。实际应用角色各项 SELECT、INSERT、UPDATE 分别检查通过。恢复脚本真实执行 **虚构库 0030→0032→pg_dump→隔离新库 pg_restore→关闭推送代码降级→新增哨兵→再次升级**，保留数据，不删除新增列。

真实 Chromium：额度组件 33 检查、共享状态／已读 39 检查、Android 通知桥 mock 场景通过。额度值为虚构，桥为 mock，均不代表手机收到 FCM。新增账号 pin 测试及最终 CI 结果见同目录 validation.md。

### 正式备份尚未执行

只读检查发现现有发布脚本的完整一致性备份会停止正式后端与自有 Worker。本轮未获准停服务，所以**没有执行该脚本，也没有声称已备份及恢复正式数据**。上面的实际 dump／restore 仅使用虚构隔离库，不是正式资料恢复证据。

## 一次受控上线的待审批清单

当前不能直接上线。完整 CI 已通过，但依赖扫描仍报告生产依赖 7 项 high（详见 validation.md），须在上线前完成可达性和修复评估；不因功能测试通过而豁免。请一次性批准以下具体范围，且提供安全凭据／账号核验条件：

1. 选择空闲边界，重查聊天、唤醒、轮换和 Worker；暂停新任务领取及新生成入口，等待现有任务自然结束，不强杀 Session。短维护窗口仅涉及 Yanlan 自有服务。
2. 完整一致性备份正式数据库、附件、头像、记忆／Skill 持久化、配置、旧前后端构建和自有 Worker／Session 绑定；备份安全私有保存。实际恢复至受限隔离库及文件目录，比较完整性、约束、迁移台账、文件哈希；检查备份前后保护服务未变。**任何恢复失败则不迁移、不切换**。不把真实恢复资料作为模型测试或向外输出。
3. 执行增量 0031／0032，核验真实应用角色权限与表结构，不重建正式数据库。先保持推送关闭；部署本分支后端及共用 PWA、自有 Worker，保留当前构建。只有相应服务安全空闲才重启。无 Android 构建。
4. 在账号身份核验通过后，配置独立额度路径和账号 pin，必要时只续独立 profile 的授权。额度刷新正常且聊天健康后，再单独配置 Firebase ADC 并启用 `ANDROID_PUSH_ENABLED`。两个功能独立开关，一个故障不依赖另一个。
5. 正式检查实际 SHA、前端资源、登录、历史、上传、MCP 管理接口；不自动执行收费模型。先“不运行 AI”的手机测试通知，再由用户用真实聊天和原有定时唤醒验收。

授权范围不包括任何独立 Claude Gateway、其他 Worker、Cloudflare／DNS、Xray、GOST、代理、防火墙、SSH 或其他 VPS 修改。

### 回退

- 额度问题先关闭 `CC_QUOTA_ENDPOINT_ENABLED`，不撤销或覆盖聊天凭据；独立额度授权可单独撤销。
- 推送问题先关闭 `ANDROID_PUSH_ENABLED`，停止 outbox 消费；不删除设备、事件、回执、已读游标或新消息。FCM 接受后已在途的通知不能承诺撤回，客户端仍按已读／注销／去重检查。
- 严重问题时在安全边界切回已保留的 b196593 前后端、fad92c6 自有 Worker（推送关闭，额度关闭），保留 0031／0032 表列。不得恢复旧生产库覆盖上线后数据，不做 down migration，不清空 Session。
- 在测试库已验证“推送关闭＋保留扩展 schema＋再升级”；正式构建路径、配置备份、回退指令须在批准后的发布工单中再次实测与记录，不能把隔离代码降级称为正式回退已演练。
- 只回退代码不表示数据也回退；任何完整性疑虑先保护最新数据，保留原服务并报告。

## 手机验收（部署批准并完成之后）

1. 不重装、不清数据，用现有 Preview 3；PWA 刷新到新资源。设置→提供商→Claude P 查看真实已用百分比、重置与更新时间；不可用不显示假 0%。
2. 消息通知中允许 Android 权限、启用主动消息通知，确认设备注册状态；点击测试通知，不启动 AI。
3. 分别测试前台当前聊天已读、前台其他页面、后台、锁屏。对照 accepted／received／displayed／opened，确认点击经过解锁进入正确聊天。
4. 由用户正常聊天时生成中切后台，确认完成后仅一次提醒；重新同步历史不补发旧提醒。断网后重连查看真实消息，不重复生成。
5. 验收原有定时唤醒真实回复完成后的通知；选择沉默或失败不应通知成功。默认正文隐藏。
6. 关闭通知、退出登录后不再收到新的私人通知；Token 变化和多设备由后续真实运行确认。

当前需要的是上线及凭据接入批准，不需要重新提供 APK 或再次修改 UI。
