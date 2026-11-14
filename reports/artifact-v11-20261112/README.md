# 文件创造 V1.1 验收报告（开发候选，未部署）

> 本文记录开发阶段状态。2026-11-12 经用户另行批准后已正式发布，实际运行版本、发布中问题、原生依赖补齐、备份及回退证据见 [正式发布记录](production-release.md)。

## 基线、范围与复现

- 实现分支：`codex/yanlan-artifact-v11-fixes`；依赖 PR #24 `c5bc934a6d5af52b1a88d168c55df9327f3b2201`，任务书来自 PR #25 `4b76b9a`。没有使用 dev、没有合入其他旧分支。
- 开工只读确认：正式前后端仍为 `e9842384624594d33439c8353f97181ef34d20f0`；自有 Worker 为 `fe28e6d682874964936badb8be12955f5fdd7c4e`。PDF 服务 active、专用非 root 用户、ProtectHome=yes、NoNewPrivileges=yes；正式 renderer 源码 SHA-256 `7aae7137b344f91cf17bcfc2e91725cd832ff7f38554d2fa149fed214393f30d` 与 PR #24 完全一致。
- 本轮没有部署、重启、生产数据库读写、密钥操作、收费模型调用或 APK 构建；未改 Claude 版本、代理、Session Coordinator 或网络服务。
- `before-node.json`：最小无属性 `<style>p{color:red}</style>` 在原版 Node 校验与真实隔离 renderer 均通过。实际复现的误拒是 `<style type="text/css">`（Node 属性白名单）和合法 CSS 字体转义（原正则一律拒绝反斜杠）。未获取最初失败的私人源码，不能把这一结论冒充那一次报错的完整取证。
- `before-ui.json` 用原提交的两个真实挂载函数、虚构延迟 API 做局部复现：轮换假关闭 → 轮换已开 → 文件假关闭 → 文件已开。此证据是原路径的函数级浏览器复现，不是完整旧网站会话。

## 实现与边界

### PDF

- `src/artifacts/css.ts` 使用锁定版本 `css-tree@3.2.1` 的 AST、语法回退检查和解码后的标识符检查；不是先删注释再正则匹配。HTML 仍用 htmlparser2，按实际 style 元素收集样式；允许 `type="text/css"`、普通声明、中文/引号/合法转义、@page/@media、行内 style 和已有安全 SVG。
- `ops/artifacts/pdf-worker.py` 独立使用已有固定依赖 tinycss2 解析/解码 stylesheet、声明、函数和嵌套块，补齐属性白名单与复杂度校验。两侧共享同一组正负例作对等验证。
- URL（包括 `url(#id)`）、@import、@font-face、expression、危险绑定、脚本、事件属性、外部 SVG 资源仍拒绝。deny-all URL fetcher、空根目录、无网络、非 root、资源/页数/时间上限和 systemd/bwrap 限制均保留，没有修改服务配置。
- 增加静态错误分类：`pdf_invalid_source`、`pdf_invalid_css`、`pdf_render_limit`、`pdf_sandbox_required`、`pdf_render_failed`、`render_timeout`、`renderer_busy`、`pdf_renderer_unavailable`。Node 校验/渲染异常及文件工具持久化结果只记录阶段和允许列表分类，不记录源码、异常原文或路径。
- `pdf-evidence.json` 和 `safe-css-0.pdf`～`safe-css-7.pdf`：真实隔离 WeasyPrint 生成、pypdf 检查中文字、1/2 页及 PDF 红色绘制操作，验证样式确实生效。不是 mock PDF。

### 工具箱与工具描述

- 伙伴文件授权仍默认 OFF。只有已授权的四工具可以进入冻结目录；有已配置且连接/模型仍可用的检索模型时默认入箱。已有显式 true/false 选择优先，MCP、记忆、Skill 权限和文件授权 CAS 不扩大。
- 未配置、连接停用或模型不可用时，文件工具在下一次 Generation 安全直通；已有冻结生成返回明确 `search_unconfigured` / `search_unavailable`，不把配置错误伪装成“没找到”。其他工具的既有模式规则保持。
- 搜索选中 begin 时，从同一冻结且当前仍授权/同版本的目录中补齐文件工具组，最多 5 个候选。describe/execute 仍校验真实 JSON Schema、64 KiB 参数边界、版本及实际授权；不注册重复工具，不扩大底层权限。
- 连贯写作时，普通无状态 API 的当前循环保留仅含工具 ID/版本的短句柄回执，去掉候选长描述，保证 append/finalize 不必重新搜索。**后续普通轮次的因果历史仍压缩掉搜索候选**。不能靠 mock 模型在上下文之外“记住”被删除的版本。
- 新描述前 180 字符优先说明中英文用途：

| 工具 | 旧开头 | 新开头重点 |
|---|---|---|
| artifact_begin | Create a real file in this chat | 创建可下载 PDF 设计/讲义/报告/信件/小纸条、Markdown 笔记、TXT；Create/design |
| artifact_append | Append UTF-8 content | 续写正文/PDF 排版；明确安全 `<style>`、行内 style、SVG |
| artifact_finalize | Durably finalize the draft | 完成并发送真实可下载附件；Finalize/publish |
| artifact_abort | Discard an unfinished draft | 放弃未完成草稿/取消制作；保留已发布文件 |

- 九类中英文任务回归是**模拟搜索模型的契约验证**，不是实际模型语义准确率评测；没有调用真实搜索模型或宣称真实发现率。覆盖 PDF、小纸条、信、MD、TXT、CSS 讲义、英文 PDF、续写和完成发送；实际文件链只搜索一次，再用真实 Tool Runtime 持久化文件。

### 工具能力与轮次

- 删除“允许模型使用已授权工具”总开关、保存分支及其误导提示。新读取优先使用模型目录明确支持或明确不支持的契约；Claude P 使用外部运行配置的工具能力。旧 Generation 快照完全不改。
- 已知支持工具的模型不再被旧伙伴 `tools=false` 隐藏。已明确不支持的模型仍禁止；GLM/DeepSeek 发现表的 0 也可能表示未声明，不能凭此创造负能力。没有可靠元数据时保留原声明/原未知状态，**不全局强置 true**；文件创造仍要求明确支持工具。伙伴逐工具 false、关闭的记忆、未关联/停用 MCP、文件 grant OFF 仍保持。
- 普通 API：最多 49 批工具 + 第 50 次模型最终答复；最后请求保留合法工具历史/声明并发 `tool_choice:none`。若上游违反该约束仍要求执行第 50 批，则报 `tool_round_limit`，保留前 49 批结果，不伪造完成、不自动重试。
- OpenRouter、OpenAI-compatible、DeepSeek、GLM 共用响应计数语义；取消、预算检查、错误处理和文件幂等不变。内部维护仍 24 次响应，已有后台共读/唤醒仍 12 次响应；原生 Claude P 循环不改。

### 本地工具 UI

- 复用原纸张页面、permission-row、手绘 PencilSwitch 和小卡片，不新增控制台或图标库。
- 进入前并行读取伙伴 catalog/settings、rotation、文件授权，带账号 epoch、伙伴 ID、页面加载序号保护；准备好后一次提交完整视图。渲染函数只绑定动作，不再串行请求并增添假开关。
- 文件创造组授权与四个工具的黄色工具箱模式分开；读取失败显示按项重试，不把未知状态当关闭。CAS 保存失败回退，切伙伴旧请求不能覆盖新伙伴。
- `ui-evidence.json`：真实共享前端 + 真实鉴权测试后端，延迟/失败由浏览器注入；首个完整表单插入一次，首次轮换/文件状态正确，记录请求并发时间差及一致的 DOM 观测。360/390/430/1024px 截图见同目录；不是 Android 真机验收。

## 测试证据

本地文件专项 **68/68**、既有联合回归 **296/296**；最后补充的小窗口与第 13 批取消等 API 专项 **90/90**，Python 隔离/边界 **12/12**。首次实现提交 `b39e216` 的完整 CI 已通过，随后仅补充安全网格函数、边界测试和报告；最终候选必须以 [PR #26 当前 HEAD 检查](https://github.com/maocomet/yanlan/pull/26/checks) 为准，不能借用旧 PR 或旧实现的绿灯。原始分类证据见 `verification.json`、`ci-base.json`、`pdf-evidence.json`、`ui-evidence.json`。

- 完整 TypeScript、ESLint、后端构建、脚本布局检查；新单元测试和现有普通聊天/Claude Bridge/工具箱/Session/附件回归。
- 全新命名的独立测试库，仅虚构账号、消息、文件；不使用生产连接或生产数据。迁移仍为 42 条（截至 0041），V1.1 无新迁移。
- 复用迁移演练：0040→0041、重复 runner、注入事务失败回滚、真实非管理员角色 12 项权限、实际 pg_dump/pg_restore 到另一隔离库，旧记忆及新授权版本保留。
- 非沙箱启动拒绝、19 个危险 renderer 输入、超页数/过大 SVG；确定性验证 20s 超时杀子进程组、繁忙/过大请求不启动 renderer、失败分类无源码。
- 本轮没有真实模型/收费调用、手机实机、真实生产负载验证；未重签或构建 APK。共享 Android 资源/下载契约由 CI 检查，不等于新的 APK 已分发。
- 生产依赖扫描：0 high/critical；仍有 1 项既有 fast-xml-parser **low** 告警，详见扫描 JSON，不把它称为零风险。本轮不扩展无关依赖升级。

## 验收与回退

1. 打开候选截图和 `safe-css-3.pdf`、`safe-css-5.pdf`，核对中文、样式和分页。
2. 在隔离环境给一个伙伴打开文件创造；未授权伙伴不能发现/执行。配置搜索模型后，四工具默认黄色工具箱模式，可独立改直通；清空搜索模型后文件仍能直接调用。
3. 用普通 API 模拟/后续获授权的真实模型执行 begin→append→finalize，核对真实附件下载；取消、撤销/重开授权后旧草稿不得绕过版本检查。
4. 本地工具慢网进入、快速 A/B 切换、开关保存失败/重进；第一帧不显示错误关闭状态，失败有重试；其他设置不再有总开关。
5. 49 批后允许最终答复，超限仍保留结果；内部维护、唤醒及原生 Claude P 配额不随之变化。

本轮**未上线**。未来发布需要单独批准、空闲边界、按已有流程备份与验证后同时更新 Node 校验/前端及 renderer 源码，继续保留旧发布工件。没有新数据库迁移，不需要删除列、恢复旧生产数据库或改用户数据。代码回退保留所有已生成附件/草稿/授权记录；旧版对新允许的 CSS 会再度拒绝，但不能因此删除文件或绕过沙箱。

实现参考：[CSS Tree AST 解析](https://github.com/csstree/csstree/blob/master/docs/parsing.md)、[tinycss2 官方 API](https://doc.courtbouillon.org/tinycss2/latest/api_reference.html)。两者用于独立语法校验；网络与文件隔离仍由 OS 和拒绝全部资源的 fetcher 强制执行。
