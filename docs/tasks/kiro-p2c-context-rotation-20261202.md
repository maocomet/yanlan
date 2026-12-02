# Kiro CLI P2C：长期会话、上下文轮换、后台记忆整理及整合验收

日期：2026-12-02
仓库：maocomet/yanlan
执行：AGY（新对话框独立接手）
开发分支：feat/kiro-cli-provider-p2c（任务书所在分支）
P2B 交付基线：feat/kiro-cli-provider-p2b @ 9f7ff808b3ce996cb4d9bad452d93c7aaa0fca7d
P2A 交付：766e57ea2a8d72c4837af6232c450884a0402cc3
当前业务基线：codex/yanlan-android-preview-phase2 @ 29594647f13b342fea8fdd98a82688ad3d4f9e69（开工 fetch 复核）
本轮目标：在 yanlandev 独立 worktree、隔离 PostgreSQL、隔离官方 Kiro CLI 账号完成 P2C 与 P2 整合验收，生成可发布候选。开发阶段禁止接触 CC 生产、改生产助手、合并业务线或发布。最终发布按 §7 门禁执行。

## 0. 新对话框接手

先 fetch，确认真实分支头、工作树和相关业务线新增改动；从本分支继承 P2A/P2B 全部代码，不从旧 dev/main 或 P1 重新开发，不覆盖其他 worktree，不 force push。
必读（均按仓库实际内容）：
- docs/tasks/kiro-p2b-memory-20261202.md
- docs/reports/kiro-p2b-memory-result-20261202.md
- docs/tasks/kiro-p2a-tool-runtime-20261202.md
- docs/reports/kiro-p2a-tool-runtime-result-20261202.md
- docs/reports/kiro-p1-deploy-result-20261201.md
- docs/kiro-p0-and-cc-maintenance-20261201:docs/tasks/kiro-p1-merge-deploy-20261201.md（现有发布门禁参考）
- src/rotation/、src/memory-checkup/、src/managed-memory/、src/context/、src/memory-retrieval/、src/chat/、src/kiro-acp/、公共 Tool Runtime / MCP、相关 worker/scheduler、UI 与测试；另检索最近上下文轮换、记忆审核任务书及实际修复。
自主完成普通技术问题，不要求用户传日志，不为普通失败反复询问。只有真实 OAuth 本人授权、确实缺少可合法使用的真实 Reviewer 配置、无法安全推进的实质阻塞、明确生产授权/发布窗口及最终验收才联系用户。凭据由用户或已有安全配置提供，不复制生产账号凭据、私聊和记忆到开发环境，不输出 Secret，不任意提高账号/订阅权限。

## 1. 实施原则与阶段门禁

P2B 审核为 CONDITIONAL GO：Kiro 专项 34/34 通过，真实 Sonnet 4.5 已完成资料卡/召回/写入/待办，但真实 Reviewer 未测（HTTP Mock），回归批次合计 26 项失败、27 项跳过，自动后台整理未接入。当前 rotation/service.ts 仍显式拒绝 kiro-cli。不要将聊天内 apply_memory_todo 等同于 scheduler 自动整理。
阶段 C1：基线复核 + 原生压缩真实协议探索；C2：轮换与后台任务闭环；C3：P2B 补验收、全量回归及资源评估；C4：候选交付；生产发布必须经过 §7。
设计以 Yanlan 的 context_epoch_v1/现有业务轮换为长期管理权威，Kiro 原生 summarization 只是底层机制，具体可用能力先实测，不假定存在关闭或查询压缩的官方接口。只复用现有系统，不新增平行记忆、轮换或审批引擎。保留 P2A/B 的受控工具桥、参数哈希四元组票据、动态 toolbox 校权、隔离 steering、最小权限、单路按需进程、默认关闭保护、Credits 真实计量。不得开放内置 shell/fs/terminal 或全局 allow_always。

## 2. C1：真实上下文压缩与 native session 边界

- 使用官方 kiro-cli 3.8.0 ACP V3（如确需版本调整，先隔离测试并记录，不升级生产），合成上下文和测试账号，先记录 session/new/load/reuse、contextUsage、summarizationThreshold（报告观察为 80%）及 breakdown；验证百分比与具体模型上下文的真实含义、缺失/过期值、异步帧和压缩前后变化。不要把 Yanlan 的本地 token 估算当官方计费 token，也不要把瞬时百分比下降当压缩已证实。
- 用合成 nonce 测试长对话实际到达原生阈值、自动压缩事件/证据、固定四张资料卡/ALWAYS、历史事实、RECALL、工具授权与工具结果在压缩前后及回收进程后 load 的保留情况。采用逐步扩展、有明确资源/credits 预算的方案；先估算测试成本，不耗尽订阅额度，不伪造压缩。若真实压缩无法触发或不可观测，报告具体原因与保守替代方案及实测边界。
- 研究是否支持官方控制 compaction；如无法禁止，设计 Yanlan 在可靠安全边界优先完成业务轮换，或在确认压缩/上下文可见性不明时标记 native evidence 失效并按有界历史重建；不能只把原生摘要视为新的 Yanlan epoch，也不能未经整理/事务发布就直接推进 epoch。若上游不能稳定验证人设或记忆保留且无可靠重建策略，生产 NO-GO。
- 审查 src/context/native-recall.ts 的 kiroNativeRecallEntries：当前查询已完成 generation 及 replay 证据，没有像 CC 的 compacted-unverified 边界。为 Kiro 建立最小可靠可见性边界；不能因已完成的旧轮次就永远假定压缩后的模型仍可看到记忆。与公共 deliveredEpochRecallIds/recall-dedup 协调：恢复已交付记忆只作为有界历史参考，避免新增重复召回事件；新 epoch 正常召回，不能因为去重永久遗失必要记忆。
- 检查 buildKiroPromptText、实际 effectiveMode 与 planned mode，若 load/reuse 在 dispatch 前退化为 new，必须根据冻结快照正确构建新会话完整有界上下文，而非仅 delta；dispatch 后失败不得自动重发具有副作用的生成。测试 native session 丢失、损坏、重启、回收、编辑、retry、切换模型/人设/资料卡/授权/epoch，确保实际发送、历史快照与账本一致。
- 不引入每轮全量扫描长历史；检查上下文预算与 native usage 观测、固定资料卡/ALWAYS 不丢、动态 RECALL 不触发无谓重建。沿用公共预算和配置，不擅自收紧消息间隔、召回候选、审核时限、工具预算或轮换触发阈值；若当前存在 32k 等默认预算，区分 Yanlan 重建历史预算与 Kiro native context，说明来源及适用边界。

## 3. C2：现有轮换与后台整理适配

### 3.1 轮换执行与任务隔离
- 查明 rotation 现有 validate、enqueue/enqueueManual、schedule、auto-trigger/measureContext、worker/maintenance execution、complete、epoch、失败诊断、任务重试/租约/草稿发布，以及 memory-checkup 每日待办和功能模型链路的真实关系；明确哪些是同一轮换工作流，哪些是独立整理/审核任务，不重复执行。
- src/rotation/service.ts 当前 validate 拒绝 kiro-cli，runtime.ts/generation-create/工具过滤仍有后台限制。不能仅删除 reject 即交付。将 Kiro 接入现有维护任务协议，保持原有 Skill、授权、日历、目标 conversation、快照、审核和状态机。优先复用已有 worker 与公共执行接口，不重建 scheduler。
- 如果现有后台检查由独立功能模型承担，继续沿用其配置及执行路径，确保绑定 Kiro 的助手仍能正常执行，不强制更换功能模型。需要伙伴自身运行时的整理任务，应实际由 Kiro 执行（除非现有用户明确选择独立功能模型），不偷偷 fallback 到其他 provider。
- Kiro 整理运行采用独立 maintenance conversation/session/steering/工具清单与 generation 租约；只启用该任务要求且已授权的工具（例如实际存在的 maintenance/review 提案工具），不开放任意工具，不让维护回合触发普通聊天 recall、再次排队、主动唤醒或无限递归。主聊天 session/历史/UI/召回账本不能被后台污染；任务归属与 Credits 审计可追溯。维护中的编辑/撤销/配置变化必须使旧草稿失效。
- 保留单路 Kiro 进程调度：活跃聊天不被后台抢占、后台安全等待；避免持有 DB 锁等待 CLI lane 或 tool callback。合理处理用户发送、正在生成、手动取消、租约超时、worker/CLI 崩溃与重启，不能死锁或长时间堵住主聊天。若维护占用 lane，记录并测试用户新消息到达的策略；可安全中止/延后时按现有业务语义执行，不强杀已产生不可撤销副作用的任务。
- 原有用户授权/工具执行/幂等/审计/草稿与发布事务优先：既有 proposals 应先草稿、完成时校验绑定版本/任务租约/源历史版本/epoch 并原子发布。失败取消保留原 epoch 与已提交真实状态，不重复应用写入。后台重试不得重复副作用，不额外制造限制或 UI 确认。

### 3.2 自动、手动、每日任务与 epoch 事务
- 复用现有按消息间隔、上下文观测、安全边界的自动轮换及现有手动按钮；不得新建 Kiro 专属轮换按钮或要求用户每轮手工触发。用户已配置的轮换策略生效，不擅自更改其他提供商或全局阈值。
- 对现有 context usage 观测适配 Kiro 的 generation_usage.context_usage_percent，明确官方百分比/估算/未知，不用虚构 tokens；与模型切换、会话重建、compaction 边界绑定，防止旧 session 的百分比触发错误任务。
- 使用原有北京时间自然日与 schedule（Asia/Shanghai，按实际模块的既有时区规则），验证午夜自动整理、过期任务追赶、同日幂等、无新聊天、冷却及每日待办生成与处理；如检查与轮换是独立工作流，分别实测各自 scheduler，不以手动调用工具替代自动任务。
- 轮换成功后原子更新 context_epoch_v1/conversation.current_epoch_id，并使旧 Kiro 主会话不可继续误复用（可采用 epoch 对比强制 new 与事务内/提交后安全失效、revoke handles；不得误杀无关正在运行任务）。下一轮按现有 basis_message_ids/generation_ids 保留历史、最新固定资料卡/ALWAYS/合适 RECALL，新 epoch 去重重置遵循公共策略，不重复显示历史参考、旧工具不重执行。
- 轮换失败/取消/无新聊天/已有任务 dedup/编辑重试/切换运行时场景验证：旧 epoch 不被错误推进；后续主聊天仍可继续；已有失败诊断可读、原手动重试可用，普通技术故障由现有后台机制解决，不要求用户 SSH 手动重跑。
- 保护历史真实数据：不删除旧消息、记忆、审计；保持关系、版本、待办、回收站等原有业务规则。未明确授权的真实记忆不做开发验证。
- UI 复用已有轮换设置、手动按钮、运行记录、失败提示、记忆整理待办星图、回忆面板；共享 PWA/API 路径同时保证 APK 壳兼容。不要增加多余用户开关，内部部署 gate 可以默认关闭保护 P1/P2A/B。未完成能力必须明确拒绝，不静默降级。
- 不纳入：主动唤醒、实时通话、共读、附件输入、非记忆功能模型全面迁移；仍按 P1 拒绝。若它们与现有轮换/聊天历史有交互，只做回归，不启用新能力。

## 4. C3：P2B 遗留验收与安全复核

### 4.1 真实 Reviewer 与记忆连续性
P2B 使用本地 HTTP Mock 验证 Active/Shadow 协议，未验证真实模型。使用已获授权的开发功能模型配置（无则请用户配置，不索取聊天中明文 key、不复制生产凭据），在合成数据上测试真实 embedding/混合召回（实际启用部分）、BM25/RRF/自定义评分、Active 与 Shadow、审核结果解析、固定四类豁免、候选前置条件及最终引用，验证异步审核后 actual outbound Kiro prompt 和 UI 一致。记录实际模型、候选数、选中内容、耗时、失败处理；不得伪造 Reviewer 实测。若配置不可用，可完成其他开发，但真实 Reviewer 缺口在完整 P2 发布前必须关闭，或明确由用户批准缩小上线范围并保持未验证能力关闭，不静默启用。
- 按现行公共规则测试同 epoch 去重、同轮写入不召回、记忆版本更新、跨 epoch、跨 provider、历史恢复、取消派发前后、审核期间换会话。区分已选/冻结/已派发/完成及 native 可见性；避免不必要地重复审核和显示。
- 继续验证 P2B 四元组权限票据：pending.rawInput 与实际 MCP 参数一致，不同参数乱序正确、同参数未决冲突拒绝、取消/撤销后迟到帧零执行、动态 toolbox 目标权限，特别维护任务不得使用通用包装器越权。既有 CC / API 行为不变。

### 4.2 对照基线复核 26 失败与 27 跳过
以 P2B 报告 §4.2 为清单，至少覆盖：
- 批次1：schema.test.ts（硬编码表数）、context-continuity.db.test.ts（todo 工具集/去重差异）：4 failures。
- 批次2：memory-checkup.db、memory-v2-integration.db、memory-relations.db、recall-human-first.db、recall-reviewer.db、rotation.db 的 CREATE ROLE 权限限制；memory-vector.db/unit 的向量端点超时；memory-hybrid.db、memory-prompts 等：22 failures、27 skipped。
- 用同一版本依赖、同等隔离测试数据库/schema、角色权限和环境变量分别跑原业务基线 2959464、必要时 P2A 766e57e/P2B 9f7ff80、最终候选，逐项记录失败名称、原因与是否新增；禁止仅根据报错推测“基线既有”。CREATE ROLE 在专门临时隔离 PostgreSQL 实例用所需最小权限解决，绝不能授予生产 DB 角色额外权限；不要使用真实数据库测试。向量服务使用合法开发配置或明确契约 fixture，分别标记真实/模拟。
- 发现 P2 引入或影响记忆/轮换/工具/旧 provider 的失败必须修复并补测试。确证与 P2 无关的既有断言过时等可做最小独立修复并记录；不为求绿改正确业务逻辑或删除/跳过测试。不相关且确证的既有失败/环境阻塞需逐项披露，不能宣称全绿；关键路径未验证、无基线证据或新增失败均阻止发布。避免大范围无关重构。

## 5. 真实联调、自动化、资源与 UI 验收

- 真实 Kiro CLI Sonnet 4.5 必测：纯聊天与工具、ALWAYS/RECALL、写入/待办、至少一次真实手动轮换、一次自动触发轮换、一次通过实际 scheduler/worker 的每日后台整理（隔离测试时间可控，不伪造任务已完成），轮换后新 session 继续对话验证跨 epoch 固定资料、人设、记忆、历史摘要、去重、工具与 Credits。实际 native 压缩按 §2；Haiku 4.5 或其他可用模型最小对照，Opus 4.5 缺失如实注明，生产模型目录不凭开发目录推断。
- 测试真实维护链路与 synthetic 数据；如果当前设计每日整理与轮换合并，证明午夜任务真正走完整业务链，而非手动 SQL 改完成状态。报告自动/手动/午夜的 task ID（合成）、状态变化、epoch 边界、proposal/待办结果、后续主聊天的 prompt 证据（脱敏）。
- 自动化：新建 P2C 专项覆盖完整 HTTP/scheduler/worker→隔离 PG→ACP/MCP→维护草稿→原子 epoch→下一轮 SSE/PG；成功、无新聊天、重复触发、租约失效、编辑/配置变更、取消、错误、恢复、compaction 未知、load 失败与 session new、旧 provider 切换、跨助手/会话等。重跑 P2A 317 用例对应套件、P2B 6 文件34专项及 §4.2 各批次、现有自动/手动 rotation、memory-checkup、reviewer、context/epoch、generation、Tool Runtime、CC、普通 provider 相关用例；分组重叠去重报告，不重复计数。执行 typecheck/build/build:scripts/lint/前端语法/verify:migrations（含空库/升级/幂等，如新增 migration）；尽量无 schema 改动，确需共享字段需论证向后兼容，不修改 CC 专有表。
- Playwright 移动视口验证轮换设置/现有手动按钮/自动与每日运行记录/失败重试/回忆面板/长对话发送取消/工具与 Credits/提供商页；真实与 mock UI 区分。检查 APK 壳共享资源与 API 契约，不能以浏览器截图称 APK 真机验收。旧 provider、默认关闭态 P1/P2A/P2B 门禁回归。
- 资源重点：P2B 短对话加工具 PSS 已达 670.3 MiB（RSS 821.9 MiB）；生产 P1 Kiro 进程回收阈值 1024 MiB、后端 systemd MemoryMax=1536M、300s idle。真实长对话/压缩/维护任务测峰值 PSS/RSS、整组 cgroup 内存、CPU、磁盘增长、lane 等待、首帧/总耗时与 Credits。不要只测结束时内存或随意提高生产 MemoryMax；区分 Kiro 回合后回收阈值与 cgroup 硬限制。开发机较大不能替代生产预算，评估低资源环境、取消/超限时安全恢复、空闲回收与零残留。若超出生产预算，先优化/限制启用范围并报告，不部署不安全配置。
- 保持用户不需要再配置一套记忆/轮换。现有未配置报错与既有权限语义保留，不能强制改变用户原有参数。禁止提交真实聊天、真实记忆、密钥、个人信息和未脱敏日志。

## 6. 开发交付与放行结论

push 代码、测试、脱敏可复现实验到 feat/kiro-cli-provider-p2c。报告：
docs/reports/kiro-p2c-context-rotation-result-20261202.md

报告列出：
- GO / CONDITIONAL GO / NO-GO（分别针对 C1、C2、C3、生产发布候选），基线/最终 SHA、文件、测试环境、CLI 与模型；区分真实/模拟/未测。
- native 压缩实测证据、Yanlan epoch 协作策略、真实自动/手动/午夜后台任务、旧会话失效和恢复、记忆召回账本、失败/取消事务、工具权限；已知风险及未完成项。
- Reviewer 真实测试、26 failures/27 skipped 逐项基线与最终结果、所有新增回归修复、覆盖率/实际测试数量；不能笼统称全绿。
- 长对话/轮换资源、credits、耗时、生产容量和回退方案，PWA 与 APK 兼容验证范围。
- 是否具备发布条件、生产部署所需的配置/开关及当前保留的限制；确认开发阶段未接触生产或改生产助手。任何越界意外如实披露。
- 向用户以中文大白话汇报，给报告链接/分支/SHA，说明未通过的关键项。不是所有项目完成就自动视为获得生产授权。

## 7. 原定发布流程（开发通过后另设门禁）

用户希望最终统一发布，普通技术问题自主处理。沿用已有 P1 任务书中的明确“合并部署”授权及用户指定发布窗口；本任务书不自行替用户作生产授权。若本次用户指派提示词已明确授权 P2 合并部署并给出适用窗口，则在所有关键门禁 GO 后可继续执行本节，无需再次重复确认普通技术步骤；否则交付 §6 报告后停住，等待一次明确授权/窗口。未达关键验收或真实依赖缺失时禁止合并/部署；不硬闯、不擅自降级启用。
- 先核对最新业务分支与 P2C，独立解决冲突、保持原有发布脚本与 CI。完成整体验收后合并至当前业务线 codex/yanlan-android-preview-phase2（若实际已更替，核实最新正式业务线，不能回退旧代码）。合并后再跑关键全量回归和构建，测试不过不发布；记录合并 SHA。
- 按仓库现行发布/备份流程检查最新本地恢复点及 R2 异地副本可读/可恢复、磁盘/内存、PG/CC worker 状态与依赖。P1 曾出现 Worker 固定 release 的 node_modules 软链接被清理，发布前验证依赖完整与重启影响；不擅自清理备份或扩大备份策略。不得重启 PostgreSQL；后端重启如必要仅在授权窗口、确认活跃聊天和维护任务安全结束后执行；保护 Claude P 会话。
- 复用已有官方 Kiro CLI 隔离安装与认证，不复制开发账号认证到生产；必要 device flow 用户本人操作，核实生产真实模型目录/权限。按实测资源预算配置，保留单路按需、300s idle 与安全门禁。先仅启用原“测试专用”助手（如已变化由用户指定），保持其他日常助手/provider/记忆设置不变，不批量迁移克宝等助手。
- 先部署后端与 PWA，实际访问更新后的提供商/聊天/回忆/轮换界面，做最小真实聊天、召回、安全工具与受控合成维护验证；不能拿真实长期记忆做破坏性测试，采用隔离测试助手/数据、避免影响真实日常后台任务。观察 healthz/readyz、CC worker、PG、SSE、cgroup 资源、错误率；若异常关闭新功能或回退上一稳定版本，保留原数据。
- 后端与 PWA 稳定后，再按仓库原有 APK 固定签名 GitHub Actions CI 流程打包/发布，保留签名、版本、更新路径与 release artifact，检查安装/升级兼容并明确哪些需用户真机验收。不要使用临时签名或擅自切换签名渠道。
- 交付独立生产报告 docs/reports/kiro-p2-integrated-deploy-result-20261202.md（若实际日期变化可注明），含合并/部署 SHA、备份验证、服务状态、生产启用范围、PWA/APK 版本及下载/CI 链接、冒烟结果、回退步骤、实际未完成项。开发报告与生产报告不可混淆。
- 回退优先关闭新 P2 功能 gate，必要时 KIRO_CLI_ENABLED=false 并按安全窗口重启后端，使用现行 release 回滚方案；保持数据库向后兼容，不因回退删除历史。停止后等待用户最终验收，不自行扩展到 P3 或批量启用其他助手。
