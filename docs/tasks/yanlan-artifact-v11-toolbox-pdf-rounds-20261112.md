# Yanlan 文件创造 V1.1：CSS 正常支持、工具箱发现、工具轮次与本地工具 UI 修复
日期：2026-11-12（UTC）｜状态：Codex 待实施｜基线：PR #24 现 HEAD `c5bc934a6d5af52b1a88d168c55df9327f3b2201`

## 0. 意图与边界

用户在真实 PWA/真机验收文件创造 V1 时确认六项问题：①正常 `<style>p{color:red}</style>` 让 PDF 失败；②文件创造四工具应在已授权后**默认走工具箱**；③去掉“允许模型使用已授权工具”的冗余用户总开关；④目前 12 次模型响应/11 批工具不够，目标上调至 **49 轮工具执行**，并保证最后有机会生成自然语言答复；⑤“伙伴 → 本地工具”出现三次渐次渲染，上下文轮换首次按钮状态错误、需要第二次渲染；⑥模型通过工具搜索有时找不到文件创造，需审查四个工具的 description、search 提示词及工具箱入口。

仅修复现有功能和接口，一并测试，不实现 V2 在线预览、草稿箱、PPTX、注册/多账号。复用现有单账号、各伙伴 grant、现有附件和会话。**不授予本轮自动生产部署、数据库修改或其他服务重启权限**。最新实际正式前后端报告称运行 `e984238...`，后续仅文档 `c5bc934...`；开工前复核运行身份及最新工作分支，绝不基于旧 `dev` 重写。保留受保护 CC/Xray/Tunnel/PG/Worker 等。

## 1. PDF：支持安全 CSS，而不是删安全策略（P0）

当前 `src/artifacts/pdf.ts` 和 `ops/artifacts/pdf-worker.py` 的标签 allowlist **已有 `style`**。用户可复现 PDF 因样式块失败，不能预先断言“标签白名单没开”是真正根因。先在 **生产同等隔离的虚构测试环境** 确认失败发生在 Node `validatePdfSource`、Python `validate_source`、WeasyPrint 渲染、文件最终化还是模型源码，记录统一的非敏感错误分类和测试复现。

- 允许无害 `<style>` 元素、`style` 属性，兼容 `<head><style>…</style></head>` 和 `<style>…</style><p>正文</p>`。支持普通 CSS 声明、`@page`、单双引号/中文 `font-family`、内联 SVG、边框/颜色/背景/布局、显式分页，继续 AI 自主设计而非固定模板。
- 使用成熟的 HTML/CSS 解析器或 AST/tokenization 按语法校验，**不能**靠简单的 `/\\/` 匹配、先删注释再正则之类不完整方案作为唯一安全控制；Node 与 Python 两侧对危险语法有等效的明确拒绝。需正确处理注释、CSS 字符串、escape/unicode/大小写/空白与 `<style type="text/css">` 等常见合法形式；不把合法中文字体字符串当网络 URL。
- 拒绝 `@import`、`url(...)`（V1 可连内部 `url(#id)` 也先拒绝，后续单独评审）、`@font-face` 外部字体、`expression(...)`、危险绑定行为、`file:`/`data:`/`http:`/`https:`/`javascript:` 等外部或执行载入；禁止 script、事件属性、SVG 外链/外部资源、资源请求；引擎 URL fetcher 恒拒绝资源。不要仅为测试通过而删除拒绝规则、开放网络、root 执行或降级 bwrap/systemd 隔离。
- 测试：最小 `<style>p{color:red}</style><p>红字</p>`；完整 HTML HEAD 样式块；`<p style="color:red">红字</p>`；`@page { size:A4; margin:15mm }`；`font-family:"思源宋体","Noto Sans CJK SC",serif` 等带引号中文字体名；内联 SVG 路径/渐变/文字（在现行允许的安全属性内）；多页分页；PDF 标准解析断言页数/文字/颜色或样式确实生效。对等负例：危险写法加大小写/注释/转义混淆、URL/远程资源、脚本、SVG 外链、超额页面、超时、非沙箱启动均失败且不触网/读密钥。
- 在 `artifact_append` 的描述里明确：**可使用安全的 `<style>` 与行内 style**，不能误导 AI 只写无样式 HTML。

## 2. 工具箱：授权后默认入箱，支持安全直通与回退（P0）

当前 `ui/diary/live.js` 的 `toolboxModes` 默认条件为 MCP 或少数 reading，未包含 `artifact_*`；`src/toolbox/core.ts` 的 `toolboxPlan` 仅把 mode=true 的工具搬入工具箱。完善 **同一开关模型下**：
- 伙伴“文件创造”未授权时不出现在模型声明/工具箱目录/执行入口；授权 ON 后四个工具 `artifact_begin`、`artifact_append`、`artifact_finalize`、`artifact_abort` 默认通过工具箱提供，**仅当已配置且可用工具搜索模型时**；否则默认安全直通/显示真实不可用原因，不能出现隐藏工具导致模型无能力。若用户已有显式直通/工具箱选择，优先保存用户选择，不能用新默认覆盖。
- 原有 per-partner grant / CAS 版本、frozen Generation Snapshot、执行时重新校验，toolbox indirect call/旧 Session、后台 wakeup/maintenance/reading 的限制保持。工具箱里能发现不代表有执行权限。禁止重复注册同名工具或扩大到所有伙伴。
- UI 本地工具组呈现两层独立状态：「允许这个伙伴创造文件」与「通过工具箱调用 / 直接调用」，不把搜索配置误作文件授权。
- **连贯任务的工具链发现**：一次用户请求“做 PDF/笔记/小纸条”选择 `artifact_begin` 时，搜索可以在最多 5 个候选中返回同一已授权文件工具组的四个 ID/版本，支持后续 append/finalize/abort 不必每个分段重复搜索（也可以实现安全的工具组联动发现，但必须符合既有 frozen snapshot、schema version、权限与返回大小预算）。不得改变 Toolbox 的泛用候选过滤安全规则以便凭空注入未授权工具。保留 `describe` 和 `execute` 的规范，以及目录压缩、hash 摘要和 64 KiB 参数限制。

## 3. 检视/改善工具描述与搜索模型（P0）

**源代码当前描述**（`src/artifacts/tools.ts`）：
- `artifact_begin`: “Create a real file in this chat: pdf, md or txt...”；
- `artifact_append`: “Append UTF-8 content...”并强调无 URLs/资源，当前文本可能让模型误解 style 不可用；
- `artifact_finalize`: “Durably finalize the draft...”；
- `artifact_abort`: “Discard an unfinished...”。

`src/toolbox/service.ts` 将每个工具 description 截到 320 字符送入检索模型，候选返回 description 截到 180 字符。应 **在前 120–180 字符写明用途**，把操作流程和技术限制放在后半段/参数 description，避免长限制文本覆盖搜索语义。推荐中英双语短描述、含实际任务关键词：

- `artifact_begin`：「创建/制作一个真正可下载的文件：PDF 设计、讲义、报告、信件、小纸条、Markdown 笔记或 TXT 文本。Create/design PDF, Markdown (.md), TXT (.txt) file. 先 begin，再 append，最后 finalize；不生成假链接。」
- `artifact_append`：「续写/追加正在制作的文件正文或 PDF 排版源码；支持安全 HTML、CSS <style>/style 属性和内联 SVG。Append content to an existing file draft, sequence 0..N; 8 KiB max UTF-8 bytes/chunk。」
- `artifact_finalize`：「完成并发送/保存已经写好的文件到当前聊天，得到真实可下载附件。Finalize/publish the existing PDF/MD/TXT draft；失败不能宣称成功。」
- `artifact_abort`：「放弃未完成文件草稿/取消制作，保留已经发送的文件。Abort unfinished artifact draft。」
准确保持入参契约；描述不限照抄，可以重新润色但必须短、语义明确、兼容搜索。

先排查“找不到”具体属于哪一层：未授权/未进入 toolbox_catalog、搜索模型未配置、模型输出 not_found、检索模型不认识中文同义词、candidate 版本失配、MCP/普通 API 工具集 snapshot 不同、模型未执行所需 search。添加脱敏阶段性诊断，不记录私人 query 原文/创作源码；不同原因向 UI/模型返回可理解的状态，不用“没找到”掩盖配置问题。

做回归用例表，至少覆盖：“帮我做个 PDF”、“生成两页手绘风小纸条”、“写一封可下载的信”、“整理成 .md 笔记”、“导出 txt”、“设计含 CSS 的讲义”、英文 “create a PDF report”、“continue writing the draft”、“finalize/send file”；另测 PDF 不支持时 MD/TXT 仍可发现；未授权时不发现；工具搜索模型明确配置与未配置时的回退。测试应确认 4 工具的**完整创作链**，不止一个 begin 发现率；任何新搜索策略必须维持最多 5 候选的语义约束和工具合法性。

## 4. 移除模型工具总开关，仅保留真实能力检查（P1）

用户明确要求去掉 `允许模型使用已授权工具` 的独立 UI 控件。当前 `ui/diary/live.js` 仍有 `allow_tools` 的 model UI 表单/保存分支及 tools/local-tools 提示；`src/artifacts/service.ts` 用 `runtime.capabilities.tools === true` 作为可用、执行门禁。不能只删前端：必须检查 `runtime_config`、snapshot 的有效工具集、API Provider/Claude P 的工具调用能力，消除“用户曾关闭该开关但已授权工具仍被悄悄阻断”的残留旧值。

- 将模型支持工具调用（客观能力）与伙伴授权工具（用户选择）分开：模型真正不支持工具时仍禁止执行、明确 unavailable；支持模型则能按照逐伙伴、逐工具开关获得工具。配置中的 legacy `capabilities.tools=false` 迁移/兼容策略要设计明确且测试过，不能全局强行 `true` 或忽略真实 provider 不支持的情况。
- 绝不把用户原本未授权的本地工具、MCP 工具默认全开；针对现存老伙伴授权状态、全局 web_search 默认策略、模型类型变更、旧 Generation/Claude Session、MCP server disabled、memory/grant 做隔离回归。
- UI 删除冗余总开关及其误导提示，保持工具能力诊断提示与有效工具状态。

## 5. 工具调用上限：让 49 批工具有完成回复的机会（P1）

当前 `src/tools/types.ts` 的 `MAX_TOOL_ROUNDS=12` 是 **最多 12 次模型响应/11 批工具执行**，普通 OpenRouter/DeepSeek/GLM 在 `rounds >= MAX_TOOL_ROUNDS` 报 `tool_round_limit` 并中断。用户期望一轮聊天允许最多 **49 次包含工具的往返/批次**，之后仍允许一次模型产生最终文字，因此可显式定义 49 个 tool-bearing rounds + 1 个 final response（即上限可为 50 模型响应）；若工程内必须保留“响应次数”契约，需记录差异并确保用户实际能连续执行约 49 次工具再结束，而不是只把界面常量设 49 实际只能 48 批。所有普通 API Provider 共用相同配置/测试；不改独立维护任务 24、Claude P 原生 session 自有循环和内部 wakeup 等配额。

- 达到上限时应**保留已经完成的工具结果**，避免生成虚假完成通知；现有错误行为能否继续一次安全总结，需实测。不可在失败时自动重发造成重复文件或多扣费。
- 保留用户主动停止、AbortSignal、每次工具超时、提供商失败恢复、请求体预算、Token 上下文轮换和长文件 append 重试幂等。不能因为提高轮次导致无限循环、超额 CPU/文件或积累模型工具 JSON 直到超上下文；真实支出将增加，提供可见轮次/诊断数据（不必额外做设置页面）。
- 覆盖 12、13、48、49 轮、正常结束与达到上限、打断取消、低 Token 窗口、工具箱搜索 + 4 文件工具分段写入、旧测试常量/诊断错误码、OpenRouter/DeepSeek/GLM/OpenAI-compatible。

## 6. 「伙伴 → 本地工具」首屏一次稳定渲染（P1）

已审 `ui/diary/live.js` 的 `rendered(route)`：UI 首屏已有占位，随后 `await YanlanRotation.local(...)`，再 `await fileCreationRow(...)`，分别等待后端、操作 DOM；`ui/diary/rotation.js` 又会替换 `data-local-rotation` 占位；结果极易三阶段跳动，初始轮换按钮先显示错误状态。

- 读取每位伙伴所需本地工具/rotation/artifact grant 等数据**并行**，使用同一个 route epoch/agent-id 过期校验；合并为一个确定状态的 view model，再原子绘制/替换页面相关部分，必要时显示统一短暂 skeleton，不展示具有错误 checked 状态的可点击假开关。
- 已获取数据时一次渲染（尤其上下文轮换和文件创造开关）即状态正确；失败不误报关闭、不覆盖旧授权，可按项显示「读取失败、重试」。禁止由异步旧 route 重写新伙伴的 DOM。保留原手绘按钮动效/样式/可访问性，保存使用现有 CAS 和 error/revert。
- 使用真实浏览器 mobile 360/390/430px + desktop 1024px、慢网/失败、快速切伙伴、开关保存竞争、重进和刷新测试，DOM mutation/render 次数与 waterfall 有客观基线/结果；修复不要靠禁用 CSS transition 假装只渲染一次。

## 7. 任务范围内顺手检查

- 工具版本基于 description/schema hash；改文案需保证旧 snapshot 和现有草稿权限版本/重连恢复安全，禁止旧授权绕过。
- 产物归属当前会话，成功文件用原有 `attachment_asset`、`generation_attachment_link`、`message_attachment`，持久化及移动端下载不回退。
- 默认文件创造 OFF 不变；CSS 样式开启不代表可以从公网下载素材；扩展用户侧工具能力不新增多用户系统。
- 修复后提供“实际可用说明”，包括工具箱搜索模型是否必配、怎样打开一个伙伴的文件创造、普通 API/Claude P 是否有不同条件，诊断 PDF renderer 状态。
- 不把长 file content/base64/API key/正文存入日志或工具箱候选；工具搜索回执短小且可审计。

## 8. 交付与门禁

开工先只读比较实际线上 SHA、PR #24 HEAD、部署后的变动及当前生效的 PDF 沙箱版本；发现不匹配先说明。按 P0→P1 修改，完成隔离测试、静态检查、full CI、Chromium 和真实 WeasyPrint 沙箱回归；测试库和假数据隔离，不触发真实付费模型。若要评估真实搜索模型，做为额外可选验收，须明确成本/权限，不能假报全绿。

交付独立代码分支及实现 PR、修复前后可重现测试、工具描述新旧对照、发现率评估、真正的中文 CSS/PDF 样例、UI 首屏效果证据、Provider 工具轮次回归以及兼容和回滚说明。**仅开发和隔离验收，不自动生产部署、不改正式数据库、不重签 APK、不动受保护服务。**

关联：原任务书 PR #23；实现/上线 PR #24。重点代码：`src/artifacts/pdf.ts`、`ops/artifacts/pdf-worker.py`、`src/artifacts/tools.ts`、`src/artifacts/service.ts`、`src/toolbox/core.ts`、`src/toolbox/service.ts`、`src/tools/types.ts`、`src/runtime/tool-loop.ts`、`src/runtime/openrouter/runtime.ts`、`src/runtime/deepseek/runtime.ts`、`src/runtime/glm/runtime.ts`、`ui/diary/live.js`、`ui/diary/rotation.js`、相关测试。
