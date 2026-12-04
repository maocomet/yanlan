# Kiro P3 最终整合验收与发布 + 官方思考内容探测

日期：2026-12-04
仓库：maocomet/yanlan
执行：新 Codex 对话框
开发分支：feat/kiro-cli-provider-p3
P3 初版交付：ebfab2b51146e77e09b295d6b9a34a39f5f426b5
当前正式业务线：codex/yanlan-android-preview-phase2 @ 665148b263b7ee9417211489e66c7334f6da1818（开工先 fetch 复核）
P2 已正式发布的代码 SHA：999d588b063a0c385acbeabe87bd965963173e21
用户已实际使用 P2 数日，暂未发现问题。本轮不从零重做 P3，不另起架构或增加无关功能。完成 P2 同步、P3 真实验收、官方思考内容支持探测与必要接入，然后按用户明确授权执行原发布流程。

## 0. 新对话框接手
- 自行查找 yanlandev 上原 Codex 的 P3 worktree（git worktree list、git status、分支及本地未提交改动），核对 GitHub 最新提交；旧对话已关闭，不依赖其上下文。原工作目录不可用则从远端 P3 建独立 worktree；不得丢弃未提交工作、覆盖其他 worktree 或 force push。
- 必读 docs/tasks/kiro-p3-companion-integration-20261202.md、docs/reports/kiro-p3-companion-integration-result-20261202.md，以及正式业务线 docs/tasks/kiro-p2-release-20261202.md、docs/reports/kiro-p2-integrated-deploy-result-20261202.md、P2C 报告及现行发布/签名 CI 文档。
- 使用独立测试 PG/角色/端口及 Kiro HOME/config/data/state/cache/workspace，合成数据；复用合法测试授权，不复制生产 OAuth、密钥、私聊或记忆。若确需账号本人 device flow 或合法 ASR/TTS 功能配置，才向用户明确请求；普通技术问题自行解决。开发阶段不操作生产，关键阻塞如实报告。

## 1. 同步 P2 正式版本（必做）
- fetch 正式业务线最新提交并合入 P3 分支，保持历史，不 force push。当前 P3 与 665148b 分叉于 cc24236，P3 ahead 9/behind 4；实际以 fetch 为准。
- 注意两边共同修改 generation-create.ts、runtime.ts、session-coordinator.ts 等。保留 P2 已上线修复：voice_input_v1 derived_text + text 顺序与语气、时间前缀、空语音/失败/未就绪错误、空 prompt 上游拒绝、历史不支持附件占位、语音触发 RECALL、真实权限/记忆/轮换行为。结合 P3 已实现的增量摘要/唤醒、取消、通话及 PDF 派生文本路径；禁止合并冲突时把 P2 修复回退。
- 对照 P2 部署报告重新测试纯语音、仅转文字、语音+文字、历史语音、记忆召回、绑定 A/B 隔离、ALWAYS+最近30条对应完整历史轮次、新增100条可自定义（不是100轮）、Credits/时间戳；保留70%提前轮换与80%原生压缩处理，不复活旧午夜轮换。每日待办 partial 属现行可接受状态，未处理跨日重新进入符合资格的候选池；不要强制完成或改策略。已有功能模型配置与用户绑定不改。
- 核对 P3 共读采用独立子会话、首次从主聊天冻结上下文初始化，后续增量和总结回投。原任务书要求绑定主聊天与消息连续性，不强制重构为共享同一 native session；核实真实可见性与原业务语义，报告与既有实现的区别。

## 2. P3 真实联调（发布关键门禁）
P3 初版 55 项 Kiro 测试通过、346 项跨模块通过（长批次两项新终态断言失败，冻结后复测通过），主要 Mock ACP；真实登录 Kiro、外部 ASR/TTS、设备与资源未验。必须补齐真正的端到端验证，不能只跑 Mock。
- 登录态官方 kiro-cli 3.8.0 ACP V3（核实实际版本与 capability），Sonnet4.5 必测，Haiku4.5 对照；Opus4.5 如账号目录有则测试，没有就诚实记录。无需升级生产 CLI 或消耗大量额度。
- 聊天：真实流式文字、语音输入、AI 输出 TTS、表情及混排、取消/重试、新会话和历史恢复、工具/记忆/时间、真实 Credits。真实 TTS 用已有合法配置；验证不重复播放/合成、不把思考内容读出、不污染正文。
- 通话：真实 Kiro + 已授权 ASR/TTS 的端到端路径，合成录音/实际音频可控验证，区分真实麦克风/模拟音频。两阶段插话压低音量、确认与误判恢复、heard/unheard、取消后失效重建、主动/用户/空闲挂断、开始结束事件、轮换延迟（有待轮换时挂断后两轮普通文字；语音/唤醒/共读不误计）。沿用现行通话30轮策略、VAD、AEC、ASR过滤，不重写。PWA 浏览器与 Android 真机不能混称。
- 共读：真 Kiro reading 工具受限授权、分段读书、批注、暂停/恢复、前台抢占、总结只写入绑定主框一次、后续普通聊天真正收到总结、重建/压缩与轮换一致。核对 reading_summary_delivery_v1 的 kiro: 标识、完成 run 与实际会话交付证据，不能重复或遗漏，不伪造 cc_*。修复真正影响 P3 的浏览器第130行延迟轮换分组问题；若对照旧基线确属旧断言/旧问题且不影响当前真实行为，记录证据，不为求绿改正确逻辑。
- 唤醒：真实 scheduler/runner→ACP→可见消息交付→下一轮聊天；绑定不同聊天框、定时/空闲/立即测试、安静时段、静默/取消/前台抢占、计划变更/重启、真实 Credits，隐式触发不伪装成用户发言；静默和取消不产生错误可见消息或重复通知。
- 组合：同一助手多对话框 A/B，通话/唤醒/共读/轮换可独立绑定；至少验证一条混合真实链路，确认前台优先、单路排队、无死锁、epoch 与数据库可见历史一致，工具授权/票据/撤销/幂等/取消/重放不退化；已有 provider 不受影响。
- 附件：以实际 ACP 协商能力为准，已解析 PDF/派生文本与历史占位验证；未经证实的原始二进制继续明确拒绝。不要引入新 OCR/上传系统或开放 fs/terminal；原生多模态不作为 P3 核心发布门禁。
- 资源：真实 Kiro 长上下文、后台任务与通话组合测首帧/总时延、排队、PSS/RSS/cgroup峰值/磁盘/回收；P3 报告421MiB 是 mock 环境不是生产容量证明。保留现有1024MiB Kiro回收线、1536M服务MemoryMax（先核对实际）、300s idle、安全门禁、单路运行，不任意提高上限。真实关键链路失败先修；缺合法测试依赖不得伪造，报告未测并不启用受影响功能。P3 目前单一 KIRO_CLI_COMPANION_ENABLED gate，如关键功能未验且无法安全隔离，不开启整个 gate，不用生产作为首轮破坏性测试。

## 3. 新增：官方公开思考内容（先探测，可选增强，不阻塞 P3）
参考 Kiro 官方 ACP V3 https://kiro.dev/docs/cli/v3/acp-migration/ ：session/update 的 sessionUpdate 有 agent_thought_chunk（客户端可展示的思考内容）与 agent_message_chunk（正式回复）。https://kiro.dev/docs/cli/chat/settings/ 说明 CLI 思考显示设置 chat.showThinking 与复杂请求；不要假设该设置也控制 ACP 或全部模型，实测为准。使用公开协议及官方支持的协商能力，仅接收上游主动公开的 thought；不读取隐藏内部推理、绕过限制、反编译、伪造思考或诱导模型在正文输出隐藏推理。
- 核对 src/kiro-acp/protocol.ts parseKiroSessionUpdate 当前仅解析 agent_message_chunk 为 text_delta；process-manager.ts 当前 onTextDelta；runtime.ts 当前发 text.delta；公共 lifecycle 已有 reasoning.delta 存储/SSE（复查现有各 provider 的事件、UI 组件、持久化、权限与大小边界）。在隔离登录账号探测真实 session/update，使用短而适当复杂的合成推理题，Sonnet4.5/Haiku4.5/Opus4.5（如可用）及一个其他有推理能力模型，核对官方公开的 effort/配置选项（实际 catalog/configOptions），是否产生 thought、content.type、增量/完整、与正文/工具交错、重载回放、取消、是否有官方 reasoning usage。记录模型、配置、事件类型、次数、长度和合成脱敏示例；不输出真实用户思考/凭据，不为触发而反复耗额度。模型无事件不等于无内部推理，不把 spinner/工具参数/摘要/普通正文当 thought；无官方 token 数则 reasoningTokens 保持 null。
- 如官方真测有公开 thought，最小接入：协议独立 thought_delta 分支→process manager 独立回调（同一有序 chunkChain、当前 session/generation 校验、replay 忽略、取消/迟到防护）→runtime 复用现有 reasoning.delta SSE/持久化/折叠展示；根据现有 lifecycle 消息关联规则保证首个 thought 早于正文也能正确归属，只有 thought 无正文时按真实终态处理，不虚构正文。不要发成 text.delta、混入可见答复、TTS、表情解析、工具调用、记忆写入/召回、历史重建提示或阅读总结；不额外重放 thought，native session 自身行为不改变。沿用现有 reasoning 数据/显示策略（不新建 UI 开关、不新增数据库迁移，确需改动先说明），隐藏后台唤醒/维护的未交付内容不泄漏。普通会话与通话界面按原有 reasoning 展示能力适配，优先保证音频路径不读思考。Credits 仍使用真实 turn_completion，不用 thought 字符数估算。
- 测试分片、空/未知 content、无 thought 的模型、thought-only/错误/取消、reconnect/SSE replay 去重、历史查询/刷新、跨会话隔离、工具交错、共读/唤醒/维护隐私和 TTS 不朗读；真实模型验证前端折叠区与正式正文分离，既有 API/Claude P reasoning 不回归。
- 若当前 CLI/账号/模型没有公开 thought 或无安全稳定接入方案，记录证据与支持矩阵，不硬改、不伪造，继续独立完成 P3；思考内容不作为 P3 发布必需项。若探测后实现有回归，撤回该独立增强提交再发布 P3，不牵连已稳定功能。

## 4. 回归与发布门禁
- 模块独立提交，合并后重跑 P2 47项及 P3 55项对应套件（以现有去重计数为准）、关键 cross-module 39文件、P2 voice/checkup/rotation/reviewer/工具权限/附件、旧 API/Claude P、UI移动视口。冻结最终候选后再跑，避免测试中改代码造成混合统计；旧失败对照相同基线，新增回归必修，不宣称全仓绿。typecheck/build/build:scripts/lint/verify:migrations/前端语法，Android 生成 www 后 policy/migrations/assets，固定签名CI不换渠道。没有新增 migration 优先。
- 先提交开发验收报告 docs/reports/kiro-p3-final-verification-20261204.md：最终 SHA、同步 P2 SHA、真实/mock/未测矩阵、thought 模型能力与是否接入、真实资源、回归与已知风险、P3 gate 放行结论。核心链路 GO 才允许合并正式业务线。无 Android 设备不称真机通过：可在其他核心真测与构建通过后按用户授权灰度发布，设备专项由用户验收；如确有安全/数据完整性阻塞则停止。思考内容可缺省。
- 用户发来的指令明确授权合并部署且指定适用维护窗口时，自动继续下面原流程，普通步骤不重复问；否则停在验收报告等一次明确授权，不自行操作生产。先 fetch 最新业务线、合并 P3、重跑关键回归，保护 P2 修复；保持旧配置与绑定。
- 按既有风险分级发布流程检查最近可恢复本地备份及 R2 副本、磁盘/cgroup、PG/CC Worker 依赖与固定 release node_modules；不无故新增全量备份或清理、不重启 PG；在授权窗口确保活跃聊天/通话/维护安全结束后部署后端与 PWA，保护 Claude P，验证 healthz/readyz、旧 provider、P2 与 P3。复用现有 Kiro 生产官方安装与认证，保留 P2 gates，P3 companion gate 仅在关键验收 GO 后开启并先用测试专用助手受控灰度（内部 gate 全局，核对其他 Kiro 助手可能受影响；不批量改助手权限/音色/绑定/唤醒计划）。异常关闭 P3 gate 或按原流程回退，数据保留。
- PWA 通过后原 GitHub Actions 固定签名 Release APK 打包，核对版本递增、同签名、后端/PWA/APK 同一代码 SHA，提供 APK/CI/release链接、真机与 FCM 验收方法；不伪称未实际验的推送或真机录音。报告 docs/reports/kiro-p3-integrated-deploy-result-20261204.md（实际日期变化可注明），含最终合并/发布SHA、备份、服务状态、gate、真实冒烟、已知问题、回退、用户验收步骤。完成后停住，不自行扩展 P4。
