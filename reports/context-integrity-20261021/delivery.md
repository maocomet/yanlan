# 多轮上下文完整性与会话记忆：开发交付

日期：2026-10-21。范围：独立开发与隔离测试；**未上线、未合并、未执行生产迁移**。

## 基线及实现阶段

起点为 `codex/yanlan-memory-integrity-recall` 的 `bb40ee5`。开始时只读核对27个远端分支的提交关系，其他已知分支均是此基线祖先，默认 `dev` 落后323次提交。因此建立 `codex/yanlan-conversation-context-integrity`，保留前轮记忆完整性及真实连接版 `ui/diary`。没有修改静态原型、参考仓库、Android工程、签名或生产服务。两份预先存在的未跟踪域名报告未改动。

| 阶段 | 提交 | 主要实现 |
|---|---|---|
| 1 | `fa02870` | 事务内首次初始化ALWAYS；冻结实际上下文；历史RECALL恢复；公开快照继续脱敏 |
| 2 | `f14aa65` | 工具完整结果与模型实际结果分别保存；按事件顺序冻结工具上下文；只读历史结果工具 |
| 3 | `4f25373` | 附件原文/引用、UTF-8分页读取；模型窗口预算；整轮裁剪 |
| 4 | `0415067` | Claude P重建转发工具历史；正常resume/fork只追加本轮；CLI原生工具只观察不重执行；压缩可见性标记 |
| 回归 | `8f65fe0` | 流式文字与工具事件顺序、迁移重放、编辑后召回和失败回滚测试 |
| 5 | `c124883` | 私有回忆接口及真实聊天面板仅显示本轮新增记忆名称/分类 |
| 边界收尾 | `bcca1da` | retry结果冻结并进入后续历史、中断Trigger继承、档案分页、实际输出上限和截断空状态 |
| 文档/CI快照 | `4843d29` | 本轮代码冻结与独立后端/网页CI；不匹配Android工作流 |

后续收尾提交见本分支历史；测试、截图、CI与本报告同属本轮。代码审计原始结论见 [audit.md](audit.md)。

## 数据库完整历史与模型有效输入

数据库仍保留原Message/Revision、Generation、选择版本、附件快照、工具完整结果与记忆快照；上下文预算只影响某次请求。没有建立第二套聊天历史表，也没有删除旧消息、记忆或历史版本。

过去普通下一轮大致只有：

```text
system + 今天重新读取的ALWAYS
user1（冻结附件） → assistant1
user2 + 本轮RECALL → assistant2
user3 + 本轮RECALL
```

问题包括：ALWAYS随数据库变化、旧RECALL丢失、工具结果不在普通历史、极短窗口可能留下孤立回复。

本轮虚构集成测试实际捕获的第三轮OpenAI格式请求：

```text
system: 伙伴提示词 + 会话首轮冻结的ALWAYS-v1（仅一份）
user: 第一轮文本、原附件/明确的不可变附件引用
assistant: 第一轮实际tool_calls
 tool: 第一轮实际结果（大结果为标明截断的摘要+只读引用）
assistant: 第一轮最终回复
user: 第二轮文本 + 第二轮冻结RECALL-A-v1 + 生成/时间/版本来源
assistant: 第二轮实际回复
user: 第三轮文本（本轮无召回，不再追加ALWAYS或旧RECALL）
```

第二轮之后把数据库A改成v2，第三、四轮历史仍是v1；第五轮再次真实触发可同时包含历史v1与本轮v2，并保留各自来源。这里是协议结构示意，全部测试内容均为虚构；没有使用私人聊天举例。

## ALWAYS及RECALL

- 空白会话的 `memory_initialization` 保持NULL。创建真正Generation时锁conversation，在同一事务内读取首轮ALWAYS、写唯一初始化及Generation；失败整体回滚，执行器在提交之后启动。
- 后续不再查询/初始化当前ALWAYS，复用首次完整冻结内容。普通无状态API每次重发上下文时只包含同一份初始化；这不是每轮新增记忆。
- 已有旧会话优先采用最早Generation保存的初始化。若旧记录没有相关内容，不能用今天的记忆补造过去；保留空/旧格式限制。Claude P父会话分叉在同伙伴、有效父会话前提下继承初始化。
- 每轮RECALL最终实际注入的片段与Generation冻结。HistoryBuilder将其归回对应Trigger，不从当前记忆重新查询旧轮。
- retry继续用原冻结上下文；最后一条用户消息编辑重生成会重建Trigger与召回，并排除废弃版本。已有选择版本、修订审计、幂等和单active约束保留。
- ALWAYS/RECALL核心模板和用户Skill未修改。来源标记是请求审计元数据，不增加记忆行为指令。

## 工具历史与只读取回

`tool_call.result`保留完整脱敏结果；新增 `model_result`保存当时反馈给普通API模型的字符串。大结果不会只留下摘要：摘要包含工具调用ID、原结果哈希及 `read_history_result` 引用。工具运行参数、状态、错误和原有时间字段继续保存。retry在创建事务中额外冻结私有retry_tool_context，终态并入工具历史；避免重试本身没有新增调用时，祖先结果在下一轮消失。这个私有字段同样从公开DTO移除。未编辑的中断Trigger再被选择时保留原冻结RECALL/实际工具结果；编辑重建则拒绝继承旧内容。

终态事务把实际文字/工具事件冻结为 `generation.context_transcript`。轮内先后文本、并行调用、实际完成顺序都可恢复。文字合并器在工具事件前flush，避免缓冲的早期文字落在工具后。SSE保留窗口清理不会删除新冻结的上下文。

`read_history_result`只读同伙伴、同会话、当前时间之前的既有调用；支持分页列出引用与按Unicode字符读取结果片段，明确这是历史数据。它不会执行原工具。跨会话读取被拒绝，现有助手工具授权在执行端继续生效。

旧记录若没有完整事件序列，只能依据已有call_seq与状态恢复，并向模型标明原事件顺序不可验证；不能声称精确还原中间文字及并发顺序。没有落库的历史CLI原生结果无法凭空找回。取消/部分完成显示相应状态，不伪造成功。

新增两个只读档案工具 `read_history_result`、`read_attachment`，不改动既有17个记忆/社交工具的名称和数量，不通过历史重建执行任何写入。

## 附件与上下文预算

- 小型可解码文本继续完整冻结；测试覆盖HTML v1上传、v2上传、第三轮继续处理时两个原版本仍可用。
- 纯文本自动内联阈值仍为256KiB。超过阈值、非法UTF-8或二进制控制字符会产生明确“未完整加载”引用，绝不把文件名/占位符称为读过全文。
- 预算足够保留全部派生文本；不足时发送文件ID、原Generation、哈希和只读读取工具引用，原文保留在旧冻结派生文本/受控原文件中。截断不删除附件。
- `read_attachment`校验当前调用所属会话/伙伴及原冻结链接，优先读冻结派生文本；读取原文件时验证哈希/长度并严格分页解码UTF-8。64KiB跨缓冲中文及非法末尾UTF-8有测试。验证标明只到返回片段，不能称整文件已解析。
- 二进制没有派生文本时明确不支持文字读取；图片继续走已验证的Provider能力，不把base64拼入历史文字。用户主动删除且无冻结派生文本的原文件无法恢复。
- 模型记录的context_length优先，其次显式context_window_tokens；未知窗口保留8192保守降级并标明来源。扣除输出、工具声明、安全和诊断说明预留。未显式配置API输出上限时，发送与预留相同的max_tokens，避免只在本地假设上限。
- 仍是启发式估算，**不是官方tokenizer**；图片/音频等也只能保守估计，不能保证每家Provider绝不拒绝窗口。配置不合理时本地拒绝，不悄悄抬高默认窗口。
- 历史按完整因果轮裁剪，不留失去用户/工具原因的孤立回复。冻结结构化保留轮数、丢弃轮数、引用附件数及预算来源；遗漏内容有明确标记和只读取回入口。当前受保护输入或完整ALWAYS都装不下时明确拒绝创建。
- 工具循环后续请求继续检查同一冻结预算；超过时中止而不是偷偷重复工具或假装包含全部内容。完整结果仍在库中。

## Claude P边界

External协议新增只读观察与压缩标记，保留原tool.call执行路径：

| 场景 | 行为与验证级别 |
|---|---|
| new / CLI Session重建 | 转发服务端已冻结历史，包含有来源的工具调用与结果；模拟协议验证 |
| 正常resume | Worker仅选本轮Trigger/新RECALL，旧工具与初始化不作为新用户消息重放；模拟Worker验证 |
| fork | 原生Session继承旧上下文，本轮只追加Trigger；逻辑初始化继承有效父会话；无收费真CLI验证 |
| 原生CLI工具 | 观察公开assistant.tool_use/user.tool_result，落私有调用历史，不调用ToolExecutor；重复事件去重 |
| Yanlan MCP Bridge | 已经由主后端保存，排除其外层CLI包装，避免重复记录/执行 |
| compact_boundary | 仅保存“compacted-unverified”可见性元数据，不读取压缩私有内容，不声称所有旧内容仍可见 |
| 停止、retry、网络恢复 | 沿用原Session身份/权限/终态和Last-Event-ID链路；相关自动化回归，不改生产Worker |

初始化放在同一固定system prompt中；CLI恢复时仍按原适配方式传该固定系统配置，而不是额外追加一条ALWAYS用户消息。**本轮未运行真实收费CLI；不能证明其压缩后实际保留了哪段历史**，也不能从服务端数据库存在记录推断模型仍能看到。

官方会话约束参考：[Claude Code会话文档](https://code.claude.com/docs/en/agent-sdk/sessions)、[CLI参数文档](https://code.claude.com/docs/en/cli-reference)。实现验证依靠本仓库模拟CLI/Worker测试；不将官方文档替代真实环境验收。

## 回忆接口与界面

继续使用受设备会话鉴权、账号归属与conversation/agent/generation校验的只读详情接口：

```text
GET /api/v1/conversations/:conversation_id/generations/:generation_id/memory-snapshot
Cache-Control: private, no-store
```

仅按点击请求，item只返回policy、冻结title、section。首轮显示初始化ALWAYS和本轮RECALL；后续只列本轮新注入RECALL，无新增显示“该轮没有新增召回”。不返回正文、匹配词、私有ID、JSON原文或当前数据库内容；截断、旧格式、未启用、断网各有真实状态。

公开runtime_snapshot继续隐藏记忆正文、系统附加记忆及私有context_messages。详情数据不进入诊断导出、持久浏览器存储或共享缓存；登出清理。旧Android缓存桥不支持此安全路径时继续提示使用网页，未修改APK。

共用现有思考折叠区，互斥展开、默认生成中思考、用户切换后不被新token抢回、键盘/aria-expanded、减少动画和滚动行为均沿用并测试。手机截图：[recall-phone.png](recall-phone.png)；画面与模型输出均是虚构测试。

## 主要实现文件

| 模块 | 文件 |
|---|---|
| 创建、初始化、重试与终态冻结 | src/chat/generation-create.ts、lifecycle.ts、retry.ts、types.ts；src/repository/generation.ts、tool-call.ts |
| 因果历史与预算 | src/context/history.ts、assembler.ts、truncation.ts、budget.ts、wire-budget.ts、memory-reference.ts |
| 工具结果档案 | src/context/tool-transcript.ts、retry-tools.ts、history-tools.ts |
| 附件原文/读取 | src/context/attachment-reference.ts、attachment-reader.ts、attachment-parts.ts；src/attachment/plain-text.ts、storage.ts |
| 运行时与CLI | src/runtime/openrouter/runtime.ts、deepseek/runtime.ts、glm/runtime.ts、tool-loop.ts、types.ts；src/external/adapter.ts、protocol.ts；src/cc-worker/server.ts |
| 记忆与私有详情 | src/managed-memory/service.ts、snapshot-route.ts；src/memory-recall/types.ts；src/routes/generation.ts；src/server/app.ts |
| 真实聊天UI | ui/diary/recall-panels.js、browser.test.mjs |
| 数据库 | src/db/schema/index.ts、drizzle/0024*、0025*、meta/_journal.json |
| 新增专项测试 | tests/context-continuity.db.test.ts、context-migrations.db.test.ts、context-runtime-boundaries.test.ts、context-budget.test.ts、attachment-page.test.ts、tool-transcript.test.ts、interrupted-context.test.ts |

完整差异可执行 `git diff bb40ee5..4843d29 --stat`；每阶段保留独立提交。

## 数据迁移与兼容回滚

仅新增：

1. `0024_conversation_memory_initialization.sql`：conversation.memory_initialization JSONB。
2. `0025_context_tool_transcripts.sql`：generation.context_transcript JSONB及tool_call.model_result TEXT。

全部使用ADD COLUMN IF NOT EXISTS，不回填真实数据。隔离新库已按原迁移链执行到0025；专项测试在独立schema上反复执行两次，验证旧内容保持原字节、初始新列NULL。原0020—0023及观点/版本/清空保护继续回归。

开发回滚可切回 `bb40ee5`，保留新增列及所有数据，不执行DROP。旧代码不理解新的会话初始化和工具档案语义，回退意味着这些修复停止生效，**不能作为保证相同行为的无损运行方案**。正式部署如获批准，应先备份并验证恢复，在独立环境完成升级/回退演练；不要直接在正式库逆向删列。Worker/后端增量协议应配套部署，旧适配器不能完整记录新增观察事件。

## 测试、CI及验收状态

测试过程只连接本轮自行创建的临时PostgreSQL集群，禁用TCP，仅用私有Unix Socket；测试账号、记忆、人物、文件及模型结果均为虚构。未读取生产连接配置或真实用户数据，没有付费模型调用。

已完成的本地检查：

| 检查 | 结果 |
|---|---|
| TypeScript、ESLint、Backend构建 | 通过 |
| 干净临时副本build:scripts、脚本入口、release-layout | 通过；v0.1 Git fixture在仓库另行校验一致 |
| retry/多轮/编辑/附件连续处理/中断历史专项 | 5文件47项通过 |
| 最新回忆隐私、迁移重放、预算、UTF-8、工具顺序专项 | 7文件18项通过 |
| 记忆/上传/删除/权限/最后一轮编辑集成回归 | 11文件119项通过 |
| 工具声明/记忆模板/MCP/Provider/脱敏等单元回归 | 14文件130项通过 |
| 前端上传代理和诊断基础测试 | 11项通过 |
| 手机尺寸Chromium完整聊天UI | 157项通过、浏览器错误0；包括思考/回忆切换、恢复、隐私及滚动 |
| 诊断浏览器与资源导航浏览器回归 | 通过、浏览器错误0 |

上表分组有重叠，不能相加冒充独立测试总数；调试过程中失败的测试已据实修复（包括严格工具声明快照更新、测试虚构数据遵循字段上限/非空约束、SSE实际事件名称与工具顺序），没有删除重要校验。最终CI以冻结代码为准：

[独立分支](https://github.com/maocomet/yanlan/tree/codex/yanlan-conversation-context-integrity) · [CI代码快照4843d29](https://github.com/maocomet/yanlan/actions/runs/39555256713)

**CI最终结果：成功。** 代码快照 `4843d29ae0611840efc09f7c6d4dd0ac61a350b8`，44个Vitest文件共425项通过（176上下文/运行时 +119集成 +130单元），另有11项Node前端基础测试、157项完整浏览器检查及诊断/导航浏览器专项通过。Android构建、正式迁移与部署均未触发。后续报告补录提交只改本文档，不改变该测试快照的代码。

本轮临时PostgreSQL已在本地测试结束后正常关闭，并复查私有Socket不再接受连接；仅保留本轮虚构测试库文件便于审计，没有停止已有服务。可重复执行本分支 `.github/workflows/context-integrity.yml`，其PostgreSQL为CI临时服务，独立分支只触发后端/网页测试；Android工作流仅匹配Android分支或手动触发。

本地标准检查：

```sh
npm run typecheck
npm run lint
npm run build
# 仅给已新建、明确属于本轮的隔离测试库设置TEST_DATABASE_NAME和TEST_DATABASE_URL
npx vitest run tests/context-continuity.db.test.ts tests/context-migrations.db.test.ts \
  tests/context-budget.test.ts tests/context-runtime-boundaries.test.ts \
  tests/tool-transcript.test.ts tests/attachment-page.test.ts --maxWorkers=1
node ui/diary/browser.test.mjs
```

原工作目录部分旧dist/src文件属于其他UID，`build:scripts`原位写出遇到EACCES；没有chmod/sudo/删除旧产物。复制源码到本轮干净临时目录后，完整脚本编译、入口校验和release-layout校验通过；仓库内另行完成v0.1 Git基线字节一致性校验。正式构建应使用干净checkout。

手机人工验收建议（本分支**未部署手机入口**，应在另行授权的隔离验收环境执行）：

1. 新会话首次发送，查看回忆中的初始化标题；修改固定资料，旧会话第二轮不变化，新会话读取新值。
2. 第二轮关键词触发一条虚构记忆；修改此记忆，第三/四轮检查模拟Provider捕获的旧快照仍有效，第五轮新召回版本另有来源。
3. 连续工具调用、失败与停止；后续只读取旧结果，不增加原工具执行次数；超过20条可分页定位。
4. 上传HTML v1、修改v2、第三轮继续，分别验证冻结原文；大文件明确显示引用并可分段读取，非法UTF-8不冒充已读。
5. 编辑最后一条用户消息再生成，确认旧触发记忆和废弃回复不进入后续上下文；同内容retry保持原冻结值。
6. 点击回忆仅见本轮名称；思考↔回忆连续切换、触摸/键盘、收起/展开、刷新、断网恢复、减少动画、长文本滚动均检查。
7. 对CLI new/resume/fork、压缩后实际模型可见性做独立真机/真实接口验收。此项须未来允许相关模型使用后进行，本轮不能宣称通过。

## 尚存限制及下一步

- 旧SSE事件或旧CLI工具结果从未保存的内容不能完整还原；旧顺序会标注不确定，不回填假记录。
- 原生CLI压缩后的实际记忆可见性未真实验证；新建/恢复/分叉/压缩边界目前为模拟测试。
- 预算是启发式，Provider真实分词、多模态收费和窗口拒绝仍需将来独立验证；未知模型保持保守预算。
- 当前做整轮裁剪与只读原文取回，没有新增自动摘要模型、向量库或自动收费恢复。
- 大型二进制须已有派生文本或Provider原生能力；不新增OCR/PDF转换器或Claude P原生图片输入。
- 本轮未生成新APK、未部署生产/旧手机预览、未变更DNS/Cloudflare/防火墙、未重启VPS服务。下一步是用户审阅后决定独立手机验收部署；正式上线与正式迁移仍待明确授权。
