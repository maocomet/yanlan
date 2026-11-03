# 普通 API 对话结构与 Claude P 预算修复：发布报告

日期：2026-10-21。

## 版本与证据

- 开发分支：`codex/yanlan-api-history-reliability`，测试快照 `0e1d41caf7e423702979b4ddb5b5e6858d5fc7df`。
- 开发基线：发布分支 `1311c3d`，当时正式运行前端、后端、檐岚专属 Worker 均为 `445feba`。保留原记忆完整性与上下文完整性成果，不使用旧 dev 覆盖。
- 正式发布提交：`8ed37daa27bb873e78abacf2e45cec731f7f750c`。实际运行核对：前端、后端和檐岚专属 Worker 均 active，部署目录标记、后端 healthz build、Worker healthz/readyz version 全部为 `8ed37da`；正式入口 HTTP/2 200 且 HTML 含完整发布 SHA。
- CI：[39632027429（通过）](https://github.com/maocomet/yanlan/actions/runs/39632027429)，对应精确测试快照 `0e1d41c`，不是用分支名称代替测试证据。
- 审计依据：[修改前原因审计](audit.md)。历史文件报错没有读取私人 Provider 请求/回复，因此不能断言所有过去的错误均为同一原因。

## 三个问题的修复

| 问题 | 确认的代码问题 | 本轮处理 |
| --- | --- | --- |
| 文件发送后无法流式回复 | API Runtime 对 stream 与成功 JSON 响应处理不一致；缺少元数据驱动的非流式选择 | 同一工具循环支持显式非流式、成功 JSON 及真实 SSE。仅明确 HTTP 400/422 拒绝 stream 时最多降级一次；网络超时、断线、401/429/5xx、已开始的流不因此重发 |
| 工具声明/窗口超限 | 无模型元数据统一退到 8192；禁用工具可能仍计入预留；内部元数据也进入估算 | 先确定有效授权工具；按实际 function Schema 计入一次；移除默认恢复工具声明；增加自动/手动窗口及预算来源说明。没有发现预算函数确实把同一 Schema 连续扣减两次，不把猜测写成事实 |
| A 失败影响 B | 前端全局待确认发送变量；A 异步失败可清空 B 的生成状态；生命周期意外异常兜底不完整 | 待确认记录按 conversation 保存，延迟 UI 更新校验所属会话；意外异常条件化终态、资源清理与自身 Worker 绑定协调；增加生成时限（API 默认10分钟、Claude P 默认30分钟，可显式配置），保留已到达的部分正文。真实账号容量限制仍可能影响多个会话，不假装没有此限制 |

附带修复：流式合并器先取出待写批次、串行写入，避免写入等待期间的新 chunk 被清空或重复刷新。未批量清除任何正式活跃 Generation。

## 普通 API 的结构

之前：部分工具结果在进入后续上下文前先转成短摘要；文件可能过早变成引用，模型需要额外历史读取工具；统一小默认窗口导致可用输入过低。

现在：复用 Generation/message links/tool_call/context_transcript/attachment snapshot，按同一条历史读取路径重建有效版本。数据库完整历史与本次发送预算分开，不新增第二套聊天数据库。

```text
system 提示词 + 会话首次冻结的 ALWAYS（单次输入仅一份）
user 第一轮文本 + 对应冻结文件原文/受支持媒体
assistant tool_calls(call_id, name, arguments)
tool(call_id, 实际完整结果或真实失败状态)
assistant 第一轮回答
user 第二轮文本 + 本轮冻结 RECALL
assistant/tool/assistant ...
user 当前轮输入 + 当前 RECALL
```

Chat Completions 使用原生 assistant/tool 消息边界；兼容 Provider 可通过高级参数 `api_mode: "responses"` 选择原生 Responses 的 `function_call`/`function_call_output`，没有把工具结果伪装为普通文字。Responses 仅模拟协议测试，未对收费接口作实际可用性承诺，音频输入明确不支持。

- 正常工具结果在预算允许时直接重放完整内容；不重新执行历史工具。持久化原始结果不因裁剪而删除。
- 默认声明和目录移除 `read_history_result`、`read_attachment`。内部读取和显式高级 `history_recovery_tools: true` 保留；普通短对话不依赖它们。
- HTML/TXT/JSON 等受支持 UTF-8 文本验证字节数和 SHA 后内联。默认加载器兼容 256KiB，组装时按预算扩大读取，最高 2MiB；这是文本解析保护，不是上传上限。超限/非法 UTF-8/二进制保留原文件并明确标记引用或未解析，不能宣称完整读取。
- 历史引用可按冻结 SHA 找回原文，不用当前文件偷偷替换旧版本；图片及其他二进制走实际 Provider 能力，不向历史无限加入 base64。没有新增 PDF/OCR 解析器。
- 预算不足仍整轮裁剪、保留工具配对及附件所属关系，并记录脱敏截断元数据。巨大工具结果不会无限塞进窗口；需要更大真实窗口、显式高级恢复或缩小任务。

## 窗口配置与 Claude P

操作入口：伙伴 → 其他设置 → 高级参数与能力 → 上下文模式。

- 自动：可信 Provider 模型元数据优先。Claude P 明确 Sonnet 4.5（含 20250929）/4.6 使用保守 200000 基准，标记 `claude-model-reference`，不再误用 API 的 8192 默认。没有偷偷改模型 ID，也不宣称已启用可选 1M 权限。
- 手动：正整数窗口，覆盖普通 API 元数据；应填写接口真实支持的值。手动值不会扩大真实模型能力。已识别标准 Claude 模型在未验证扩展权限前拒绝超出其基准的手动值。
- 未知模型：32768 仅为明确标记未验证的保守发送预算，不是声称其真实窗口。保留输出预留、安全余量、工具声明及实际请求检查。
- 估算不是精确 tokenizer，预算快照记录来源、估算、工具数量、整轮裁剪等；不把私人正文写进诊断日志。
- Claude P 正常 resume/fork 只传当前新增内容；new/配置变化重建才发送数据库可恢复历史。旧绑定和原因保留，不删除原生 Session 文件。
- CLI 私有未持久化的历史细节无法补造；原生压缩后的实际模型可见状态仍未经真实 CLI 长期对话验证。数据库存在不代表 CLI 永远可见。

ALWAYS 会话初始化、历史 RECALL 冻结、append_epoch、version、完整修订、USER_OPINIONS 确认、四张固定资料保护保持不变；回忆 UI 仍只显示本轮新增名称并与思考链互斥。

## 代码和测试

主要文件：`src/context/{budget,history,tool-transcript,assembler,attachment-reference,truncation}.ts`、`src/chat/{generation-create,lifecycle}.ts`、`src/runtime/chat-transport.ts`、`src/runtime/openai-compatible/responses.ts`、三个 API Runtime、`src/sse/stream-writer.ts`、`src/routes/runtime-config.ts`、`src/server/app.ts`、`ui/diary/live.js`。参考 RikkaHub main `e8b69c1` 的七个指定文件，仅参考设计，独立 TypeScript 实现，不复制 AGPL Kotlin 代码，也未修改参考仓库。

阶段提交：`1c0a0e7` Runtime/协议；`2056da1` 历史/文件/预算/终态；`4eeb552` 会话发送隔离与窗口 UI；`b96dc7e` CI/审计；`06fef26` 部分回复与流合并；`0e352d4` 延迟失败隔离；`3c855a6` 合法请求协议测试；`0e1d41c` 自动窗口选择一致性。

发布门槛 CI 实际执行：

- TypeScript、ESLint、后端构建：通过；独立构建候选的 `npm run build:scripts` 通过。
- 第一组上下文/生命周期/Worker：22 个文件、186 项通过。
- 第二组记忆/权限/附件/聊天：11 个文件、119 项通过。
- 第三组 Runtime/协议/MCP/脱敏：21 个文件、216 项通过。
- 合计 Vitest 54 个文件、521 项通过；Node 前端基础测试 11 项通过。
- 真实 Chromium 浏览器：诊断页专项与资源导航回归通过；连接版聊天/伙伴主套件 163 项通过，无浏览器异常。

可复现命令与测试名单保存在 `.github/workflows/context-integrity.yml`；数据库环境必须指向显式隔离测试库，不能拿名称带 test 的正式库冒充隔离库。此前 CI 的旧窗口、默认恢复工具及无 messages 的协议夹具已按新行为更新，保留明确手动小窗口超限和权限拒绝断言。没有删除重要安全校验来让测试变绿。

所有数据库测试使用隔离库和虚构资料。覆盖五轮 ALWAYS/RECALL、完整大工具结果、三版 HTML、stream 拒绝后非流式、工具关闭再开启、Schema 超限再恢复、手动窗口、A 失败 B 独立、部分流超时、SSE 恢复、停止、retry/编辑、CLI new/resume/fork/rebuild、权限隔离。浏览器覆盖移动端和多尺寸、配置保存、断网恢复、思考/回忆切换。没有执行真实收费模型调用；真实模型工具执行和长会话压缩须手机验收，不能等同于模拟测试已验证。

## 数据、备份与回退

正式执行了两轮成功的一致性备份及隔离库实际恢复：合并前一次、正式切换前再次执行。完整表/序列指纹一致、约束有效、127 个附件/头像/专属持久文件恢复校验通过。首次额外校验因 Session 绑定表主键误写为 id 而停止，脚本自动恢复旧服务；修正为 conversation_id 并在隔离库验证后，重新完整备份恢复通过，未跳过失败校验。

上线后 7 项零费用烟雾检查通过：实际部署纯预算函数对两个精确 Claude 模型及30份虚构工具 Schema 使用200000；极小手动预算在创建 Generation 前拒绝；前端鉴权代理与配置保存读取；默认历史工具不声明；虚构会话与历史消息读取；真实 multipart HTML 上传和鉴权下载；附件绑定消息。未创建 Generation、未调用任何模型。临时设备会话已撤销，保留一位明确标记“虚构发布验收（无模型调用）”的测试伙伴、对话和小 HTML，不碰真实资料。

对照最终生产备份，既有 message/message_revision/managed_memory/memory_append_v03/memory_revision_v03/memory_mutation_v03/tool_call/cc_session_binding 的旧行哈希不变，原生 Session JSONL 全部保留且字节未变。其他受保护服务的 PID、状态和目录未变，共享 current 链接未改。验证凭证、备份和运维脚本保存在 root 私有目录，没有写入报告的私人数据。

本轮没有新增数据库迁移，仍为 26 条；既有 0020—0025 完整保留，没有删除列、覆盖真实记忆、恢复旧数据库到正式库或清空聊天。

回退采用独立保留的 `445feba` 兼容只读产物，继续识别 append_epoch/version/历史保护。隔离测试使用真实旧产物，验证升级→只读→再次升级，新追加与聊天保留、清空前追加不进入当前读取、历史仍可查看、所有写入被拒绝。不是回到不认识新字段的早期旧代码。

已授权运维可在 root 私有受控发布目录执行 `release.py rollback`：停止檐岚自己的生成 Worker/后端，切兼容只读后端与旧前端，保留原数据库；不得调用其他 Claude 单元或恢复旧 dump。修复原因后以 `release.py resume` 恢复本次不可变构建。执行前确认无活动生成；出现登录/生成广泛失败、工具重复执行、记忆覆盖或串台、附件/数据库严重错误应先停止相关写入，保护新增数据，再降级。

生产切换的健康检查、隔离恢复和回退语义分别验证，不把隔离演练说成真实模型验收。备份保存在 root 私有目录，没有上传 Git；同机备份不能替代异地灾备。

## 手机人工验收

1. 打开正式入口 `https://miao.maomao.im/`，重新打开 PWA/刷新；确认拿到本次资源版本。无需清空浏览器数据或聊天。
2. 普通 API 新建虚构对话，发送小 HTML/TXT；连续三轮要求修改不同部分，检查仍掌握原文。再测试不支持媒体理解的模型是否准确显示降级，不把上传成功等同于识图成功。
3. 开关当前伙伴 MCP/工具后继续聊天；未超过真实限额时能正常创建 Generation，超限时明确解释且调整后可恢复。
4. 在伙伴其他设置查看自动/手动窗口并保存；普通 API 填写真实支持值；Claude P 用自动，确认不再出现错误 8192 拒绝。
5. A 对话失败后切 B 发送并停止，确认互不影响；正常停止、刷新、网络恢复不重复发送。
6. 查看连续三轮“回忆”，首次可显示初始化名称，后续只显示本轮新增名称；与真实公开思考切换，不出现伪造内容。
7. Claude P 原聊天继续发送；必要配置变化可建立新 Session，但窗口中的可恢复历史应继续有效。检查正常后续 resume、工具结果与附件，无重复执行历史工具。
8. 上述真实模型测试由用户自行控制费用。上线烟雾测试仅验证无费用的基础服务，不能替代此项。

## 已知限制与范围

不保证任意兼容 Provider 都支持每种媒体、Responses 或工具组合；未知窗口仍需可信配置；上游非流式只能整段返回，不能凭前端动画伪造逐 token 输出。未修改 DNS、Cloudflare、SSH、防火墙、GOST、Xray、独立 Claude P Gateway/Worker 或 Android，没有清理旧版本、分支或真实资料。
