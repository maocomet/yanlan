# Kiro P2 收尾修复、整合验收与正式发布（AGY）

日期：2026-12-02
仓库：maocomet/yanlan
工作分支：release/kiro-cli-p2
开发基线：feat/kiro-cli-provider-p2c @ cc24236f7840971c16909e635cb3193b2e11e6af
正式业务线：codex/yanlan-android-preview-phase2 @ 29594647f13b342fea8fdd98a82688ad3d4f9e69（开工 fetch，核实最新实际业务线）
并行开发：Codex 独占 feat/kiro-cli-provider-p3，本次绝不合并 P3。
目标：修复 P2 收尾缺陷，完成发布门禁，按原定流程正式部署后端、PWA、固定签名 APK。用户本次明确要求发布；具体维护窗口遵守本次用户指令和既有安全窗口约定。

## 0. 接手及并行边界
先 fetch 并读 P2A/B/C 任务书与报告（特别 docs/tasks/kiro-p2c-context-rotation-20261202.md §7、docs/reports/kiro-p2c-context-rotation-result-20261202.md）、P1 部署报告、docs/kiro-p0-and-cc-maintenance-20261201:docs/tasks/kiro-p1-merge-deploy-20261201.md 及现行发布/签名 CI 文档、脚本。以当前真实代码为准。
使用独立 worktree、独立端口、独立临时 PG 实例/数据库与测试角色、独立 Kiro workspace/session/data/state/cache 及安全授权的测试账号；不可与 Codex 共用运行中的 CLI HOME 或数据库，不拷贝生产 OAuth，不抢用对方工作树，不 force push，不让两代理同时操作生产。若只能共用合法账号，协调真实请求串行、记录总额度；不要删除别人的临时文件、进程、依赖或测试库。P2 修复独立提交 push 供 Codex 后续同步；最终给出精确业务线合并 SHA。
普通技术问题自行解决，不要求用户传日志；仅本人 OAuth、缺失的合法功能模型配置、必须由用户选定测试助手/窗口、真正关键阻塞时询问。不要索取明文凭据或把真实私聊、记忆、token 写入报告。

## 1. 发布前修复范围（不开展 P3）
### 1.1 聊天输入框的语音消息（明确 bug，必修）
P2C src/context/attachment-parts.ts 把已就绪 voice_input_v1 的 audio_transcript 构造为 derived_text，含用户语音转写说明、原文字与可选语气推断；但 src/kiro-acp/session-coordinator.ts renderMessageText 仅拼接 type=text，忽略 derived_text，纯语音可能形成空 prompt 或丢正文。修复时复用现有归一化文本适配（src/runtime/types.ts contentPartsToText/messageTextContent 等，实际检查是否重复拼接），保留 text/derived_text 顺序与来源标签，不能静默丢失、重复转写或把数据当系统指令。不得声称支持原生音频、图片或文件。若无转写/失败/未就绪，保留公共明确错误和草稿，禁止空 prompt 上游调用；历史不支持附件遵循公共策略，若确实需降级则清晰标记未读，不假装看过。
实测仅转文字、纯语音气泡、语音+文字、语气元数据、失败与空转写、历史语音、new/reuse/load/重建/轮换后语音及当轮召回；实际 outbound prompt + 真实 Kiro 回复确认 nonce，前端仍显示原语音气泡、转文字按钮、语气与时间，不改变消息 content、不重做 ASR。注意现有时间元数据在 Kiro wire 中是否正确渲染，发现消息核心遗漏需最小修复；不用引入 P3 通话/TTS。
### 1.2 每日记忆待办
P2C 真测 Checkup Worker 生成待办但 runStatus=partial。读取 error_code/metrics/cursor/候选，复现原因：partial 是正常可接受状态，不要求全部处理或强制全部检查完成。验证当天 pending/deferred 未处理待办跨日 expired、符合现有资格的记忆重新进入候选池、未检查候选不丢；handled/kept 按既有冷却语义（当前14天），固定卡/ALWAYS 排除规则、时区、幂等、受限角色和无强制每日处理。对照 memory-checkup 既有失败，修真实缺陷，不改变现有策略、候选量/限制，不为全绿强迫处理。每日检查与旧午夜轮换是独立功能。
### 1.3 新版记忆召回实际联调
P2B/C 的 Reviewer/Embedding 外部模型只通过 Mock/Fake/PG，Kiro 主模型是真实账号。使用已获授权的现有功能模型配置，合成 fixture 验证常规/混合召回的实际配置、Embedding、BM25/评分/RRF、Active/Shadow Reviewer、最终 outbound 注入与 UI、固定四类豁免、同轮写入防回捞、同周期去重、取消/重建/跨周期。不得复制生产密钥到 dev；若只能在生产使用已配置功能模型，先通过隔离候选测试，再在受控测试专用助手/合成数据做最小真实灰度，禁止将未经证实的链路直接扩大启用。无配置或真测失败时不声称通过，不改其他伙伴功能模型，不静默 fallback；先修复，仍阻塞则保持相应未验证功能关闭或停止发布并说明。正常已有可用功能不应被全局禁用。
### 1.4 轮换与绑定
沿用现行 auto_enabled、绑定 conversation_id、整理 Skill、手动按钮及用户可调间隔。默认前端新增100条可见消息（不是100轮问答），后端130含30条保留基准；Kiro 70% 提前轮换及80%原生压缩检测保持。旧午夜 mode 不再是用户当前功能/发布门禁，不重新启用旧 enabled 或更改旧任务；核查生产是否有遗留启用，报告异常，不擅自改其他助手。
真实测试同一助手A/B聊天框、只绑定A、手动及自动触发只轮换A、B原 session/epoch不动、换绑/取消/重试、轮换失败原周期保留。成功后旧 Kiro session invalidated，下一轮 new 以最新人设、四张固定资料、ALWAYS、最近30条消息对应的完整轮次及新消息/按需RECALL重建；实际 wire/历史快照/账本对照，考虑预算与完整轮次，不把30当严格 wire 数量。检查 native compaction 后证据失效、load空回放重建、旧工具不重执行，测试长历史语音保留及实际配置阈值，不为测试改生产阈值。原有数据不删除。
### 1.5 回归与收尾
P2C 81文件723项通过（含44专项），另有12份基线对照套件既有失败。阅读 §6.3 逐项核实，不宣称全仓绿；修与本次记忆/轮换/工具有关的真实缺陷，过时断言可最小对齐，其他确认无关的旧问题记录后续，不大范围重构。测试 P2A/B/C、语音输入新增用例、现有 API/Claude P、默认关闭态、记忆/轮换/权限/动态 toolbox/取消/重放；检查 broker 预算并发计数与许可票据撤销/幂等（不放开权限，不新增任意限制）。重跑相关回归、typecheck/build/build:scripts/lint/verify:migrations、前端与 Android 静态资源契约。生成 apps/android-client/www 后重跑 assets.test.mjs 三项，不能跳过当通过。关键失败、新增回归或安全阻塞不合并。
不做 P3：实时语音通话、AI 输出 TTS、表情包、书房共读、定时主动唤醒、原生附件全面支持均维持原行为/明确不支持。P3 由 Codex 独立处理。

## 2. 合并与发布（用户要求完成，不另加流程）
完成隔离修复验收后 push release/kiro-cli-p2，提供稳定修复 SHA 给 P3；fetch 最新业务分支，处理冲突、核查没有 P3，合并 P2 至正式业务线，重跑关键构建回归。依现行发布脚本、备份/恢复和固定签名流程执行，禁止从旧 dev 或替换无关代码。
- 核实最近可恢复本地恢复点及 R2 异地副本，检查磁盘/内存/cgroup、PG/CC Worker 健康与固定 release node_modules 软链接。沿用现行备份规则，不无故再做全量备份/清理，不重启 PostgreSQL，不主动中断 Claude P Worker 会话；后端必要重启仅在用户授权维护窗口、确认活跃聊天和维护任务已安全结束时执行。
- 复用生产官方 Kiro 隔离安装、实际认证与模型目录，必要登录本人授权。保留 autopilot=off、contentCollection=disabled、单路按需、300s回收、1024MiB Kiro回收线及现有1536M服务MemoryMax（先核对实际值）；测 cgroup真实峰值，不擅自调高。保留所有原助手配置，只用现有“测试专用”或用户指定测试助手灰度；P2 工具、记忆、轮换门控按验收逐项开启（KIRO_CLI_TOOLS_ENABLED / KIRO_CLI_MEMORY_ENABLED / KIRO_CLI_ROTATION_ENABLED），不因旧午夜功能阻止开启已验证的新版轮换；真实 Reviewer 未验收时不得扩大范围。目标是验收通过后 P2 新能力可实际使用，而非仅部署关闭态。发布前与发布后各自记录实际 gate 值。
- 按原流程部署后端和 PWA，检查 healthz/readyz、SSE、模型目录、Credits、普通聊天/工具/语音输入、回忆显示、真实召回、轮换绑定及新会话，最少量合成测试数据，不破坏真实记忆，不批量迁移伙伴。验证旧提供商和 FCM 通知回归（按现有设备/权限，无法真机则标明）。如果异常及时关闭 P2 新 gate 或回退已知稳定 release，保留 DB 数据。
- 后端与 PWA 验收通过后，按仓库原有 GitHub Actions 固定签名 Release APK 流程同步打包、检查签名/版本/更新路径/资源产物；不要临时签名。提供实际可下载 APK 链接、CI run/release 链接及版本；无法真机验证标注待用户验收。确认 PWA 与 APK 同一业务 SHA/兼容版本。
- 如缺乏关键条件无法安全发布，先完成可完成部分并报告阻塞，不硬闯，不自行启动 P3。用户已授权本次发布，普通步骤无需反复确认；维护窗口依本次用户实际指令，未指定则只在用户授权安全窗口执行，不能擅自重启活跃服务。

## 3. 交付
报告 docs/reports/kiro-p2-integrated-deploy-result-20261202.md（若日期变化注明）提交正式业务线或按仓库惯例；包含修复与合并 SHA、实测和未测、partial具体原因和回流证据、语音 outbound 示例（合成）、真实 Reviewer/Embedding、轮换A/B及30基准、回归失败分类、备份恢复点与服务状态、门控状态、资源、PWA/APK版本与下载/CI链接、回退方法及用户验收步骤。报告清楚写明 P3 未合并；向 Codex 提供 P2 最终合并 SHA（GitHub即可，不让用户手工传代码）。完成停住等最终验收。
