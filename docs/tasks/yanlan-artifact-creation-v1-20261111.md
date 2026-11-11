# Yanlan「文件创造」V1 — AI 自主生成 PDF / Markdown / TXT

> 产品任务书｜2026-11-11｜状态：待 Codex 开发/验收｜**不包含自动生产部署**  
> 以本任务书所在的独立分支为设计基线；实际开工前核对最新生产 SHA、活跃开发分支和待合并 PR，禁止假设 `dev` 就是最新代码。

## 0. 用户意图（不可改变）

猫猫希望在每位 AI 伙伴的「本地工具」中新增一个 **「文件创造」** 工具组，可以按伙伴独立选择开启/关闭。开启后，**AI 自己决定文件内容、排版、视觉风格**，像聊天中自主制作一张漂亮的小纸条/多页作品，而非将内容填进固定模板；在必要时可主动使用工具生成真实文件，保存到当前聊天，跨端可以下载。关闭后不可发现/执行该工具。第一版只实现 **PDF、.md、.txt**；V2 再做点击预览、渲染、在线展示；暂不实现真正的 `.pptx`（先前上传的小纸条是 PDF，不是 PowerPoint）、DOCX、HTML 成品、表格、私人文件夹或在线编辑。

### V1 产品验收表

| 功能 | V1 |
|---|---|
| PDF（支持自由设计的单页/多页、中文、字体样式、SVG、页边距、背景色） | 是 |
| Markdown `.md`（标准 UTF-8 文本） | 是 |
| TXT `.txt`（标准 UTF-8 文本） | 是 |
| AI 自主决定内容/设计，非固定模板 | 是 |
| 伙伴「本地工具」中独立「文件创造」开关，**默认 OFF** | 是 |
| 普通 API 模型及自有 Claude P 共用同一 Yanlan 能力与权限边界 | 是 |
| 聊天里的真实 AI 文件卡片、鉴权下载、持久化、刷新/同步后保留 | 是 |
| Android Preview / PWA / Web 下载行为正确；旧 APK 降级兼容 | 是 |
| 文件内容预览（含 PDF 翻页、MD 渲染、HTML 交互） | **V2，不做** |
| PPTX/DOCX/XLSX/图片生成、复杂富媒体编辑与历史版本 | **非 V1** |

## 1. 架构原则

1. **服务端统一 ArtifactService + Yanlan 内置工具**。不要为不同 Provider 写文件协议：普通 API 走当前 Tool Runtime；Claude P 走现有受限 Yanlan MCP Bridge / 同一服务入口，不开启 Claude Code 内置 Bash/Write/Edit/文件系统权限。新增兼容 Provider 只要接入 Yanlan 的标准工具循环就复用此能力；不支持工具调用的模型清楚标记「暂不可用」，不靠让模型凭空给下载链接。
2. **AI 决策，Yanlan 执行**。TXT/MD 由模型编写文本；PDF 由模型自行编写受限制的 HTML/CSS/内联 SVG 布局源码，Yanlan 负责在隔离渲染器转换成 PDF。不要强制固定幻灯片/卡片/报告模板，不要把 HTML 当成下载产物（V1 仅 PDF/MD/TXT）。
3. 复用 `src/attachment/*`、`attachment_asset`、`message_attachment(role='assistant')`、`generation_attachment_link(direction='output')`、消息 DTO 的 `attachments` 和 `/api/v1/attachments/:id/content`，但**不能让 AI 模拟用户 multipart 上传 / 通过请求自报 owner**；必须由受控服务端创作入口按会话/Generation 自动绑定、记账、原子发布。检查现有数据结构与状态机是否足够，确有必要才增量迁移，旧数据必须兼容。聊天渲染参考 `ui/diary/live.js`，Android 下载参考 `NativeFiles.kt` 与 `apps/android-client/src/native.js`。
4. **文件必须真实可下载并可重访**。工具返回的是稳定的 `attachment_id`、`filename`、`format`、`size_bytes`、`status` 等简短元数据，不返回磁盘路径、源码全文、base64 或公开永久 URL。用户可通过鉴权附件地址取二进制文件；不要求生成结果被 Provider 当成输入附件重新发送。
5. 不改变现有 memory/reading/wakeup/toolbox 的行为；所有耗时/资源配额受控，禁止在正式 CC VPS 上执行模型提供的 Python、Shell、JavaScript，禁止服务端任意路径写入。

## 2. 工具声明及大文件写入

在「文件创造」工具组下暴露一组受控内置工具（命名可根据既有规范调整，但语义必须一致）：

- `artifact_begin`：参数 `format: 'pdf'|'md'|'txt'`、`filename`、可选 `title`、可选 `page_size`。返回与当前 Generation 绑定的 opaque `draft_id`、格式及余量。
- `artifact_append`：参数 `draft_id`、`content`、`sequence`（单调序列及幂等，适合重复投递）；写入 UTF-8 分段内容；严格校验每次参数大小，**不要**把大文件完整塞进一次 tool call / tool result。调用顺序、重复 sequence、取消场景一致性应在服务端有状态机。
- `artifact_finalize`：参数 `draft_id`，在写入完成后验证、渲染 PDF 或直接保存 MD/TXT，**只有文件已 durable 且关联成功才返回成功**。生成结果通过唯一的 Generation 与最终 AI 输出消息关联，保证刷新/断线重连可见；对于已完成相同 draft 的 finalize 返回相同产物，不重复生成、扣配额或绑定。
- 可选 `artifact_abort`：显式弃用草稿；即使省略也必须有失败/取消/过期草稿自动清理策略。

提示：现有 toolbox args/schema 有约 64 KiB 参数约束，工具结果有归一化摘要限制，分段写入必须在实际工具上下文预算内（例如单段 4–8 KiB），文件内容绝不能进入历史工具结果或日志。支持多次 append、顺序幂等、并发隔离。若同一 Generation 多个文件，应有数量配额和消息展示顺序。模型完成生成后，未 finalized 的草稿不发布。

## 3. 伙伴授权 / UI

- 「伙伴 → 本地工具」新增一个独立工具组 **「文件创造」**，说明文字「允许伙伴自主制作 PDF、Markdown、TXT 文件并发送到聊天」。沿用纸张/手绘风现有开关和分组交互，不额外做一级页面。
- 每位伙伴独立持久开关 **默认 OFF**（包括迁移老伙伴、刚创建的伙伴和重装/离线缓存恢复），组开关控制全部 `artifact_*` 子工具。不要复用会误放开的 `settings.settings.tools[name] !== false` 逻辑作为唯一授权，因为未设值时可能默认开启；需要显式 allowlist/组授权。
- **三道门禁**：工具列表/Toolbox 搜索隐藏未授权项；Generation 创建快照不注入未授权声明；执行时从 `tool_call_id` 解析真实会话/Generation/agent/owner 并核对当前有效授权、取消/删除状态。用户关闭开关后，尚未开始或尚未提交的生成行为立即 fail closed，已生成成功的历史文件不丢失。严格处理旧 snapshot/原生 Claude Session 已见工具声明但当前关闭的情况。
- 自主生成不代表后台任意生成：V1 仅普通、用户参与的聊天 Generation 可以使用；定时唤醒、午夜整理、内部维护等非前台任务 **默认禁止** 创建文件，除非另经独立产品授权（不属于 V1）。
- 工具列表展示有效状态；若模型不支持工具调用、渲染依赖缺失或存储不可用，明确显示 unavailable/reason，不能假装已开启可用。

## 4. PDF 自主排版 + 安全渲染

- 模型可以提交完整自由布局 HTML+CSS+内联 SVG 源码（`artifact_append` 分段）；支持中文（部署环境确认可用中文字体）、背景、边框、画图、不同页内容、分页与 `@page`。需实际展示 PDF 非空白并正确换页。可自行用 CSS/SVG 创作装饰，不需要固定模板。
- HTML **只作为内部转换中间表示**，不在 V1 聊天中 iframe 预览。渲染器必须作为隔离的、非 root、无网络出口、无秘密凭据、无任意文件系统访问的受限执行单元；禁用 JS/事件处理、禁止远程/本地 URL 加载、`@import`、CSS `url()`（除经过校验的允许资源）、`file://` 及外链导航；禁用后台下载和动态脚本；限制 HTML/SVG/图片复杂度、CPU/内存/时间/页数与 PDF 输出大小，避免 SSRF、XSS、路径穿越、资源耗尽。
- 选合适的生产可用 PDF 渲染依赖（Chromium/Playwright 或其他受信受控实现），**不要**因 VPS 没有沙箱能力就启用不安全的 `--no-sandbox` 直接运行在生产主机；隔离未满足则明确报错并拒绝 PDF 生成，MD/TXT 仍可用。所有依赖与额外字体需记录资源预算和部署前检查，避免影响 Claude P Worker / Xray / Tunnel / PostgreSQL。
- 文件名仅作展示和下载建议，服务器随机 storage key；白名单 `.pdf`、`.md`、`.txt`，编码/内容/MIME 与扩展名一致。内存/磁盘与文件大小严格限额（初始建议单个成品不超过 10 MiB；与 Android 20 MiB 限额、现有附件配额核对后确定配置值），草稿及源文不落入可访问的静态目录。
- 如果现有附件服务的 MIME 魔数探测不支持文本，走服务端可信生成入口设置正确 MIME；**不得**放宽用户上传的不可信 MIME 判定。

## 5. 文件/消息生命周期

1. 在一次经授权的 Generation 中创建文件草稿，隔离暂存，独立受限状态与唯一 id。
2. 完成后校验内容、SHA-256/字节长度、配额，按 `AttachmentStorage` 现有原子发布/恢复语义写入，附件 owner 从数据库会话推导，不信任模型参数；产生 `generation_attachment_link(output)`。
3. 同一个 Generation 的 assistant 消息完成/最终落库时关联 `message_attachment(role='assistant')`；若工具先成功而最终 assistant 消息失败，必须可以重试关联或通过 Generation 产物稳定补读，绝不能导致用户看不到已生成文件。中断/失败的残留状态清理应可恢复。
4. UI 在助手消息下展示纸张风格文件卡片（名称、格式、大小、下载），使用现有鉴权 API，不伪造静态链接。图文/附件顺序正确，重开历史、离线缓存与同步保持真实状态；旧 APK 读到新附件 DTO 不得崩溃。
5. Android 仍沿用现有原生受控下载流和系统文件分享/保存，谨慎处理 `NativeFiles.kt` 的 20 MiB 限额；Web/PWA 采用同源受控下载。V1 **不**点击预览/渲染，不显示无法实现的预览按钮。
6. 若会话/伙伴被删除、生成被取消、用户撤销授权，执行期必须拒绝新副作用；附件物理删除仍遵循现有引用保护、保留和配额。

## 6. 测试与交付门槛

**必须使用隔离数据库 + 测试文件目录，不连接正式账号、正式 PG、真实付费模型。** 覆盖：

- 默认 OFF：新/旧伙伴、本地/远端设置和 Claude P / 普通 API 全链路；无法在关闭状态下检索、直接执行、借旧快照/工具箱调用执行。
- 伙伴 A ON、伙伴 B OFF、同账号不同会话、跨代/跨 Agent draft_id、猜测或重放工具 ID、旧工具权限撤销、后台唤醒限制均 fail closed。
- 三种格式生成真实可下载字节：中文 TXT、中文 MD、单页与多页自定义 PDF（包含内联 SVG 与分页）；产物能被标准 PDF/文本解析工具检查，不只是文件后缀正确。
- 大于单轮工具参数的长内容分块成功；重复 append/finalize、重连、取消、异常中止、渲染超时/失败、磁盘不足、配额超限、DB 事务失败后无重复产物/悬挂链接；临时文件可恢复清理。
- 模型提供恶意 HTML/URI/路径/脚本、远端链接、CSS 导入、外网探测和大型 SVG 时，渲染失败或资源被拒绝，正式 secrets 与文件不可被读取/访问。
- 消息卡片与鉴权：助手生成文件只出现在正确会话/伙伴、重载可见、登录会话外 401/403、Range/下载头可用、Web/PWA/Android 可下载；无 UI 卡顿或把完整文件内容塞入消息/工具历史。
- 类型检查、lint、构建、现有业务/工具/MCP/CC Worker/附件/Android 回归；隔离 Playwright 浏览器测试，实际 PDF 渲染测试必须有相应安全沙箱。缺少依赖的 skipped 不算绿灯。

交付：独立实现分支和 PR、关键决策（尤其 PDF 沙箱与工具授权）、逐项验收表、CI 链接、测试数据与必要日志脱敏、数据库变更和兼容回滚方案、PDF/MD/TXT 样例文件；对性能/磁盘/内存增量做记录。**本任务仅授权开发和隔离验收，禁止擅自发布生产、改动正式数据库、重签 APK、重启受保护的 CC/Xray/Tunnel/Claude 进程。** 如果隔离执行能力无法在当前 VPS 安全实现，明确标注阻断而不是降低沙箱标准。

## 7. V2 预留但禁止实现

在 V1 数据模型中预留 format/MIME/size/状态/关联等信息即可。V2 再做：点击文件卡片的可视化 Markdown、TXT、PDF 页渲染、HTML 交互沙箱与版本编辑。不要为了 V2 提前引入复杂的文件中心或占用 V1 的性能预算。

## 8. Codex 开工顺序

1. **先核对实际运行/最新代码**：当前 PR #22 描述部署业务 SHA `3ba46063d7dc36bba1c2a77b0329074acdd40eb1`（2026-11-07 记录），本任务书以 `codex/yanlan-memory-perf-release-resume-20261106` 派生，仅为近期开工基线；若开工时有更新，以可验证的最新已集成代码为准，勿盲目合并 PR / dev。
2. 只读列出关联路径、运行限制、关键边界和必要迁移，并用短文记录架构方案；遇到协议细节自行选择最小兼容实现。
3. 分层完成服务端 ArtifactService → 授权/工具注册/MCP Bridge → 附件与消息持久化 → 本地工具组 UI/下载 → 隔离与回归测试。
4. 成功构建后交付可验收 PR 和报告，不碰生产部署，等待下一条明确发布任务。

参考代码：`src/tools/tool-set.ts`、`src/tools/registry.ts`、`src/toolbox/*`、`src/mcp-bridge/*`、`src/cc-worker/session.ts`、`src/attachment/*`、`src/routes/attachment.ts`、`src/routes/dto.ts`、`src/repository/message-attachment.ts`、`src/db/schema/index.ts`、`ui/diary/live.js`、`apps/android-client/src/native.js`、`apps/android-client/android/app/src/main/java/im/maomao/yanlan/NativeFiles.kt`。
