# Kiro CLI 提供商接入预研与 VPS 容量审计

日期：2026-12-01
执行人：Codex
性质：P0 / 调研与设计，非开发、非发布。

## 目标及边界

为 Yanlan 新增独立 Kiro CLI 提供商做可行性评估：用户希望在现有聊天界面选择 Kiro 提供商和模型，保留 Yanlan 自己的记忆、工具、上下文与使用量展示。优先研究 Kiro 官方 ACP（Agent Client Protocol）路径，是否能用于该场景以官方许可、实际能力和测试为准；不能预先承诺等价于 Anthropic Messages API 或现有 Claude P。
本轮仅审计、设计、提交报告。不得修改生产代码、数据库、配置、服务、现有登录状态，不得部署、发布 PWA/APK、升级生产依赖、安装生产 CLI、清理磁盘或重启服务。不做生产压力测试。可在已有授权且政策允许的非生产环境以合成对话做最小验证；若需安装新软件、登录、付费或改动服务，记录步骤、前提和未验证项，不擅自执行。不得提取/提交凭证、原始私人聊天、记忆、环境变量内容或带敏感信息的日志。无需因单个阻塞停下来等待，完成所有可独立完成的检查。

## 1. 参考资料及使用范围（必须先查）

用户提供：
- https://github.com/lykinsbd/kiro-slack-bridge/issues/12 — 逐条启动与长驻 ACP 的取舍，核实关联实现是否已落地。
- https://dev.to/aws-builders/integrate-kiro-cli-into-your-ai-agent-via-acp-10jn — ACP 客户端、会话生命周期与 credit 计量参考；旧版事件不能直接当现行协议。
- https://pi.dev/packages/pi-provider-kiro?name=%25s&page=11 — 社区非官方 provider，只做设计对照，不安装、不复用其认证或私有接口实现。

官方：
- https://kiro.dev/docs/cli/acp/
- https://kiro.dev/docs/acp/
- https://kiro.dev/docs/cli/v3/acp-migration/
- https://kiro.dev/docs/cli/installation/
- https://kiro.dev/pricing/
- https://kiro.dev/docs/cli/billing/related-questions/
- https://github.com/kirodotdev/Kiro/issues/9992 — ACP token/cache 可观测性问题，核实当前状态。

核实当日 Kiro 订阅条款、官方 CLI/ACP 文档、使用场景和地区/账号限制。官方对 ACP 兼容 IDE、软件开发自动化与绕开原生接口的第三方 harness 有区别；Yanlan 是私人长期聊天应用，不是 IDE。需明确区分官方 CLI/ACP 技术支持与该具体场景的订阅许可。若许可不明确，结论标记待官方确认，不开展实际账号请求；若不允许则 NO-GO，不提供规避措施，列合规 API/官方渠道作为替代。禁止私有 API 逆向、复制 OAuth token、伪装客户端、绕过计费/限额/授权。报告标注引用、文档日期、实际 CLI 版本以及证据级别。

## 2. VPS 只读容量调查

先自行定位当前 checkout、远端分支、实际生产部署 commit、运行服务及主机角色；区分 Yanlan 生产机、Codex/AGY 开发机、其他转写或连接器主机，不把开发机余量当生产机余量。仅使用已有授权连接；不可达则报告缺口，不索要秘密、不扫描陌生主机。

记录时间、OS/架构/glibc 或 musl、CPU/vCPU、总 RAM、MemAvailable、swap 使用/活动、磁盘可用量和 inode、现有服务 RSS/PSS（可取得时）、容器/cgroup 限额、负载、近期 OOM/内存压力、Node/DB/worker/备份等主要服务与峰值证据（可从现有监控取得）。建议只读命令 free -h、vmstat、uptime、df -h、df -i、uname、lscpu、getconf、/proc/meminfo、按内存排序的 ps（不输出完整带秘密的参数）、已有服务状态与脱敏监控。不得读取或输出认证文件。
查 Kiro CLI 安装方式、架构、依赖、非交互登录/官方认证支持、版本及磁盘需求；若已安装仅查询版本和路径。若无 CLI，不虚构实测 RSS。可在获准非生产已有 CLI 上测空闲、启动、短回复、长上下文、工具回合、1/2 并发的 RSS/PSS、CPU、首 token 延迟、峰值及退出回收；没有条件则给估算范围与待测项。评估长驻、按需启动、空闲回收、独立 sidecar/开发机等部署方案；基于可用余量、峰值、swap/OOM 风险给安全余量与并发建议，不硬编码无依据限制。报告明确每台主机可否安装、可否长驻、是否需换机，及安装步骤（仅计划）。

## 3. ACP 适配与现有代码定位

阅读实际 Yanlan 提供商注册、模型选择、Claude P/local worker、API adapter、SSE、上下文准备、sticky routing、tool runtime、MCP、usage 持久化与客户端渲染路径。给出真实文件路径、函数、行号/commit、可复用部件和不该共用的逻辑；关注近期 PR #69/#70 对长对话准备性能的修复。禁止推倒现有体系。
优先官方 ACP stdio JSON-RPC，比较按请求 subprocess 与长驻 worker；推荐方案须解释资源、首包延迟与隔离。核实 CLI v2/classic 与 v3 的差别，按 initialize 实际 capabilities 决定功能，不凭版本或固定字段猜测；验证认证、session/new/load/fork（如支持）、session/prompt、cancel、session/update、模型/effort 配置、结束原因、重连回放、进程崩溃/超时和未知事件。研究 credits、模型列表、账号资格与模型实际可用性；不硬编码旧文章的模型名单。给出状态机、流式事件映射、错误类型、可重试边界、并发锁/背压/队列、进程退出与资源回收方案；禁止无条件重发已执行请求。
建议 provider + worker adapter 复用既有 SSE/usage DTO；是否需独立 sidecar 以审计为准，不强行新增 OpenAI 兼容网关。

## 4. 上下文、记忆和工具适配（核心）

Yanlan 为会话和业务记录的事实来源，Kiro session 为提供商运行状态。设计按账号/助手/会话/上下文 epoch/模型与配置版本隔离映射；新建、续聊、编辑、重生成、删除、取消、跨设备同步、上下文轮换、服务重启、账号/模型切换均需明确处理。核实 Kiro 自带历史、自动压缩、系统提示/steering 注入能力及限制，避免把整段历史反复送入有状态 session、重复注入记忆、把不同助手串到一个会话，或让 Kiro 自己的压缩破坏 Yanlan 轮换。比较增量提交、可控快照重建及不可实现的能力。若无法忠实承载角色/系统提示、工具语义或长期上下文，明确降级/不支持，不静默吞内容。
逐项检查：记忆召回、记忆写入/每日整理、四张固定资料卡、上下文轮换（手动/自动）、消息时间元数据、附件/多模态、主动唤醒、通话/TTS、重试、工具调用次数、功能模型、PWA/APK 是否受影响。区分首版必需与后续可选；默认不改变既有其他 provider。
Kiro 内置 coding agent 可能有文件、shell、网络等能力；设计独立非 root 用户/空工作目录、最小权限与环境隔离、拒绝未经授权的工具/文件请求、仅暴露 Yanlan 已授权的工具集合。验证 MCP 转接（含 session/load 后的注册）、助手级独立连接与同名工具、调用/结果映射、工具运行审计、取消与失败；避免 CLI 和 Yanlan 同时执行同一工具。若 ACP 无法满足授权或工具语义，不开启该能力；禁止 trust-all。

## 5. 缓存与 token/credit 计量（必须单独成章）

区分四类：上游模型 Prompt Cache（cache read/write）、ACP 会话历史复用、Yanlan 本地快照/缓存锁、Kiro credits。会话复用/低延迟/低 credit 均不等于上游命中。核实官方接口是否支持显式 cache 控制、缓存边界/TTL、session 续聊和新 session 的实际表现；若只能由服务端自动管理则不要模拟 cache_control。
核实原始 usage 事件来源：实际版本的标准/扩展 ACP、最终响应、官方计量信息；检查旧版 metadata 和 v3 session_info_update/turn_completion、promptTurnSummaries 的真实结构。对 Issue #9992 的缺失字段逐项验证，不以 UI 面板存在来推断 ACP 可获取。不使用未公开计量接口或认证绕行。
为 input_tokens、output_tokens、cache_read_tokens、cache_write_tokens、reasoning_tokens、total_tokens、context_used/context_limit、credits 分别提供：来源、含义、是否每轮/累计、是否含缓存、单位、真实/估算/不可用标记、样例脱敏事件、落库字段与 UI 映射。若仅有 credits 则显示 credits；若缺字段以 null/未提供显示而非 0。若估算仅明确单独展示且不得混入真实计量；缺真实缓存计量时不显示缓存命中率，不伪造 token/费用。给缓存命中率分母公式，按供应商实际语义避免 cache read 重复计入 input。处理工具多次模型调用的归并、累计差分、重放去重、失败/取消、late usage 和跨设备一致。
在授权非生产测试可行时，用相同合成长前缀做冷启动、同 session 连续回复、重复前缀的新 session、前缀变化、工具回合、上下文轮换及超过已知 TTL 的对照；记录真实 input/output/cache/credits、延迟及未知项。不要用私人记忆，不为测量而消耗大量额度。无许可/CLI/登录则列出可复现实验方案与明确未实测。

## 6. 前端和配置

沿用 Yanlan 提供商设置与功能模型 UI，拟定 Kiro CLI (ACP) 独立选项、可用模型列表、官方登录状态/连接测试、必要错误提示。凭证由官方 CLI 管理，前端不接触 token。不新增一堆普通用户手工配置；路径、worker 生命周期等尽量后台默认。
复用聊天消息详情原有输入、输出、缓存读写、缓存命中、耗时展示，Kiro credits 单位单列；未知值显示 — / 未提供，不挤占对话布局。分别说明 PWA 和 APK 数据契约、迁移、历史兼容、是否必须重打包；本轮不修改 UI，不发布。
示例：输入 1,200（仅真实已获得时），输出 300，缓存读取 —，缓存写入 —，命中率 —，Kiro credits 0.XX（仅真实值），上下文使用 12%（若有真实数据）。示例数字只是设计占位，不是测试结果。

## 7. 交付：一份可执行计划报告，不提交功能代码

将报告提交并 push 到 GitHub，建议 docs/reports/kiro-cli-provider-feasibility-20261201.md。先确认实际最新开发基线和本地未提交工作，不覆盖、不 reset、不 force push；可在独立 docs 分支从实际基线提交，并说明报告分支。无需合并/触发生产发布。仅提交脱敏 Markdown 报告。
报告包含：
1. 摘要结论 GO / CONDITIONAL GO / NO-GO，技术可行性、使用许可、VPS 容量和缓存可观测性各自结论。
2. VPS 数据表（生产/开发区分、实测/估算、余量、风险、推荐部署）。
3. 参考仓库比较、官方文档依据、版本与验证记录。
4. Yanlan 当前调用链与拟议架构、session 生命周期、工具/安全边界、真实代码定位与修改清单。
5. usage/cache 字段能力矩阵、数据契约、缓存实验记录及 PWA/APK 展示方案。
6. 功能兼容矩阵、分阶段开发任务：P1 最小独立 ACP worker + streaming；P2 session/上下文及工具；P3 usage/cache + UI；P4 回归、灰度、回滚。阶段可按事实调整，不承诺不可行功能；给出依赖、测试和验收标准。
7. 回归重点：现有 provider 不受影响；长对话不能恢复每轮全量加载；无重复回复/记忆/工具执行；轮换、取消、重启、会话隔离；无伪造 usage；内存和延迟有依据且有回滚方案。
8. 列明未验证项、原因、下一步所需用户授权（若有），将所有可查项目完成后才交付，不把推测写成事实。

最终回复用户：一句结论、VPS 是否有余量、缓存字段能否取得、是否允许该使用方式、推荐接入路径、主要阻塞、报告 GitHub URL/分支/commit。不要擅自开始开发或发布。
