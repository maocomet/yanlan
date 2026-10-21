# 普通 API 简化：修改前审计

2026-10-21。正式前端/后端/自身 Worker 实际运行 `445feba`；发布分支 `1311c3d` 仅多文档。迁移26条、服务active，磁盘约74GiB可用。核对远端分支没有新继承/分叉代码；本轮从发布分支建立 `codex/yanlan-api-history-reliability`，不覆盖dev。原有两份未跟踪域名报告不动。

## 三个问题与证据边界

1. 文件/流式：三个API Runtime的stream入口固定构造stream=true；普通API中params.stream=false只在兼容Provider外层包装有效，模型supportsStreaming元数据未参与冻结控制；成功JSON响应没有统一适配，明确HTTP400/422拒绝stream也没有受限降级。这些代码路径可用虚构HTML及模拟Provider复现。生产近期只读错误类型统计出现stream_interrupted，但没有读取私人请求/响应，不能认定每个历史失败都由此导致。计划统一同一工具循环的HTTP传输兼容：显式非流式、成功JSON转换、仅明确参数拒绝时一次非流式尝试；超时/断线/已开始流绝不重发。
2. 工具预算：budget.ts缺元数据统一8192，工具声明先计费、后由lifecycle禁用；17记忆工具+MCP+两个恢复工具容易耗尽保守预算。手动窗口还低于metadata优先级。工具权限仍从数据库读取，不能凭这条错误推断MCP开关未保存。计划移除默认恢复Schema、先确定有效工具、提供手动窗口与可解释预算；超限不偷偷删用户工具。
3. 跨对话阻塞：ui/diary/live.js全局attempt和send中的“另一个会话有发送结果待确认”直接阻塞其他conversation。后端run registry按generation、数据库active约束按conversation，并不是agent全局锁。lifecycle.run兜底只记日志，意外异常可能遗留active；Worker存在真实全局并发容量，应与conversation busy分别显示。计划持久待确认记录按conversation隔离，明确失败更新幂等身份，补兜底终态和绑定清理，不批量清除真实active任务。

## 与参考实现对比

实际只读阅读 `maocomet/rikkahub-claudep` main `e8b69c1`：GenerationLoop.kt、Message.kt、UIMessagePart.kt、ProviderMessageUtils.kt、ChatCompletionsAPI.kt、ResponseAPI.kt、DocumentAsPromptTransformer.kt。参考仓库工作分支另有用途，没有切换/修改。许可证AGPL-3.0；本轮只参考设计，独立TypeScript实现，不复制Kotlin源码。

RikkaHub将文本/文档/工具保存在有序Part，工具边界展开成原生call/result；文档在历史消息位置转文本，预算不足对齐安全边界；流式与非流式共享消息。Yanlan已有Generation links、tool_call、context_transcript、冻结附件和记忆，无需第二套历史库。现有modelToolResult预先8KiB摘要、默认恢复工具和过早文件引用增加复杂度。

保留：现有消息/选中版本/修订、Generation幂等与SSE恢复、工具执行器、冻结文件、ALWAYS初始化、RECALL因果归属、记忆版本/清空/四卡/观点保护、Claude P new/resume隔离、只读回退。
修改：完整工具结果序列化、预算与有效工具、普通附件优先内联、共享传输兼容、按会话待确认状态、生命周期异常清理、真实连接版窗口配置。
移除默认模型可见声明：read_history_result/read_attachment；内部服务与旧快照兼容读取保留。Claude P仅new重建，正常resume/fork不整段重放。

不新增数据库结构；当前26条迁移继续兼容。发布必须重新备份/恢复验证，保留445feba及其兼容只读产物。更大文件/窗口与真实Provider限制不由本地估算伪造；Responses协议不能直接拿Chat Completions文本包装冒充。

## 追加确认：Claude P 本地8192拒绝

generation-create.ts 对所有Runtime都调用resolveContextBudget，但只对provider后端读取provider_model；external/Claude P不能获得该元数据，旧capabilities通常只有tools:true，因而退回8192。工具预留超限在创建Generation/调用Worker之前抛出。并未发现Schema在该函数中连续扣除两次；问题是过小默认值、禁用工具仍进入预留，以及内部元数据被纳入工具估算。

本轮对明确的Sonnet4.5（含20250929）/4.6使用保守200000基准，并单独标为claude-model-reference；不对动态别名或1M权限作猜测，未知模型仍标记未验证并支持手动设置。标准CLI模型手动值超过已验证基准时拒绝，不伪造启用扩展窗口。正常resume/fork实际历史由CLI管理，budget快照明确标记cli-managed-existing-session；new/rebuild才发送数据库可恢复历史，保留私有旧绑定和重建原因。

官方依据：[Claude Code模型配置与上下文](https://code.claude.com/docs/en/model-config#extended-context)，包括Sonnet4.6无扩展时的200K压缩边界；[Chat Completions接口](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create)；[DeepSeek Chat Completions](https://api-docs.deepseek.com/api/create-chat-completion/)与[Responses协议](https://api-docs.deepseek.com/guides/responses_api/)。这些文档不替代实际账号可用性测试，不为通用兼容服务硬套同一工具数量上限。
