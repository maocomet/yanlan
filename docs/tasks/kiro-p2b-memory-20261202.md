# Kiro CLI P2B：现有记忆系统完整适配与隔离验收

日期：2026-12-02（北京时间）
仓库：maocomet/yanlan
执行：AGY（新对话框独立接手）
开发分支：feat/kiro-cli-provider-p2b（本任务书所在分支）
P2A 交付基线：feat/kiro-cli-provider-p2a @ 766e57ea2a8d72c4837af6232c450884a0402cc3
业务线前序基线：codex/yanlan-android-preview-phase2 @ 29594647f13b342fea8fdd98a82688ad3d4f9e69
本轮边界：仅 yanlandev 独立 worktree + 隔离 PostgreSQL + 隔离 Kiro 账号/合成记忆。**不合并业务分支、不部署 CC 生产环境、不发布 PWA、不打包 APK、不修改生产助手，不自行开始 P2C。** P2C 完成且整体验收放行后，才按原定发布流程统一上线。

## 0. 接手方法与必读材料

先 fetch，核对 P2A 交付 SHA、本分支与当前业务线真实头部；记录分叉与业务线新改动，必要时在独立分支解决相关冲突，勿从旧 dev/main 开发，勿覆盖别的 worktree 或 force push。
- 本分支继承的 P2A 报告：docs/reports/kiro-p2a-tool-runtime-result-20261202.md
- P2A 任务书：docs/tasks/kiro-p2a-tool-runtime-20261202.md
- P1 生产报告：docs/reports/kiro-p1-deploy-result-20261201.md
- P1 开发报告：feat/kiro-cli-provider-p1:docs/reports/kiro-p1-provider-result-20261201.md
- P0 真实协议报告：docs/kiro-p0-and-cc-maintenance-20261201:docs/reports/kiro-cli-p0-auth-result-20261201.md
- 读 src/kiro-acp/（bridge-broker、process-manager、protocol、runtime、session-coordinator、steering）、src/chat/（generation-create、lifecycle、retry、abort）、src/context/（memory-reference、recall-dedup、recall-epoch-ledger、native-recall）、src/memory-recall/、src/memory-retrieval/、src/managed-memory/、src/memory-checkup/、src/rotation/、公共 Tool Runtime/MCP/工具箱、对应 UI 与测试；以实际代码定位，不猜接口。检索最新记忆任务书和修复报告以确认实际生效策略。
- P2A 已通过 34 文件/317 用例、真实 Sonnet 4.5 与 Haiku 4.5 工具闭环；开发测试账号仅 8 个模型、无 Opus 4.5，不能据此推断生产账号也无 Opus。保留模型白名单/不静默 fallback。
- 自主完成普通技术问题，用户不需要传话或逐项确认；仅真实账号本人 device flow 或无法安全推进的实质阻塞才找用户。不得复制生产凭据、真实私聊或真实记忆。不要借本轮清理生产磁盘或更改备份策略。

## 1. 目标、原则及分阶段放行

Kiro 作为聊天提供商使用 Yanlan **同一套** 资料卡、召回、记忆工具、待办和记录展示，保持现有普通 API/Claude P 逻辑不变。Kiro 会话是有状态的，不能简单删除 isKiroRuntime 的跳过分支就算适配；必须验证实际送达的上下文和持久化账本一致。复用 P2A 的 UDS/stdio MCP bridge、PrivateToolRuntimeService、UnifiedToolExecutor、BridgeGenerationRegistry 和公共审计，不建第二套记忆数据库、检索引擎或工具执行器。
先做只读注入/召回和工具权限补测，再开放合成记忆写入与待办；每阶段有真实协议证据。无法可靠实现的能力保持拒绝并报告 CONDITIONAL GO/NO-GO。默认保持 P1/P2A 关闭态行为，可使用内部默认关闭的部署 gate 保护记忆能力，禁止新增用户重复配置的 UI 开关。现有每助手工具授权、功能模型和记忆模式配置仍是权威。

### 1A. P2A 遗留安全核对（写记忆之前必须完成）

- 实际审阅 bridge-broker.ts 的 PermissionTicket 与 tools/call：当前票据以 toolCallId+toolName 签发，但消费按未使用的同名票据查找。验证实际 ACP permission 与 stdio MCP call 是否有可稳定关联的 ID、参数或官方顺序契约。测试同名并发、乱序、不同参数、重复审批、取消后迟到调用、无票据直连。不能把同名票据或 FIFO 假设当作严格调用绑定。
- 若协议可关联，绑定当前 session/generation、具体调用 ID 与规范化参数（如真实协议可提供）并一次性消费。若无法直接关联，基于实测协议做安全串行/拒绝不明确审批等最小方案；若仍不能证明副作用调用安全，保持写/删/拆/合并及待办变更等工具拒绝，报告阻塞，不用提示词或全局 allow_always 代替强校验。不要改变现有用户正常授权的交互。
- 检查 toolbox_search/toolbox_tool 动态目录：不得通过通用包装器、嵌套 tool name、伪造同名 MCP、模型参数指定身份等绕开阶段过滤、助手授权、运行期间撤销、工具确认与审计。实际目标工具同样校验（含 P2C/未支持工具）。权限拒绝须有零副作用证据。保留 P2A 内置 fs/shell/terminal 禁用、autopilot=off、contentCollection=disabled、最小 clientCapabilities、单路按需和内存回收。
- 审阅取消与并发、租约/幂等：避免成功写入后异常被自动重复执行；对重新生成/编辑/进程重启/重放采用已有业务幂等和审计语义，不把历史 tool result 当新请求。明确已完成副作用不可凭取消撤销。
- 沿用现有公共工具预算（P2A 对齐单轮 49 次），不另加任意低上限/短超时；新旧阶段工具开关均做回归。

### 1B. ALWAYS、固定资料卡与当轮 RECALL

实际代码起点：
- generation-create.ts 当前用 isKiroRuntime ? undefined 跳过 memoryRecall，并用 !isKiroRuntime 跳过 memory_initialization；普通路径将 ALWAYS 拼入 systemPrompt，将 renderedReference 通过 withMemoryReference 放入最后 trigger，且可能由 lifecycle 的 recall_active.pending 在执行前完成审核。
- session-coordinator.ts 的 buildKiroPromptText 在 load/reuse 仅传 trigger，在 new 才传有界历史与 prior_tool_results；steering 与 configHash v3 已包含系统提示、人设、模型、工具目录。需处理冻结快照和实际有效会话模式（plan load -> reuse / load / 有条件 new）一致性。

要求：
1. 固定四类（AI 档案、用户档案、纪念日、亲密 pin）及常驻 ALWAYS 按当前生效策略完整注入，不误送小模型审核。沿用 memory_initialization / initializationGenerationId / epoch 语义；初始、更新、删除、编辑、重试、切换提供商都能正确生效。区分长期固定资料和每轮动态引用，选取 steering 或 prompt 的稳定方案，报告选择理由；不能每轮因动态召回导致 configHash 变化而重建整个会话，也不能让同助手不同会话的冻结人设/资料互相覆盖。注意 prepareAgentSteeringWorkspace 当前会在计划和执行两处写入：并发排队、取消、同助手多会话不得把另一轮快照写错。不要把记忆内容写进日志或公开文件，工作区最小权限。
2. 接入现有关键词常规召回及混合召回（BM25、Embedding、自定义评分、RRF、小模型审核，含 shadow/active 流程），遵循实际最新配置与审核豁免；未配置、审核失败/超时、会话变更等沿用现有语义，不静默切换/假装已召回。不强制用户重复配置，也不新增额外召回数量、审核时间、候选量限制。历史用户希望符合前置条件的候选全送审、再由小模型挑选；如当前代码仍存在 MAX_RECALL_UNITS/4000 token 等公共最终注入预算，区分候选送审与最终上下文预算，记录其现状，本轮不擅自全局改策略，也不另加 Kiro 限制。
3. 使用已有审核结果、冻结 memory snapshot、withMemoryReference 及 UI 事件契约；真实 new/reuse/load 每轮都验证当轮 RECALL 是否实际出现在发送给 Kiro 的 prompt（包含 active reviewer 完成后的最终内容，而非审核前占位）。避免重复拼接、漏掉 late reviewer 结果、把参考写入用户可见 content。保留“我想起……”等当前格式与元数据时间。
4. 复用 deliveredEpochRecallIds / recall-dedup / native evidence 机制，必要时为 Kiro 增加最小适配，不把 Kiro session id 误传为 ccSessionId，不污染 Claude P 的 native ledger。明确区分已选候选、已冻结、已提交上游、已确认送达；不能只因创建了 generation 或模型自述就记为已送达。对失败/取消（发送前与发送后）、真实 session/load/reuse、进程回收、有效 new 重建、编辑/重新生成和跨 provider 处理实际历史与账本一致；若无法确认上游接收状态，不直接当作已送达或自动重发副作用。
5. 同一 Yanlan context epoch 的 RECALL 按当前公共去重语义仅召回/展示一次；若 Kiro new 重建需要恢复已交付记忆，仅作为有界历史参考恢复、不算新的召回事件，不重复计账；若已不在可恢复历史中，按公共策略明确处理，不为去重而永久丢失。新 epoch 可按现有规则重新召回。防止本轮新写入的记忆在同轮/同 generation 被回捞（候选时间边界、冻结快照、retry、异步审核都测），不通过新增全局冷却掩盖。资料更新/删除时确认旧 Kiro 会话的残留历史语义，不承诺物理遗忘已传给上游的内容。
6. 预取/召回审核不应长时间占数据库锁、卡住 SSE 或阻塞无关助手；沿用现有 prefetch 与会话版本校验，测试短/长历史发送延迟，不为每次普通续聊重新读取/重放完整长对话。记录发送至首帧和召回审核耗时（与 P2A/普通 provider 对照），不要为性能牺牲正确性。

### 1C. 管理工具与每日记忆整理

- 在 filterKiroP2aTools 的现有阶段门禁上做明确放行；按仓库实际 MEMORY_TOOL_NAMES、TODO_TOOL_NAMES、工具箱目录与授权配置启用 P2B 所需工具。不要简单删除全部过滤条件。继续拒绝未计划的 reading/wakeup/附件/social 等无关能力（如 social 类中存在记忆依赖，单独核对并列出，不顺手开放）。
- 写入/查询/修改/拆分/合并/删除/恢复（仅现有支持的操作）全部走现有 managed-memory service 和工具执行器。保留现有数据 schema、关键词、关联、历史版本、回收站、审计及原有确认流程。核对跨助手/公共记忆访问规则，严格复用原有可见性，不因使用 Kiro 扩大访问权限。
- 适配每日待办、apply_memory_todo、旧 resolve_memory_todo 以及现有直接 memory_* 工具对待办状态的影响；保留原有保留原样、改、拆、删、合并、冷却、处理状态、关联与版本历史、固定资料卡/常驻排除、时区与每日边界。具体行为以当前代码和测试为准，不凭旧讨论另定义规则；发现现有不一致，区分 Kiro 适配缺陷和全局既有问题并报告。
- 每日自动任务与功能模型区分：若现有 scheduler/审核模型可独立于主聊天运行时工作，复用它并验证 Kiro 助手完整可用，不无谓切换为 Kiro。若必须由 Kiro 完成管理回合，使用专门隔离的维护 generation/session、严格限定为既有记忆整理任务与授权工具，验证不会污染主聊天、触发递归召回/写入或抢占活跃聊天；不要直接解禁所有 maintenanceTask 或让普通功能模型任务走 Kiro。若不能在 P2B 安全闭环，留下 P2C 前置依赖、明确未通过项，不能声称已完成。
- 验证每次写操作的幂等和事务边界、待办状态、调用审计、取消后结果、历史工具结果只读且不会重执行；重试不自动再写/删除。记忆写操作全部使用合成 fixture/隔离库，严禁真实伙伴记忆或生产数据。
- UI 沿用既有聊天召回记录（发送/收到时间与审核、召回来源）、新旧模式对比、待办管理、工具盒界面。不得把记忆元数据塞进消息正文；不额外新增配置页、弹窗。现有 APK 不打包，但检查共享 API/事件投影及移动视口/PWA；明确哪些是 mock UI，哪些是真实模型联调。

## 2. P2C 边界（不提前做）

P2B 必须尊重已有 epoch 标识、会话失效与手动/自动轮换的数据契约（回归测试模拟 epoch 改变），但 Kiro 原生 80% 压缩、真正自动/手动上下文轮换的 Kiro 运行时适配、长对话极限与生产部署留给 P2C。不要改全局轮换阈值、调用限制、备份或生产发布流程。主动唤醒、语音通话、共读、附件、非记忆功能模型等未开放能力仍保持 P1/P2A 语义。

## 3. 测试与验收

### 3.1 真实 Kiro 账号测试
使用官方 Kiro CLI ACP V3 与隔离账号，Sonnet 4.5 必测，其他可用模型最小兼容测试（Opus 4.5 无法访问则如实记未测）。合成独有 nonce，结合实际 outbound prompt、SSE、DB、调用审计证明：
- new 首轮四类固定卡和 ALWAYS；正常 reuse 第二轮新 RECALL；进程回收后真实 load；人设/资料变更后重建；验证未召回项不误传、召回项不重复显示、原历史仍正确。
- 关键词与混合模式（含真实配置的审核模型；没有配置须明确阻塞/未测）；shadow/active、审核豁免与异步完成；真实模型能使用被选中的记忆，不仅是自述。使用可观察 nonce，不提交真实私聊。
- 至少一次真实模型调用安全批准后的合成记忆写入、随后读取/查询核对；真实模型执行一次合成待办处理（写操作权限门禁未通过则停止并记 NO-GO）。其余写/删/拆/合并、版本/冷却用自动化全覆盖，必要时增加最小真实请求，不无谓耗 credits。
- 记录各轮 Credits、首帧/总耗时、PSS、调用 ID、冻结快照与交付状态；无权限绕过，无重复副作用，无进程/桥接残留。

### 3.2 自动化与回归
- 专项：真实或 mock ACP + 隔离 PG，从 HTTP→召回/审核→Kiro prompt→工具→SSE→DB→消息/待办读取。覆盖 new/reuse/load/实际重建、取消前后、重复事件/replay、审核返回前换会话、编辑/重试、同轮写入去重、同助手不同会话、跨助手、旧 epoch/新 epoch、普通 provider 切换。覆盖工具许可同名乱序/重复/参数不一致、动态 toolbox 目标校验、撤销与中止的零副作用。
- 覆盖固定卡/ALWAYS 完整性与更新、两种召回、审核豁免与候选池、最终注入去重、失败与 delivered ledger、既有待办全部状态/冷却/时区/直接工具处理。不能把 mock 通过当作真实闭环通过。
- 重跑 P2A 34 文件/317 用例对应套件（含 P1 与 CC/普通 API 回归）及现有 memory-recall、hybrid/embedding、reviewer active/shadow、managed-memory、memory-checkup、context/epoch/rotation、相关 UI/生命周期测试；增加 P2B 专项。实际代码若更迭，列出等价套件和数量；不删测试求绿、不隐藏 flaky 或跳过。
- typecheck/build/build:scripts/lint/相关前端语法检查；原则不增加 DB migration，若确需最小共享账本字段，先说明无法复用原因，向后兼容并验证新库/升级/幂等/回退，禁止触碰 CC 专有表。
- 移动视口 Playwright 验证召回结果、审核展示、工具执行与待办状态、长对话发送/取消；不发 PWA，不打包 APK。核对默认关闭态 P1/P2A、其他提供商及既有工具/记忆业务无回归。

## 4. 交付、停点及后续发布约定

将代码、测试、可复现实验脚本与中文报告提交 push 至 feat/kiro-cli-provider-p2b；报告固定路径：
docs/reports/kiro-p2b-memory-result-20261202.md

报告必须写清：
1. GO / CONDITIONAL GO / NO-GO；基线与最终 SHA，改动清单，真实环境/CLI 版本/模型目录；P2A 许可绑定与动态工具箱安全问题的验证、修复、尚存边界。
2. ALWAYS/RECALL 实际注入时机（new/reuse/load）、冻结快照、审核与 delivered ledger 去重规则；图或脱敏证据证明重建、取消和变更行为。
3. 管理工具与待办实际行为、每日自动整理与功能模型路径，已支持/未支持的场景，不把现有功能模型复用说成已实现 Kiro 自身维护回合。
4. 真实请求与自动化测试矩阵、通过/失败/跳过/未测、耗时与 Credits/PSS、UI 验证、默认关闭与回归。提供脱敏可复现证据，不提交 .env、凭据、真实记忆、私聊、个人数据。
5. P2C 可复用入口和剩余事项（压缩、轮换、长对话与发布）；明确不合并、不部署、不发布、不修改生产助手。若意外触及边界如实报告。

完成后停在独立分支，向用户用大白话说明完成情况、风险、报告路径、是否可进入 P2C。不得自行开始 P2C 或生产发布。P2C 完成后，只有整体验收及用户发布授权明确、复核现有发布前置条件、测试通过，才由后续任务按仓库现行发布流程先部署后端和 PWA，再走 APK 固定签名 CI；不在 P2B 执行。若遇真实协议/权限阻塞，报告和安全的部分交付就是结果，不强行解禁。
