# Kiro CLI 提供商接入预研与 VPS 容量审计

调查日期 2026-12-01 UTC · 对应[任务书](../tasks/kiro-cli-provider-feasibility-20261201.md) · 基线 `d6e67c749c3a3ed2298417548f5d245553f772c4`

## 结论

**CONDITIONAL GO，仅限后续隔离验证。当前不启用真实账号接入或生产长驻。** 官方 Kiro CLI V3 提供 ACP stdio、会话与流式回复的基础。Yanlan 要把它用作私人长期聊天提供商，先取得 Kiro/AWS 对该用途的明确确认，再验证角色提示、上下文、工具隔离、取消与计量。文本原型和长期聊天产品验收是两个独立决策点。

| 维度 | 结论 | 放行条件 |
| --- | --- | --- |
| 技术 | 官方 ACP 足以设计独立文本流 worker。长期上下文、角色优先级、工具等价性仍待验证 | 按实际 `initialize`、选定账号和固定 CLI 版本执行验收 |
| 订阅 | **待官方确认**。公开说明覆盖 ACP 兼容 IDE 和软件开发自动化。Yanlan 的私人聊天、常驻代理与后续唤醒未获明确许可 | 确认账号、用途、地区、内容留存和是否可代请求。若答复不允许，Kiro 方案 NO-GO |
| 容量 | CC 单点可用 RAM 约 5.93 GiB，近七天采样最低约 5.60 GiB。根盘仅约 14 GiB 可用，已有历史内存压力和最近备份任务失败 | 在 yanlandev 验证 1 路，记录整棵进程树峰值和磁盘增长，再决定独立部署或同机独立单元 |
| 计量 | V3 文档有回合 metering 和上下文百分比。credits 有历史实报证据。当前 Kiro V3 的 input/output、cache read/write、reasoning、total 及窗口绝对 token 数均未证实可得 | 捕获经授权的真实公开 ACP 帧并核验语义。缺字段显示未知。无缓存字段时无命中率 |

证据标签贯穿全文。**实测**指经现有连接在主机读取的状态或指标。**代码**指基线静态阅读。**官方**指 2026-12-01 查阅的公开文档、规范或发布元数据。**第三方**指作者自己公布的实现或观察。**设计/待测**指本报告拟议方案。两台机器检查的 PATH 和常规安装路径均未发现 Kiro 可执行文件，实际 CLI 版本、账号资格、ACP 握手及真实模型回合均未测。没有安装、登录、发送账号请求、调用模型、导入真实数据、变更生产或构建客户端。

## 1. 参考资料、条款与账号

| 来源 | 核查结果与适用范围 |
| --- | --- |
| Kiro CLI 产品说明、下载与 AWS 条款 | 下载页指向 AWS Customer Agreement、Service Terms 与隐私声明。查 AWS Service Terms §50.14、AWS AUP 及 Kiro CLI 订阅 FAQ。FAQ 列举原生产品、ACP 兼容 IDE 与软件开发自动化，并禁止经第三方 harness 把请求路由至原生接口之外。官方 CLI stdio 属公开接入机制，公开说明没有针对 Yanlan 这种非 IDE 长期聊天给出明确许可。 [CLI FAQ](https://kiro.dev/cli/#common-questions) · [AWS Customer Agreement](https://aws.amazon.com/agreement/) · [AWS Service Terms](https://aws.amazon.com/service-terms/) · [AWS AUP](https://aws.amazon.com/aup/) · [下载条款入口](https://kiro.dev/downloads/) |
| Kiro 官方 ACP | ACP 集成页以编辑器为例。技术文档同时保留 v2 示例，判断 V3 wire 行为时以迁移章、实际握手和捕获为准。文档未标固定修订时间的以本次访问日记录。 [ACP 集成](https://kiro.dev/docs/acp/) · [CLI ACP](https://kiro.dev/docs/cli/acp/) · [V3 迁移](https://kiro.dev/docs/cli/v3/acp-migration/) |
| CLI 发布线 | V3 公告更新记载 2026-11-03 发布 3.0。公开 Changelog 可核对 2026-11-27 的 3.7.0，下载页和 stable manifest 均列 3.8.0。3.8.0 是调查时下载候选，版本数字不代表部署或已经验收。 [V3 公告](https://kiro.dev/blog/cli-3/) · [Changelog](https://kiro.dev/changelog/) · [stable manifest](https://prod.download.cli.kiro.dev/stable/latest/manifest.json) |
| Slack Bridge | Issue #12 所述迁移已落地于源码。PR #13 于 2026-05-14 合入 main，merge `a735099`。包含持久 ACP、thread 到 session ID 持久映射、流式更新、限速和 reset。其自动批准工具及线程映射不足以满足 Yanlan 的权限、编辑版本与 epoch 约束。无部署容量或 V3 兼容证据。 [Issue #12](https://github.com/lykinsbd/kiro-slack-bridge/issues/12) · [PR #13](https://github.com/lykinsbd/kiro-slack-bridge/pull/13) |
| AWS Community Builders 示例 | 作者以 CLI 1.24.1 测的是软件开发任务，展示启动、new/load、流式更新和旧 metadata。文章里的 benchmark、自动批准逻辑、主模型 Claude prompt cache 和旧事件均局限于原示例，不能用作 Yanlan 的延迟、权限或 Kiro V3 缓存证据。 [作者文章](https://dev.to/aws-builders/integrate-kiro-cli-into-your-ai-agent-via-acp-10jn) |
| Pi 社区 provider | 任务所给查询参数链接未能加载，规范包页和作者仓库可查。仅参考其把模型、会话限制和余额状态作为独立产品信息的做法。其认证与底层请求路径一律排除，未安装或复用。 [Pi 包页](https://pi.dev/packages/pi-provider-kiro) · [作者仓库](https://github.com/mikeyobrien/pi-provider-kiro) |
| Kiro Issue #9992 | 2026-07-06 提出，截至调查仍 Open，维护者于 07-16 标记为功能请求。报告 2.10.0、2.11.0 只见每轮 credit、上下文百分比和耗时，缺逐轮 token 分项。2.9 或更早的说法仅为报告者追述。本次未发现 V3 已交付该功能的官方证据。 [Issue #9992](https://github.com/kirodotdev/Kiro/issues/9992) |

获得书面确认时应提交场景描述，包括私人聊天、长期历史和记忆、服务端常驻、一个账号对应的授权用户、拟开放的记忆与 MCP 数据、是否允许后台或跨设备代发。账号地区、账单地区、组织部署区域、推理地理范围与具体模型资格需要各自核验。个人社交登录和 AWS Builder ID 走公开账单地区清单，企业走组织配置和 AWS 区域。GovCloud 有独立账号、模型和部署规则。模型随套餐、区域、组织控制和 rollout 变化，显示本账号实际返回的选择。计量按工作量和模型费率计 credits，官方账单最小 0.01 credit，传输精度可能更高。以上均不授权转让订阅或共享凭证。 [定价](https://kiro.dev/pricing/) · [账单 FAQ](https://kiro.dev/docs/billing/related-questions/) · [模型资格](https://kiro.dev/docs/models/available-models/) · [CLI 内容与地域](https://kiro.dev/docs/cli/privacy-and-security/data-protection/)

远程 CLI 可用官方 device flow，覆盖 Builder ID、IAM Identity Center、Google、GitHub，组织可禁用设备授权，外部 IdP 不支持该流程。官方也有面向 CI/CD 的 CLI API key，受套餐和管理员开关限制。其是否覆盖所选 ACP V3 组合与 Yanlan 用途，有待确认。计划使用 CLI 自管登录，由账号持有人完成授权。V3 可协商 `authenticate`，默认让 CLI 处理身份，首版避开 `--auth-method=client` 和取 token 回调。前端可看脱敏状态。取得许可后才启用。若不允许，使用符合聊天用途且覆盖账号地区的公开模型 API，例如 Bedrock Converse/ConverseStream 或 Anthropic Messages，按各自合同和数据保护政策独立接入，Kiro 保留在官方支持场景。 [官方认证](https://kiro.dev/docs/getting-started/authentication/) · [V3 启动与认证](https://kiro.dev/docs/cli/v3/acp-migration/) · [Bedrock Converse](https://docs.aws.amazon.com/bedrock/latest/userguide/conversation-inference.html)

## 2. 开发基线与生产容量

远端 `codex/yanlan-android-preview-phase2` 在开工 fetch 后指向 `d6e67c7`，包含初始完整基线 `aa1fe18`。本地同名分支在 `yanlan-joint-20261128` 的 `fe10fde`，有成批暂存变更。报告使用从远端基线创建的隔离 worktree `yanlan-kiro-cli-feasibility-20261201`、分支 `docs/kiro-cli-provider-feasibility-20261201`。现有工作区留存。实际代码以该冻结 commit 为准。基线包含 [PR #69](https://github.com/maocomet/yanlan/pull/69) 的上下文准备修复（merge `a28e27f`，分支头 `d89cb30`）以及 [PR #70](https://github.com/maocomet/yanlan/pull/70) 的发布依赖修复（merge `fccf649`，升级 glob/minimatch 及 transitive cross-spawn 等）。`fccf649..d6e67c7` 在应用、客户端、依赖清单层无差异。

**实际运行构建**，经已授权 `ssh cc` 只读核对 systemd 的有效工作目录和存活主进程入口，交叉确认三套 SHA。后端 `index.js` 为 `fccf6495aeeeb0041380eedd044baf3619ff0aed`，PWA 静态服务 `serve.mjs` 为 `7a97ac0c9f66198d5476f1dc8edec195ad7a5f7b`，Yanlan 自有 Claude P Worker `main.js` 为 `fe28e6d682874964936badb8be12955f5fdd7c4e`。三者均是开发基线祖先。当前安装在用户设备上的 APK SHA 未查。仓库里的 [Preview 14 发布记录](../../reports/mcp-oauth-ui-20261130/release.md) 是历史证据。

### 主机与现有负载

| 项目（实测，09:29–09:31 UTC） | CC · Yanlan 生产 | yanlandev · Codex/AGY 开发 |
| --- | --- | --- |
| 系统/CPU | Ubuntu 24.04.4 LTS、Linux 6.8.0-147、x86_64、glibc 2.39，4 vCPU AMD EPYC，KVM | Ubuntu 24.04.5 LTS、Linux 7.0.0-1017、x86_64、glibc 2.39，4 vCPU Intel Xeon，KVM |
| RAM / MemAvailable | 7,941 / 6,073 MiB | 15,985 / 14,552 MiB |
| 交换区与活动 | 2,047 MiB，总使用 729 MiB。连续 5 个 1 秒区间 si/so 均 0。近期历史活动见下 | 无 swap，同期 vmstat 无换页 |
| 根卷 / inode | ext4 96 GiB，83 GiB 已用，约 14 GiB 可用（86% 已用）。inode 2,549,122 / 12,976,128（20%） | ext4 38 GiB，22 GiB 已用，约 17 GiB 可用（57% 已用）。inode 475,611 / 5,111,808（10%） |
| 负载 / PSI | 1/5/15 分钟 1.29/1.37/1.48。内存 PSI some/full 的 avg10/60/300 均 0，CPU some avg10 7.50% | 0.28/0.09/0.03。内存 PSI some/full 的 avg10/60/300 均 0 |
| 进程角色 | Node 后端、PWA Node、独立 Claude P Worker、PostgreSQL 16、PDF/TTS 及仍运行的预览/验收组件。网络和隧道服务计入现有基线 | Node 22.23.5、开发 PG16、Codex、AGY 和监控代理。采样时 AGY 约 257 MiB RSS，单 Codex 进程约 254 MiB RSS，PG 主进程约 28 MiB |
| 控制组与事件 | cgroup v2，读取可见主要单元限制与 `memory.events`。主机自本次开机 `oom_kill=0`，可见近七日内核日志匹配为 0 | cgroup v2，当前用户进程的 scope 到 slice 祖先为 `memory.max=max`、`cpu.max=max 100000`。自本次开机 `oom_kill=0`，可见近七日内核日志匹配为 0 |

转写和连接器依赖有独立边界。基线的 Ears 转写 adapter、MCP 上游连接与本机 Yanlan TTS 服务各有角色。代码和历史资料不足以核实另一个主机的当前容量、凭证或部署版本。没有进行外部主机连接或扫描，其容量按未知处理，暂不作为 Kiro 候选。 [Ears 任务资料](../tasks/yanlan-voice-input-ears-stt-composer-v1-20261118.md) · [转写 adapter](../../src/voice-input/adapter.ts)

| CC 单元（角色） | 主进程 RSS / PSS MiB | cgroup 当前 / 峰值 / MemoryMax MiB | 备注 |
| --- | ---: | ---: | --- |
| Yanlan 后端 | 163–191 / 无读权限 | 131 / 142 / 512 | 本次启动以来峰值，自 07:20 UTC |
| 自有 Claude P Worker | 87 / 无读权限 | 44 / 249 / 1,536 | 本次启动以来峰值，需计入子进程 |
| PWA 静态 Node | 84 / 43 | 35 / 43 / 192 | 使用 PSS 区分共享映射 |
| PostgreSQL 16 | 主进程 30，单后端最高约 211 / 无读权限 | 1,416 / 3,535 / 无单元硬上限 | 含共享内存和页缓存，不能加总单进程 RSS 当独占 |
| PDF | 58 / 无读权限 | 47 / 68 / 768 | 1 vCPU quota，swap 上限 0 |
| TTS 相关 Node | 122 / 83 | 74 / 96 / 384 | 本机相关服务，外部推理主机未知 |
| 备份 | 采样时无进程 | 本次峰值不可读 | 已有 timer 和最近触发记录。最近服务 04:29:41–04:30:37 UTC，`Result=exit-code`、status 1。原因、可恢复副本与历史峰值本次未核实 |

上述主要应用控制组样本的 `oom`、`oom_kill`、`max` 均 0。未见 Docker 部署证据，数值取 KVM 上的 systemd/cgroup。服务峰值时间不同且不同于主机 MemAvailable，不能直接相加。PSS 权限不足时保留缺值。通过现有 `sadf` 汇总 2026-11-24 09:30 至 12-01 09:30 UTC 共 1,002 个样本，约每 10 分钟一条。CC MemAvailable 为 5.60–6.17 GiB，1 分钟负载 0.63–4.91。47 个区间有 swap-in（最高 1.48 pages/s），4 个有 swap-out（最高 18.69 pages/s）。内存 some/full avg10 峰值 4.58%/4.12%，均出现在 11-30 05:30 UTC 左右。采样会漏掉短峰，不能从时间接近确定是备份或数据库所致。未读取业务日志或认证文件。

### 可安装性与部署决策

- **官方包与磁盘。** 安装文档当前入口为 Getting Started。Linux 支持 glibc 2.34+ 或 musl 版本。官方 installer 的平台选择覆盖 x86_64/arm64，arm64 GNU 路径最低 glibc 2.39。两台已查主机满足 Linux x86_64 GNU 前提，均具备 Bash、curl、unzip、sha256sum。stable 3.8.0 manifest 的 GNU x86_64 ZIP 为 142,295,241 B（约 136 MiB），musl ZIP 约 139 MiB。官方脚本的临时目录要求 2 GiB，含压缩与解包共存的全平台留量。安装后、运行缓存、状态库和双版本合计大小待测。仅获取公开 installer 文本和 manifest，未执行 installer 或获取二进制。 [安装文档](https://kiro.dev/docs/getting-started/installation/) · [官方 installer](https://cli.kiro.dev/install) · [发行 manifest](https://prod.download.cli.kiro.dev/stable/latest/manifest.json)
- **yanlandev** 可以作为获批后安装和资源验证的首选。先一个受限 worker，空闲自动回收。1/2 并发的长驻和峰值需通过非生产测量。现阶段无换机依据。**CC** 的硬件和盘面支持安装包，生产安装及长驻当前均不放行。根盘 86%、最近备份失败、主机历史 PSI 和 Kiro 无实测峰值是主要依据。如果一段代表性窗口仍无法满足正式预算，选独立受控 worker 主机，保留生产 Yanlan 现有位置。开发机不承载真实生产聊天或凭证。其他主机没有容量证据。
- **估算以预算情景表达。** 以 0.5 / 1 / 2 GiB 作为单 worker 完整进程组峰值的低、中、高测算情景，暂无 Kiro RSS 依据。若以上述 CC 采样低点 5.60 GiB 做纸面预算，再暂留 2 GiB 系统和生产突发空间，得到 3.60 GiB 的理论空间。两路高情景需约 4 GiB，已超预算。一路高情景仍有纸面余量，实际峰值、CPU、备份与数据库重叠仍是门禁。将空闲/活跃进程、会话缓存和并行子进程同时纳入预算，swap 不计作可分配 RAM。最终使用代表性期间 MemAvailable 低分位、备份/业务峰值、额外余留、worker P95/P99/最大峰值以及 CPU/IO 阈值共同确定并发，不能以公式结果直接开并发。磁盘预留安装临时空间、两代包、状态/日志配额和现有数据库及备份余量，增长率未测前保留部署门禁。
- **形态取舍。** 每请求启动 ACP 最容易回收资源，代价是每轮 spawn/initialize/load 与回放，适合冷启动对照。无结构终端输出的 headless chat 无法提供同一套回合与权限协议。推荐独立按需热 worker，按认证身份隔离，初始每个进程串行一个活动回合，复用同一已验证 session，直到经测量设定的空闲时间或 RSS/会话数水位后优雅回收。不同回合的队列有界。全时常驻可减少首包延迟，增加闲置占用、崩溃和 credential/socket 生命周期管理。独立同机 systemd 单元可控内存和权限，一个完整网络 sidecar 只在跨主机或安全测量证明有必要时采用。
- **安装与基准计划。** 获批后在 yanlandev 建专用非 root 身份、空 cwd、独立状态目录与 cgroup，核匹配平台的固定版官方包与 SHA-256，预留至少官方临时空间，在私有目录解包安装，执行 `kiro-cli --version`、核依赖、自升级设置和 V3 `initialize`。先离线最小握手再按许可做官方登录，固定包、进程 argv 和信息脱敏策略。用相同合成负载测量冷启动、空闲、短回复、长上下文、一个无副作用工具回合、1/2 并发和停止。记录 wall/CPU、`memory.current/peak/events`、进程树 RSS/PSS、临时盘/状态增量、队列、spawn、init、load、第一文本增量、结束、退出后资源。记录 P50/P95 与样本数，小样本报告每次值。真实调用次数受批准预算限制，负载/故障覆盖以 mock 为主。CC 只复用既有只读监控作对照。

## 3. 当前 Yanlan 路径与改动面

以下为基线代码定位。客户端创建或续接 generation，服务端冻结有效消息、上下文、记忆与运行配置，`ChatRuntime` 调用上游，sink 落库后通过 SSE 与 generation 查询同步各设备。

| 链路 | 基线文件与行号 | 接入设计 |
| --- | --- | --- |
| 提供商、运行时与模型 | [provider 枚举和凭证服务](../../src/secret/provider-connection-secret.ts#L20)、[provider 路由](../../src/routes/provider-connection.ts#L29)、[runtime 配置](../../src/routes/runtime-config.ts#L34)、[模型路由](../../src/routes/provider-model.ts#L27)、[HTTP 模型发现](../../src/provider-model/discovery.ts#L164)、[后端 resolveBackend](../../src/chat/generation-create.ts#L824)、[注册工厂](../../src/server/app.ts#L317) | 增加独立标识 `kiro-cli` 和受管 worker 连接类型。复用模型列表 DTO、选择与版本校验，分出 ACP 模型发现分支。CLI 连接只存不透明身份和配置引用，禁止走 HTTP base URL、API key 输入/解密、`/models` 探测和 URL endpoint 分支 |
| 创建/重生成与上下文 | [createNormal/createPrepared](../../src/chat/generation-create.ts#L349)、[regeneratePrepared](../../src/chat/generation-create.ts#L231)、[ContextAssembler.assemble](../../src/context/assembler.ts#L63)、[HistoryBuilder.loadHistory](../../src/context/history.ts#L147)、[GenerationRepository.listHistoryByConversation](../../src/repository/generation.ts#L101)、[轮换 epoch](../../src/rotation/epoch.ts) | 保留有序因果历史、附件/消息冻结、CAS、幂等与有效版本选择。增加已验证的 delta 候选查询。必要时按现有预算重建快照 |
| Claude P / local worker | [计划和配置哈希](../../src/cc-worker/session-coordinator.ts#L19)、[CLI argv](../../src/cc-worker/session.ts#L40)、[worker 事件与 prompt 筛选](../../src/cc-worker/server.ts#L319)、[CC session 表](../../src/db/schema/index.ts#L753)、[external adapter](../../src/external/adapter.ts#L155) | 可借鉴独立进程、收敛日志、会话绑定/运行账本与本地传输。另建 Kiro 命名空间，隔离 Claude argv、账户、数据目录、flags、绑定与 client-specific wire。严禁共享 Claude P 会话和权限 |
| API runtime / sticky | [ChatRuntime](../../src/runtime/interface.ts#L35)、[registry](../../src/runtime/registry.ts#L26)、[外部运行包装](../../src/runtime/external-adapter-runtime.ts#L52)、[OpenRouter runtime cache 路径](../../src/runtime/openrouter/runtime.ts#L379)、[cache 策略与 sticky key](../../src/runtime/openrouter/cache.ts#L49) | 新 ACP adapter 实现同一个 runtime interface。复用 normalized event 类型。OpenRouter `session_id` 仅用于路由，ACP ID 对应有状态历史，两者分别维护。Kiro 使用独立 cache 与工具执行分支 |
| SSE、终态与重试 | [Generation routes](../../src/routes/generation.ts#L128)、[lifecycle execute](../../src/chat/lifecycle.ts#L831)、[终态事务](../../src/chat/lifecycle.ts#L709)、[run registry](../../src/chat/run-registry.ts)、[abort](../../src/chat/abort.ts)、[retry service](../../src/chat/retry.ts)、[SSE](../../src/sse/routes.ts#L209) | 使用 generation ID、事件 seq、run registry、终态 CAS 和客户端 GET 补读。worker 状态补充明确“未发/已发/结果未知”。SSE 重连读已持久化事件，不调用 Kiro |
| 工具和 MCP | [API runToolRound](../../src/runtime/tool-loop.ts#L145)、[UnifiedToolExecutor.execute](../../src/tools/executor.ts#L58)、[bridge scope](../../src/mcp-bridge/generation-registry.ts#L27)、[PrivateToolRuntimeService](../../src/mcp-bridge/service.ts#L46)、[MCP 发现](../../src/mcp/discovery.ts#L88)、[审批](../../src/routes/tool-approval.ts) | 复用授权、批准、执行、审计和结果去重。客户端的 ACP tool update 只更新展示状态。一次真实 tool invocation 由受控 MCP bridge 唯一执行 |
| 计量与客户端 | [usageToRow](../../src/chat/lifecycle.ts#L179)、[usage 表](../../src/db/schema/index.ts#L261)、[usage 仓储](../../src/repository/generation-usage.ts#L13)、[generation usage DTO](../../src/routes/generation.ts#L102)、[历史消息 SQL](../../src/repository/message.ts#L221)、[live terminal reconcile](../../ui/diary/live.js#L2321)、[reply footer](../../ui/reply-usage.js#L14) | 保留现有 provider token 和货币字段，增量扩展 credits、context 与来源。历史、单代 GET 与流的映射同时更新。`src/usage/service.ts` 的前台活跃时长走独立口径 |

**PR #69 带来的约束。** SQL 历史投影只取所需内部 trigger 和链接相关快照字段，按当前 epoch 限定范围，批量查消息、附件、工具和必要的旧事件，生成 input links 批量写，有冻结 context 时省除冗余查链。自有 Unix worker 的 CC resume/fork 仅传 trigger，保留后端完整冻结快照。这些改变仍有按有效历史重建的路径。Kiro 新增稳态 delta 快速路径须同时量 DB 扫描/投影字节、查询次数、冻结大小和 wire 大小。只裁 wire 仍可能每轮完整重建历史。先验证游标对应的有效版本，再载入有界新增。未能证明准确性时显式按冷启动有界重建方案处理。PR #70 控制发布依赖风险，未修改上述调用链。

### ACP V3 适配状态机

推荐独立 `KiroAcpRuntime` → Yanlan 受管 worker → 官方 `kiro-cli acp --agent-engine=v3`。进程用固定绝对路径、固定参数与受限环境启动，stdio 采用每行一个 JSON-RPC 2.0 对象。V3 从初始化响应协商，CLI 3.6 起 V3 启动可能自动迁移旧配置，试验隔离 profile 并按文档关闭自动迁移。CLI v2 用旧扩展与 `session/set_model`，V3 ACP 拒绝 v2 的 `--agent`、`--model`、`--effort` 和 trust flags。较旧 Classic 已退出 V3 路径。首版仅支持经验证的 V3，不静默降级。 [CLI ACP](https://kiro.dev/docs/cli/acp/) · [V3 迁移](https://kiro.dev/docs/cli/v3/acp-migration/) · [ACP 传输](https://agentclientprotocol.com/protocol/v1/transports)

| 状态 | 行为和验收 |
| --- | --- |
| 停止 → 启动/鉴权 → 就绪 | 设 spawn/initialize/auth 截止时间。保存连接代际、`protocolVersion`、`agentInfo.version`、`authMethods`、prompt/MCP/session 能力和 Kiro extensionMethods。不匹配则阻断。认证完成与否以官方 CLI/服务事实为准。连接检查可只做握手与官方状态，登录后需要 `session/new` 的目录元数据刷新单列 |
| 就绪 → 获取绑定 → new/load | Kiro V3 文档有 list/load/fork 等，但只调用握手或明确规范允许的方法。new 和 load 按协商送 scope 对应的 cwd、允许的 MCP 清单、必要的相同 systemPrompt 和附加目录设置，默认无 additional roots。load 重新注册 MCP，绑定保留请求 ID。若支持 `session/resume` 可单测无历史回放路径。先处理恢复更新，再接收 live 回合 |
| 配置 → 排队 → prompt | 从会话返回的 `configOptions`、modes 以及 `config_option_update` 更新模型、effort、模式目录。V3 使用协商的 `session/set_config_option`，文档的 `model`、`effortLevel` 只是候选 ID。设置后核实际当前值。无选择能力、模型被撤销或降级未确认时停止。一个 session 只保留一个 in-flight prompt，初期一个进程一个 active turn |
| streaming → 等审批/工具 → streaming | 按连接代际 + sessionId 路由，RPC id 对应未决请求，session 事件到达顺序入有界队列。读写限帧、总字节与 buffer，上游收到非预期输入则按错误类型处理。stdin 写入遵守 drain，stdout/stderr 分流，审批应答/取消独立调度，避免客户端 SSE 慢阻塞 RPC。stderr 日志仅保留白名单诊断码 |
| 取消/终态 | 同步响应 pending permission 的 cancelled outcome，发送 `session/cancel` 通知，停止工具放行并等待原 `session/prompt` 返回。超时则隔离或终止整个独立受控进程组。回合唯一终态取 prompt result/error。V3 的 `turn_end` 或 metering 到达均不结案。正常、截断、拒绝、取消、未知分别归类 |
| 断线/孤儿 → 对账 → 就绪或损坏 | EOF/crash 关闭 RPC、清理工具授权及队列，记录最近可证实的 dispatch、最后有效 seq 与终态。按指数退避重新初始化。只有完整可验证的有效绑定才能 load，replay 仅更新内部状态或对账。状态分歧标记损坏并新建或提示处理。idle 只关无活动进程。有能力时先 close，随后 TERM/KILL watchdog 验证子进程释放 |

| ACP 输入 | 映射与准入 |
| --- | --- |
| `agent_message_chunk` | 当前 live 回合正文 → 现有 message.started/text.delta，完成时 message.completed。user echo、load replay、`_meta.kiro.replay=true` 不成为新 Yanlan 消息 |
| `agent_thought_chunk` | 首版关闭可见/持久化思考正文，只保留允许的状态指标。后续按已支持 UX 及内容规则决定展示 |
| `tool_call` / `tool_call_update` | 根据 `toolCallId` 关联，原地更新审计/展示，桥接审计生成的工具事件通过相同 execution 映射去重 |
| `session/request_permission` / fs / terminal / 未知请求 | 默认拒绝工具，只有与 Yanlan 授权绑定的受控工具才能按原选项 allow_once。不宣告 fs/terminal 能力。未支持的带 id 请求返回 JSON-RPC 错误，陌生通知忽略并统计类型 |
| `session_info_update` / `usage_update` | snapshot 型信息覆盖当前值，turn metering 关联当前代际、session、turn。保留字段来源与单位，未知分支不抛错 |
| `end_turn` / `max_tokens` / `max_turn_requests` / `refusal` / `cancelled` | 对应正常 stop、截断 length、工具/回合上限、明确拒绝和 aborted。保留有效部分，拒绝和截断不可冒充正常结束。使用现有错误/finish reason DTO，未知终止值做可诊断非成功处理 |

RPC 分为 pre-dispatch（未写出，可对相同 generation 有界重连）、明确上游拒绝（鉴权、无效参数、失效模型、配额/限流，按官方语义和用户操作恢复）及 dispatch 后未知（包括超时、pipe 断开、崩溃）。一旦可能写出，先标记结果待核对并查 generation/worker 已有记录。不得自动重发、再收费、直接换 provider 或重执行工具。限流即使能退避也先获得明确未执行证据。用户手动重试走新的 generation 和取代规则，旧 attempt 保留。首次灰度把回合与账号队列区分，设等待截止、用户公平、busy 状态、最大 pending 容量，按资源实测调整。运行租约带 fencing token，禁止持 DB 事务等待 RPC。 [ACP 生命周期](https://agentclientprotocol.com/protocol/v1/prompt-turn) · [V3 事件和重连](https://kiro.dev/docs/cli/v3/acp-migration/)

## 4. 会话、上下文、记忆和工具

Yanlan 的 PostgreSQL 是业务真相。新增 Kiro 绑定表和运行账本，作用域包括 Yanlan owner、受管 Kiro 身份及授权代次、助手、会话、context epoch、稳定 cwd/profile、模型/effort 和提示/工具策略配置指纹。绑定保存已确认的 source 游标（generation、消息 seq 和有效版本、最近 ACP anchor 若有）、last seen、状态与代际。不把身份凭证、全文 ACP 日志和原始上游会话标识传给前端。租约与现有 generation active 唯一约束一起序列化，检查终态、epoch、编辑版本和活跃持有者后原子更新绑定和投递账本。历史绑定退役只做审计。

| 操作 | 处理 |
| --- | --- |
| 新会话/新绑定 | new。预检查所需角色、模型、资源与上下文能力。仅首次发送已授权的基线资料与必要的有界 seed，记录版本和投递 ID |
| 正常续聊 | 用同一绑定发送本轮 trigger、必要的未见变更和一次性 recall 引用。验证有效版本、水位和 ACL，再推进投递账本。使用相同语义的上下文摘要/时间信息。无全库或整段历史常规回灌 |
| 编辑、重生成、撤销错误回复 | 冻结有效枝与版本。若支持 fork 且可将 Kiro anchor 证明在被替换消息之前、权限和 epoch 一致，先 fork/load 校验再生成。无 anchor 或父历史已漂移时新会话加有效轮次快照，严禁继续旧 active 绑定 |
| 删除 | 先撤销加载资格、清待执行、取消 active、作持久 tombstone。评估当前握手是否提供已验证的 `session/delete` 及真实删除和保留策略。仍存在上游留存时给出状态，不对用户承诺已经清除。正式数据接入前验收可接受的清理政策 |
| 用户取消、中断、工具失败 | 停 dispatch 与审批，保留业务部分结果/audit。取消回执只证明运行结束，若 Kiro 历史含部分回复或工具，在无法验证与 Yanlan 一致时退役/隔离绑定。工具副作用不会因取消而撤销，明确记录成功、失败、未知 |
| 跨设备同步/进程重启 | 客户端只看 Yanlan generation 和历史。服务端按同一数据库绑定加租约恢复。load 的回放进入恢复专用流，与现有文本、usage、审批、工具、记忆写入完全隔离。没有可信的已执行结果时进入待核对状态 |
| 手动/自动轮换 | Yanlan 独立完成审核和 epoch 切换，再停用旧绑定并新建。注入经批准的轮换摘要、当前资料和已选新周期尾部。Kiro 自己的 compact 仅是运行时事件，不能提交 Yanlan 轮换、改写记忆或推进 epoch |
| 账号、模型、角色、工具集、关键资料变化 | 核对权限/版本并由事务使旧绑定失效。新建或符合条件的显式重建。取消旧租约后的晚到结果不得跨代落库。禁止把不同账号、助手、模型或配置共享同一个活动 session |

### 系统提示、历史和压缩的准入

ACP `session/prompt` 传内容块。公开规范另有可选 `sessionCapabilities.systemPrompt`，能在 new/load/resume 采用能力声明支持的 append/override 模式。Kiro V3 迁移文档没有承诺该 capability。Kiro Custom Agents/Steering 可配置提示与工作区上下文。验证这些配置是否在选定 Kiro ACP 模式加载、优先级如何、重启/load 是否保持。V3 `_session/steer` 用于活动生成中的用户补充，不能当作 system prompt 通道。验收用合成角色、相反用户指令、可撤销资料、边界词和长会话测试，测试配置优先级与非授权工具实际禁用。提示文字从不代替权限。 [ACP systemPrompt](https://agentclientprotocol.com/protocol/v1/session-setup#system-prompt) · [Kiro Custom Agents](https://kiro.dev/docs/custom-agents/) · [Steering](https://kiro.dev/docs/steering/) · [V3 迁移](https://kiro.dev/docs/cli/v3/acp-migration/)

**增量提交**可保留原生多轮，需证明消息、记忆、ACL 与压缩后上下文的一致性。ALWAYS 中包括固定资料，应按已确认系统通道投递且变更时换绑定。动态 recall 只作为有界参考数据。使用每绑定已确认的 `memory id + version/append epoch + 内容指纹` 投递账本，和 Yanlan 有效 recall 去重同步。已在快照或现存 Kiro 上下文的材料只发一次，撤销/编辑触发新绑定。不要使用 Claude 文件读取去验证 Kiro。

**可控快照重建**适用于新绑、轮换、变更或故障恢复，按现有有效轮次和预算选取已审摘要、尾部及冻结工具结果数据。没有标准的任意历史角色数组导入契约时，单个文本块只可明确标记为历史资料，其优先级与原生历史不同。禁止逐条发送旧 prompt 来重建，那会生成、可能收费及执行旧工具。若角色优先级、必要历史、已撤销记忆排除或重建语义无法满足，只提供明确标识的文本试验，正式长期聊天不放行。不得把必要系统提示静默移为普通 user 文本。

**压缩**由 Kiro 自管，可通过设置配置自动压缩/阈值等，具体 ACP 生效、溢出恢复和模型切换行为待验证。保留 Yanlan 自己的 epoch 和预算。已确认的上下文遥测只做告警/调度输入。自动压缩不可控时在达到经验证的安全边界前用 Yanlan 轮换或显式暂停续聊。需测试压缩后固定资料、已编辑/删除内容和结论的呈现。Kiro 的本地/账号记忆、记忆同步、cloud session、委派、hooks、工作流和外部 integrations 在隔离 profile 中关闭或验证无法触达。若不能保证边界则不开放对应能力。 [Kiro Compaction](https://kiro.dev/docs/compaction/) · [CLI 设置](https://kiro.dev/docs/cli/reference/settings/) · [Kiro Memory 更新](https://kiro.dev/changelog/)

### 执行与数据边界

进程隔离是前置门禁。专用非 root 服务账号和专用 HOME/状态目录，最小环境变量，空且受控的工作区，只读运行时和无共享生产挂载，禁止读取应用库、聊天数据目录、现有 CLI 登录、SSH agent 及文件、外部工具/插件。用独立隔离单元/容器做进程组回收、网络目的地准入和资源上限，CLI 出网只覆盖已批准的官方登录与模型端点及一个受控本地工具入口。CLI 启动拿不到 Yanlan 数据库权限或上游 MCP OAuth。配置禁 shell、fs、网络工具、工作区信任与可自动批准的规则。ACP 的拒绝只能覆盖实际发来的请求，需同时证明那些未触发权限提示的内置能力也被有效禁用。权限名称由协商协议和策略提供，依据受控身份和作用域验证。 [V3 权限](https://kiro.dev/docs/cli/chat/permissions/) · [官方网络说明](https://kiro.dev/docs/cli/privacy-and-security/firewalls/) · [V3 migration](https://kiro.dev/docs/cli/v3/acp-migration/)

P1 工具全关闭。P2 仅在合成工具通过后考虑 MCP 转接。把当前助手冻结且在调用时仍有效的 Yanlan 工具清单，通过受控 stdio bridge 暴露给 Kiro。每回合由 worker 更新本地短命 generation scope，并在转接端验证 owner/agent/conversation/generation、绑定代际、处于 active、声明哈希、schema 以及审批。工具注册名稳定位于助手绑定与 MCP server/tool ID，处理不同助手、不同 server 同名和动态发现变更。load 以当前授权清单重新注册并比对可用工具，退役旧连接、等待中的审批和 token。无可靠关联信息则拒绝执行。oauth/elicitation 由现有 Yanlan 流程驱动并明确显示来源，CLI 不直接连接真实上游。仅选原来的 `allow_once`（用户确切授权），禁全信任和记住授权。

工具结果由 bridge 返回 ACP 对应的 MCP 调用。现有 API loop 不再调用同一个工具，也不把 Kiro 回报的 tool update 当指令执行。用 `generation + provider call identity` 与参数指纹写 execution ledger，同 id 同参复用结果，同 id 异参拒绝。工具预算按实际执行数/种类计，单轮、多次模型请求及嵌套遵守现有限制。超预算停止放行。断线、取消和过期后拒绝新工具并向执行器传 AbortSignal，已产生副作用时保留审计与状态。首批验收覆盖助手 A/B 的同名工具、load、授权中撤销、重复、超时、结果编码、权限拒绝、不支持的文件请求和故障后一条副作用。高风险和长期记忆写入需单独放行。若严格计数或审批无法实现，该能力保持禁用。特别要验证 ACP toolCallId 与 MCP transport 请求的关联。跨轮复用 bridge 时，上一轮终结后晚到的 MCP 请求不得凭当前活动轮次取得授权。若公开接线无法绑定每个调用，则将工具通道限制在可验证的回合生命周期内，或继续关闭工具。

## 5. 缓存与 token / credit 计量

### 缓存边界

| 现象 | 生命周期与证据 |
| --- | --- |
| 上游模型 Prompt Cache | 模型服务复用前缀。Kiro 说明在适用时自行利用上游 prompt caching。公开 Kiro ACP 文档无显式 `cache_control`、cache checkpoints、命中字段或 TTL 合同。既不能控制边界，也不能从 ACP 续聊、新 session、耗时或 credits 推断命中。缺公开协议字段时由 Kiro 自管。 [官方计费说明](https://kiro.dev/docs/billing/related-questions/) |
| ACP 历史复用 | 同一 session 服务端保留运行历史，load 可回放。应用每轮传入的字节减少，实际模型仍可重用、压缩或重算上下文。独立 session 是否共享模型前缀待测 |
| Yanlan 快照/本地锁 | 数据库 generation snapshot、epoch、有效消息、冻结的召回与附件、幂等与会话锁用于保护因果一致和重复提交。它们的命中/版本、数据读取耗时及 payload 大小另作应用指标。现有 API cache 配置和 sticky 路由是另一条 provider 语义 |
| Kiro credits | Kiro 面向账号与回合的计量单位，受模型/工作量影响，不能反解 token、价格或缓存。余额/用量查询是账户维度，不能用账号余额变动给某轮归因 |

### 公开信号与字段契约

ACP v1 当前公开 `PromptResponse` schema 为 `stopReason` 和可选 `_meta`。#9992 提到的 prompt `usage` 不可作当前稳定字段。标准可选 `usage_update` 有当前窗口 `used/size` 与可选累计 `cost {amount,currency}`，没有每轮输入输出分项。Kiro V3 文档指明 `session/update` 中 `session_info_update`，按 `_meta.kiro.kind` 分 `context_usage`（`usagePercentage`）与 `turn_completion`（`promptTurnSummaries`、耗时、状态）。该文档未展示完整计量 JSON/条目 schema。V3 的具体嵌套、数量字段、回合标识、重复和迟到语义仍需实际 ACP 抓取。Kiro 公开的账户 `_kiro/account/getUsage` 仅在协商后调用，用于独立额度面板。 [ACP PromptResponse](https://agentclientprotocol.com/protocol/v1/schema#promptresponse) · [ACP Session usage](https://agentclientprotocol.com/protocol/v1/prompt-turn#session-usage-updates) · [V3 迁移](https://kiro.dev/docs/cli/v3/acp-migration/)

以下字段按公开协议对 #9992 逐项检查。标为未获的字段在首版保持 null，避免误读 TUI 或本地会话文件。

| 字段 | 已知来源、粒度、单位和缓存语义 | Yanlan 落库与展示 |
| --- | --- | --- |
| `input_tokens` | #9992 指 TUI 的 `inputTokens`。2.10/2.11 ACP 未见，V3 文档无实配字段。若未来获取，逐模型调用/回合实际输入 token，必核是否包含缓存读与写 | 复用 `input_tokens`，未提供为 null，`输入 —`。只有确认语义才归一到含缓存总输入 |
| `output_tokens` | TUI `outputTokens`。公开 Kiro ACP 未证实。按调用/轮 output token，核实是否已经包含 reasoning | `output_tokens`，未知为 null，`输出 —` |
| `cache_read_tokens` | TUI `cachedReadTokens`。公开 Kiro ACP 未证实。若发布则逐调用/轮实际读取缓存的输入 token | `cache_read_tokens`，未知为 null，缓存读取和命中率不显示真值 |
| `cache_write_tokens` | TUI `cachedWriteTokens`。公开 Kiro ACP 未证实。若发布则逐调用/轮实际写入缓存的输入 token | 使用既有 `cache_creation_tokens` 对外字段，UI 标签“缓存写入”。未知为 null |
| `reasoning_tokens` | TUI `thoughtTokens`。公开 Kiro ACP 未证实。属于上游推理量，typed thought chunk 的字符数与其没有换算关系 | `reasoning_tokens`，未知为 null |
| `total_tokens` | TUI `totalTokens`。公开 Kiro ACP 未证实。核对输入、输出、reasoning 是否重叠、是否包含内部工具回合 | `total_tokens`，未知为 null。只在完整且有明确公式时做标记派生 |
| `context_used`、`context_limit`、`context_percent` | 标准 `usage_update.used/size` 是会话当前 token 与容量快照，Kiro 是否发送未知。Kiro V3 文档描述 `usagePercentage`，是当前上下文百分比。若只给百分比，无法可靠恢复绝对值。它也不是每轮计费输入 | 新增 nullable context 三字段及来源。合法百分比可显示“上下文 12%”。百分比来自真实快照或核验的 used/limit。只存本轮关联的最新快照 |
| `credits` | #9992 实例中 v2 `meteringUsage[].value`、`unit=credit` 为回合计量。V3 有 `promptTurnSummaries` 回合计量文档。第三方历史 usage_summary 观察条目为 `{unit,unitPlural,usage,...}`，它是旧环境下的记录，未证明 V3 ACP 条目键。credits 可为小数，按上游所报轮量或明确的累计口径处理 | 新增 nullable 定点 decimal `credits`，wire 用十进制字符串，独立显示“Kiro credits”。真实值到达才落库。`cost_amount/cost_currency` 不填，不以套餐金额推导每轮费用 |
| 耗时 | v2 `turnDurationMs` 有第三方样例。V3 有 elapsed time 文档，字段路径/单位需验证。Yanlan 本地 wall、首文本、spawn/queue 等可独立计 | `runtime_elapsed_ms` 与本地 latency 指标各自标明来源。UI 优先已有可靠耗时 |

可复核的旧 v2 ACP 结构（从公开 issue 提炼，标识和数值用占位值），相邻 prompt 响应仅有 `stopReason`。V3 以下只按文档列出判别器，结构表明能力边界，不作为解析器 fixture 的完整 wire。独立的旧 `usage_summary` 项键由报告者直接提供，禁止依赖本地 session 日志路径实现产品功能。 [#9992 的 2.11.0 示例](https://github.com/kirodotdev/Kiro/issues/9992) · [第三方 usage_summary 记录](https://github.com/langfuse/langfuse/issues/15662) · [官方 V3 更新表](https://kiro.dev/docs/cli/v3/acp-migration/#4-stream-updates-and-complete-turns)

```json
{"jsonrpc":"2.0","method":"_kiro.dev/metadata","params":{"sessionId":"synthetic","contextUsagePercentage":12,"meteringUsage":[{"value":0.12,"unit":"credit","unitPlural":"credits"}],"turnDurationMs":1000}}
```

```text
V3 文档语义，非真实捕获
session/update → update.sessionUpdate = session_info_update
  _meta.kiro.kind = context_usage     → usagePercentage
  _meta.kiro.kind = turn_completion   → promptTurnSummaries、耗时、状态
旧第三方 usage_summary 条目形状，非 V3 ACP
  {"unit":"credit","unitPlural":"credits","usage":0.12}
```

**命中率。** 单调用命中率为 `cache_read / total_input`，分母大于 0 才输出。若上游 input 已含全部缓存则直接使用 input。若上游 input 排除读写且二者互斥，分母为 `input + cache_read + cache_write`。若上游定义其它口径则按其明示映射。整轮多次模型调用用 `Σcache_read / Σtotal_input`，各调用必须完整且口径一致。只在供应商明确“省略代表零”时将该字段解读为零。Bedrock Converse 给出的排除口径可用于那个 API，不能移植到 Kiro。 [Bedrock 缓存口径](https://docs.aws.amazon.com/bedrock/latest/userguide/prompt-caching.html)

**归并、持久化与失败。** 入库前以 `generation + attempt/worker incarnation + session + upstream turn/execution id + source` 唯一关联，并记录来源、CLI 版本、粒度、字段准确性与完整状态。若无上游 action ID，只在单 in-flight 且明确事件归属时关联，之后的歧义数据保持未知。每轮 summary 的终态快照优先取一次，不和其下各调用相加。仅在 schema 明确条目为互斥增量时聚合，限制只加已验证的同单位 entries。模型调用部分缺字段时整轮这一字段未知，可选择另显示已知下界并明说覆盖度。若唯一来源是累计计量，只有同 session、单位和计数 epoch 有可信前后快照、期间无别的费用且归属可证时作差，乱序、回绕、更换模型/绑定或重放时不计差。session context 更新覆盖而非累加，旧 replay 只读。避免误把部分 token 与最终量相加，credits 四舍五入只在展示层。

新增字段采用 additive migration 和 nullable 默认。成功沿用生命周期终态事务里的 usage upsert。现有失败路径可持久化随 error 提供的 usage，aborted 需要单独接线处理正式计量。没有确定 usage 时保留 pending/unknown。异步 late usage 只能按已知唯一回合做单调修订，独立版本化 upsert + 现有同步失效/GET 补读，不修改消息状态，不重复发终态 SSE。不将低可信字段覆盖已有官方字段。历史投影、generation GET、完成/错误/取消 payload 对齐。估算可在单独诊断字段展示，标明算法，仅用于试验预算，绝不加入真实用量、限制、账单或缓存命中率。

### 缓存实验记录与复现计划

本轮下表各组均 **未实测**。两个候选主机无已安装 CLI，非 IDE 用途许可和测试账号也未确认。真实 input/output/cache/credits、TTFT、峰值和 TTL 全为未知。可先用离线 ACP mock 和合成帧验证缺字段、未知事件、累计差分、断线重放、乱序、late usage 和终态。任何真实测量均需前述许可及最小费用授权。

共同条件为固定 CLI、账号、地区、模型、effort、工具和 mode，挑选固定编码的合成前缀，记录 SHA-256、字节大小、可控长度、小输出、实际上下文用量、是否压缩及时间间隔。收集经 schema 验证的脱敏标准/扩展帧和终态，不记录凭证、完整 prompt 或 TUI 私有数据。耗时分 queue/spawn/init/load/首文本/结束毫秒，记录模型或路由变更。对照仅消耗少量已授权回合，重复数按实际预算，以本地故障注入补足。尝试保留样本的窗口和相关 ID，缺项标记 null。

| 对照 | 操作与观测 |
| --- | --- |
| A 冷启动 | 新空 profile/进程和 session，发送合成长前缀和短问句。记录 stage 延迟、完整 usage 和资源峰值。冷 CLI 与供应商 cache 失效是独立条件 |
| B 同 session 连续 | 紧接 A 同 session 只发短 follow-up，记录 native 续聊、上下文与计量 |
| C 新 session 相同前缀 | 同一 worker 上 new，复用 A 前缀和版本，模拟独立会话。比较 C 与 A，注意 warm 进程效应。必要时用新进程重复一组以分离两类 warm |
| D 前缀变化 | 保持长度与尾部相同，在可观测缓存边界附近改动合成前缀。比较 C 与 D |
| E 工具和多调用 | 启用单一无副作用 mock MCP 工具，验证 tool loop 可能产生多次调用，以及回合总量、部分失败、cancel 和迟到事件 |
| F Yanlan 轮换 | 比较旧 session 尾部与新 session 用已批准摘要/尾部重建。确认无旧回放写入，也无重复工具执行 |
| G 时间间隔 | 获得公开 Kiro TTL 才做前后对照。当前 TTL 未知，可测有记录的不同间隔，结果只说明该观测窗口 |
| H 收敛、并发 | 一个与两个授权活动回合的 RSS/PSS/CPU、峰值和回收，分别测不同 session。真实额度不足时以 mock 验证队列和保护机制 |

只有真实 cache read/write 能支持命中结论。其余差异可用于解释成本与延迟波动，无法判定创建、读取、跨 session 共享或 TTL。

## 6. 功能适配、前端和配置

| 功能 | 首版与后续要求 |
| --- | --- |
| 文字聊天、角色与记忆召回 | P1 合成文本与 stop/cancel，P2 角色、ALWAYS 与 recall 去重是私人长期聊天首版门禁。沿用 Yanlan 的混合/当前召回和配置，Kiro Memory 关闭。旧记忆、历史、检索模型仍由 Yanlan 管理 |
| 记忆写入、每日整理 | P1 Kiro 无写入。现有记忆管理、每日检查与整理使用已支持的路径。P2 先建立工具授权和 CAS/append epoch/审核验收，后续才开写入。主动生成内容不可绕过审核直接发布。 [管理](../../src/managed-memory/service.ts) · [每日记忆检查](../../src/memory-checkup/service.ts) · [轮换执行](../../src/rotation/runner.ts) |
| 四张固定资料卡 | 静态核对 `ensureFixed` 为 AI_PROFILE、USER_PROFILE、ANNIVERSARIES 三个固定 slot，另有专门的 ALWAYS 亲密偏好，保持既有保护方式。更新当前资料通过 Yanlan 原入口与版本检查，触发旧 Kiro 绑定失效。不能将四张全变成四个 DB fixed_slot。 [代码](../../src/managed-memory/service.ts#L321) |
| 手动/自动轮换 | Yanlan 现有整理模型产出草稿、审核完成再换 epoch。Kiro 在新 epoch 绑定时验证摘要和有效尾部。额度、自动 compact 或不可恢复的部分历史不得推进 epoch。本轮已有轮换与其他 provider 路径不变。 [轮换服务](../../src/rotation/service.ts#L27) |
| 时间元数据 | 继承冻结的用户/唤醒时间与消息创建时间，仅在既有允许的位置渲染进入 prompt，评估 ACP 文本上下文是否可忠实承载。load/retry 不重新以当前时间改写。跨设备显示同一事件。 [消息时间](../../src/context/message-time.ts#L203) |
| 附件/多模态 | P1 文本限定，提示不支持的附件且本地校验。后续 image 需 ACP prompt capability、模型支持和安全测试共同通过。文件/音频/资源提示分开验证，可在已有授权下复用有界提取文本，不给任意文件读取权限。不静默丢附件，旧附件历史仍可查看。 [能力门禁](../../src/chat/capabilities.ts#L29) |
| 主动唤醒 / 共读后台 | P1 关闭 Kiro 后台生成，服务端校验。其他 provider 照常。后续按用途许可、已验证额度和 cancel/lease/通知路径启用，隔离正常对话与后台 session。拒绝未授权自动选替代。 [唤醒 runner](../../src/wakeup/runner.ts#L17) |
| 通话、TTS | 首版不把 Kiro 当通话模型或新 STT/TTS。原有转写/朗读链路保留。文字结果是否进既有 TTS 等用 P2/P4 流式段落和隐私验收决定。完整通话需验证 interrupt/abort、延迟、音频/听到的内容恢复与动作解析。 [通话中断](../../src/call/service.ts#L1037) |
| 重试/编辑及工具次数 | P1 保留普通失败反馈和未发重试，P2 完成新 generation、有效枝、计数、授权版本与结果去重。PWA 和 APK 都可在恢复后看到同一历史，禁自动重发或由 CLI 与 Yanlan 双执行 |
| 功能模型 | 复用现有设置入口与选择组件。工具搜索、embedding、检查、审核、维护、STT/TTS 等继续按当前用途支持集合。Kiro CLI 仅先进入对话模型列表和连接状态。只有结构化结果、背景调用许可、配额、可重试性等各自通过后，才开放单个用途。 [工具搜索模型过滤](../../src/toolbox/service.ts#L20) · [记忆用途](../../src/memory-retrieval/routes.ts#L8) |
| PWA / APK | 复用真实 `ui/diary` 与 `ui/reply-usage.js`。后端以 additive contract 先兼容，PWA 需后续单独发布静态资源并验证 Service Worker。APK 资源随包内置，新模型选择与 credits 展示需要后续重打包。仅后端兼容改动无需重打包。 [PWA 静态资源](../../ui/diary/serve.mjs#L9) · [APK bundle](../../apps/android-client/scripts/bundle-assets.mjs#L1) · [Capacitor 配置](../../apps/android-client/capacitor.config.json#L4) |

按 Yanlan UI Skill 及引用的布局、交互、验收说明，首要动作沿用“选择提供商 → 选择模型”。在设置页加入一个“Kiro CLI (ACP)”项，通过 [setProviders](../../ui/diary/live.js#L444)、[模型选择](../../ui/diary/live.js#L934)、[连接资源面板](../../ui/diary/resources.js#L99) 的现有入口和纸张主题 `--paper`、`--ink`、`--rule`。连接卡使用已存在的刷新/保存模式，展示“准备连接”“未登录”“已连接”“可用模型为空”“账户或模型无资格”“工作进程忙”“断开，结果待核对”等状态。凭证由官方 CLI 管理，普通用户无需填写 URL、路径、环境变量、worker 参数或 token。由后台受管设定这些值，管理员可查看脱敏版本/连接状态。探测连接区分本地握手与授权后的模型目录探测，均无需生成回复。错误在相关控件显示，保留用户已选值、草稿、焦点和重试入口。 [实际 UI 样式](../../ui/diary/live.css)

当前聊天 footer 只显示输入/输出/缓存读取与时间，完整 DTO 和唤醒/诊断仍有其它用量字段。使用既有 footer 及轻量详情展开承载后续 Kiro 字段，手机正文宽度不变。只提供 credits 时，footer 可只显示 credit 和时间，详情将其它项目标为“— / 未提供”。展示示意使用占位值。输入 1,200、输出 300、缓存读取 —、缓存写入 —、命中率 —、Kiro credits 0.12、上下文 12%、耗时 1.2s。真实消息只有已确定值才展示。状态用文字和可访问标签，复用 sheet 的关闭/返回语义，检查 360/390/430px、桌面、弱网、深浅主题、软键盘与字体放大。此为静态方案，未运行浏览器或真机。

数据契约从后端同时维护 live、replay、GET 和历史消息，老 client 忽略新增 nullable keys，保留现有字段及历史值。旧 APK 对新 runtime 枚举和设置回写需验收。启用前按客户端能力控制新 provider 可见和可选，老客户端可读历史且禁把未知 provider 覆盖成旧值。必要时阻断旧客户端对 Kiro 会话设置/发送并返回明确的更新提示。服务端是权威，不能依赖 UI 隐藏字段做授权。

## 7. 实施顺序与验收

| 阶段 | 依赖及开发任务 | 验收与停点 |
| --- | --- | --- |
| P1 独立 ACP worker 和文本 streaming | P0 许可与测试授权通过后执行真实验证。设计独立 worker、命令/范围 allowlist、版本协商、官方身份、provider + runtime 工厂、能力/capability route、流式转换、期限和受限队列。先合成 ACP double，后固定版非生产短回复和 cancel | 能建立独立账号/助手作用域。握手、配置选择、无工具流、拒绝和截断、取消、未知 RPC、EOF、慢 SSE、启动失败、未写/已写故障均通过。独立资源回收，无重复提交、计费或工具副作用。P1 为封闭文本试用 |
| P2 会话、上下文及工具 | 绑定/运行账本、游标、版本化增量、轮换与重建、系统提示和 recall、工具授权/计数/结果桥。先无写测试，之后才评审工具和长期上下文 | 多次续聊时 DB/线上的 I/O 随新增而增长，PR #69 指标不回退。无跨助手、账号、模型、epoch 及重放污染。编辑、删除、取消、重启、轮换回归。严格审批与单次工具副作用，否则工具关闭 |
| P3 usage/cache 与设置 UI | 固定已捕获帧和语义，完善持久化、字段投影、credits/真实 context、late usage 和时间。实现 PWA 与 APK 共用设置与消息详情 | null 保留、缓存未知无命中率、无估算入账、跨设备数字一致。旧记录/旧 APK 的真实 payload 合同不变。真实逐轮 token 缺失时仍可做 credits 版 |
| P4 回归、容量灰度、回滚 | 依赖条款、资源隔离、备份状态、P1–P3 和另行授权。现有 provider / CC Worker 专项、隔离 PG 迁移、相关 PWA 和 Android 测试。先 allowlist 单账号与 1 个在途回合，按实测再决定容量 | 带对照比较准备、首包、时长、CPU/IO 与内存 P95/峰值，验证无 OOM、不可接受的 swap/PSI、备份或 DB 退化。异常停接单、按有界时间 drain/cancel Kiro worker，保留现有模型和历史。扩展表与 nullable 值对前一代码版本可读，回退不覆盖生产 DB |

回归优先用隔离 PostgreSQL、合成消息、合成附件与 mock ACP/MCP。先跑新 runtime 专项、`context-assembler.db`、`external-runtime`、`generation-create`、现有 SSE、轮换、工具与 API runtime 回归，再按实际 UI 改动补浏览器/Android。各支持 provider 的模型选择、SSE 终态和历史用量要按原口径比较。针对长对话对比 SQL 次数、扫描行/读取字节、context prepare ms、wire payload、应用首包和 UI 首文本，验收无每轮全量历史读取回归。优先测试序列为双设备重连、编辑/重生成、删除或换账号、同名工具、permit/cancel 竞态、崩溃后不重复回复/记忆/工具/计量、late usage 全链路更新。生产灰度指标以授权后的真实基线为准，任何无法忠实保留角色、授权、历史隔离或数据删除政策的情况均停止对应启用。

## 8. 未验证项与交付

| 未验证 | 原因及后续条件 |
| --- | --- |
| 私人长期聊天订阅许可、账号/区域/模型、托管权限及数据留存/删除 | 公开资料不足。由用户或负责人通过官方渠道确认，具体账户由其持有人批准与操作。需要明确允许该场景及测试范围，若不允许则停止此路线 |
| 实际版本、握手与 auth、模型可用性、V3 扩展字段、工具隔离、load/fork/delete、系统提示/steering/compaction | 无已有 CLI。仅在授权非生产安装固定厂商版本、使用合成对话且账号有权后执行取证。登录、模型/额度及可能的内容外发另行授权 |
| Kiro 实际 RSS/PSS/盘占用、并发、首包和缓存对照 | 未启动 CLI 或发模型请求。取得非生产测试授权后按 §2 和 §5 测定。生产同机 gate 依赖代表性资源窗口、可恢复备份及实际 Kiro 峰值 |
| CC 备份失败原因和恢复状态、个别服务 PSS、外部转写/连接器容量 | 当前授权限于元数据和既有连接。容量报告保留这些缺口，后续分别由已有主机维护流程核实，无需取得任何私密配置 |
| 真实 PWA/APK 界面和用户设备 | 本轮仅静态评估 UI 与数据契约。实现与后续客户端包按各自授权验收 |

本轮交付只有本 Markdown 报告。核验任务书覆盖、Git 差异、引用路径/行号、远端基线和分支触发条件。生产检查限于只读容量、部署元数据和已存在监控。业务测试、安装、模型调用、现场压测、生产写操作、PWA 发布或 APK 构建均未执行。
