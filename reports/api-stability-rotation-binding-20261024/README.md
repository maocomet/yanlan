# 第一轮普通API稳定性与轮换绑定修复

基线：正式运行 `ef386fc7e0efcd89769073ef5c1730ffeb83ab44`，开发基线包含其报告提交`2be3809`；独立分支`codex/yanlan-api-stability-rotation-binding-v1`。自有Worker仍为`8ed37daa27bb873e78abacf2e45cec731f7f750c`；初始健康HTTP200，28条迁移，无活跃聊天/维护任务。未使用旧dev，没有删除原有未跟踪审计文件。

## 原因与最小实现

### 1. 本地输出预留误变成请求硬上限

`resolveContextBudget`仍保留默认2048本地输出预留及可靠窗口/手动窗口/32768未知回退、10%安全余量、工具声明与输入检查，**没有新增预算管理系统，也未增大普通API未知窗口**。

原OpenRouter（含通用兼容）、DeepSeek、GLM三个Runtime会把`req.outputTokenReserve`写成`max_tokens`，导致未配置时也可能强制2048。现在普通聊天不从本地预留生成请求输出上限，Provider使用其默认策略；显式配置保留，DeepSeek/GLM映射到原生`max_tokens`，通用Chat Completions保留`max_completion_tokens`，Responses转换成`max_output_tokens`，null视为未配置，多个旧别名按与本地预留一致的优先级归一化。

当前三个标准协议允许省略，未知兼容服务如要求上限仍须显式配置；不假定所有供应商都能接受省略，不自动试探或扩大上限。后台维护仍使用原独立显式输出策略及24轮，Claude P规则不改。

参考官方 **rikkahub/rikkahub** `master`核实时SHA `fa5d5f3f6fc10033111bf4d0803bf42031f60ca4`：Assistant.maxTokens为空、工厂传递用户选项、两个OpenAI协议按需发对应参数。只借鉴原则，未复制AGPL Kotlin实现：

- [Assistant](https://github.com/rikkahub/rikkahub/blob/fa5d5f3f6fc10033111bf4d0803bf42031f60ca4/app/src/main/java/me/rerere/rikkahub/data/model/Assistant.kt)
- [ChatRequestFactory](https://github.com/rikkahub/rikkahub/blob/fa5d5f3f6fc10033111bf4d0803bf42031f60ca4/app/src/main/java/me/rerere/rikkahub/data/ai/ChatRequestFactory.kt)
- [ChatCompletionsAPI](https://github.com/rikkahub/rikkahub/blob/fa5d5f3f6fc10033111bf4d0803bf42031f60ca4/ai/src/main/java/me/rerere/ai/provider/providers/openai/ChatCompletionsAPI.kt)、[ResponseAPI](https://github.com/rikkahub/rikkahub/blob/fa5d5f3f6fc10033111bf4d0803bf42031f60ca4/ai/src/main/java/me/rerere/ai/provider/providers/openai/ResponseAPI.kt)
- [DeepSeek契约](https://api-docs.deepseek.com/api/create-chat-completion/)、[GLM契约](https://docs.z.ai/api-reference/llm/chat-completion)用于确认标准接口可省略输出上限。本轮不声称真实账号的默认额度/最大窗口已验证。

### 2. 空回复、截断、连接断开混淆

此前正常结束路径不论是否只有思考都会completed，JSON兼容转换还会在缺少finish_reason时补成stop。

本轮新增三个稳定错误码：`model_output_exhausted`（真实length/max_tokens）、`empty_response`（无正文且未执行工具）、`tool_round_limit`（第12轮仍请求工具）。缺失finish_reason保持null/未知，不根据2048用量或reasoning比例猜测length；只有显式完成标记或真实finish_reason才接受流结束，无标记EOF为stream_interrupted。正常工具闭环即使没有普通正文也不误判空回复。

在可观测的流结束、空回复、截断、工具上限和流读取失败事件中新增脱敏`completion_diagnostics`，只含已归一化结束原因、实际请求上限/本地预留、输出/思考用量、正文/思考字符数、模型轮次、已执行工具数量及传输完成标记。失败用量在Generation终态CAS同事务保存；部分正文、公开思考、工具事件与结果保留。普通API单个公开思考大chunk拆为有界事件，不再仅保留前32768字符。网络、Provider错误、用户取消仍分别走原错误/取消路径，不自动重开收费生成。

Responses原生明确`incomplete_details.reason=max_output_tokens`转换为截断结束并保留内容/用量；其他失败仍是错误。诊断中心实时及刷新补查均可看到这些安全字段，不包含正文、思考文本、工具参数或凭据。

### 3. 普通工具限制

`MAX_TOOL_ROUNDS`从5改为12，沿用当前计数语义：最多12次模型响应，最多执行前11批工具。第12次仍请求工具时明确失败，不执行第12批、不假装任务完成，前11批实际结果保存在原持久化链路，可供既有历史/重试机制使用。MCP授权、超时、取消、输入预算与幂等链路不变；不自动执行未完成的第12批。

### 4. 为什么名称一直是“新的一页”

真实聊天的重命名写入`user_preferences.data.diary_v1.conversations[cid].title`，原始`conversation.title`保持创建值；轮换原先只读原始字段。只读数量核对确认线上有4个这类不一致，未输出真实标题。

新增一个无缓存的`conversationTitles`读取函数，聊天列表API、轮换选择器、保存后绑定摘要及新任务名称快照都优先读取**当前用户已有的偏好标题**，再回退原字段。沿用原重命名写入位置，不做双写、不覆盖旧自定义标题、不改数据库结构；旧任务冻结标题不改写。所有绑定和查询始终使用ID，允许同名对话。

### 5. 为什么切换后“无新增聊天”

只读查看最近4次对应手动任务：均指向同一个已保存对话、binding_revision=2，previous_boundary=45、upper_user_seq=45、冻结来源0；Epoch归属与该对话一致。没有发现这些任务成功切到新ID，也没有发现服务端把A的边界复制给B。记录不能还原当时手机全部操作，因此不把用户是否点击保存当作既定事实。

可复现的前端缺陷：选择器改变不等于已保存，但原按钮仍可直接根据旧data.config运行，缺少未保存提示。现在：

- 任一绑定/Skill/提示词草稿未保存，显示提示并阻止手动运行；保存失败仍保留草稿、旧绑定及禁用状态。
- 成功保存后显示服务端的真实名称及不可变ID尾码；运行前再次读取服务器，弹窗使用服务端绑定。
- POST携带`expected_conversation_id`与`expected_binding_revision`，服务端在现有actor事务锁内原子比较，变化时409，不创建错误目标任务；旧客户端无预期字段仍兼容原协议。
- 原enqueue已按目标ID读取其自身Epoch与上界；freeze/整理/轮换核心流程不重构。隔离测试验证B的来源与Epoch，A不变；未生成的用户输入明确失败，不伪装为无新增。

## 修改文件与兼容性

- 输出/完成：三个`src/runtime/*/runtime.ts`、`chat-transport.ts`、`openai-compatible/responses.ts`、`runtime/types.ts`、新`completion-diagnostics.ts`、`tools/types.ts`。
- 持久化/报错：`chat/lifecycle.ts`、`events/types.ts`、`errors/codes.ts`、`errors/envelope.ts`、`server/diagnostic-errors.ts`，`ui/diary/diagnostics.js`及`live.js`事件绑定。
- 绑定/标题：新`chat/conversation-title.ts`、`routes/conversation.ts`、`rotation/service.ts`、`rotation/routes.ts`、`ui/diary/rotation.js`。
- 测试：`tests/api-stability.test.ts`、`rotation.db.test.ts`、`tests/browser/rotation.browser.mjs`、`tool-loop.test.ts`及专项CI清单。

无需数据库迁移（仍0000～0027），新字段为现有事件JSON的兼容加法。没有改Skill安装/分页、ALWAYS/RECALL、湖泊审核、维护提示词、维护24轮、Claude P Session规则或网络配置。不存在新缓存/新模型注册表/新统一预算系统。

## 测试、发布与限制

本地：API协议与故障专项63项，含GLM-5.3-FlashX模拟推理耗尽、未配置/显式/别名/null、实际长度结束、未知结束、工具-only、12/11轮、断网、主动停止、超长公开思考；Responses与非流式兼容测试另10项。真实隔离PostgreSQL专项验证标题、B首次/已有Epoch、同名、过期绑定409、旧排队任务取消、运行时不允许切换、无Generation来源拒绝，以及错误用量/结果/诊断的持久化。真实手机尺寸浏览器25项通过，覆盖真实重命名、刷新、未保存与保存失败、确认ID、B实际轮换及320/390/768窄屏，无真实用户测试资料。

最终验证：

- [CI 40051926796](https://github.com/maocomet/yanlan/actions/runs/40051926796) **全部步骤成功**，精确源码SHA **`8fd1acab7f9a780ac9c260079c5ee2208e908c0a`**。
- Vitest **33文件、440测试全部通过**，无跳过作为通过依据。含普通API专项63项、轮换36项、真实数据库升级/回退/角色权限、记忆/Skill/Claude P/MCP/附件/停止重试及跨轮历史回归。
- TypeScript、Lint、后端与运维脚本构建、发布布局、空库/旧库迁移及重复迁移验证通过。
- 真实隔离后端/PostgreSQL/浏览器：轮换及绑定25项，Skill15项；原有聊天165项、诊断23项，开屏回归通过。
- 诊断/缓存Node测试12项通过；Android仅静态资源与JS桥接检查（8项Node、2项Python），没有触发APK构建或签名。
- 普通API没有真实付费Provider或手机真机测试；自动化通过不等于真实模型行为通过。连接未建立或上游没有提供的结束/用量字段保持未知，不从用量比例猜测原因。

发布前复查真实生产SHA与空闲任务，使用既有一致性备份+隔离库实际恢复比对+同Schema兼容只读降级产物。不得覆盖上线后的数据库记录。旧构建与配置保留；严重故障采用当前Schema兼容只读入口暂停写入，解决后恢复，不退回误读旧append的原始旧代码。

手机验收：刷新正式入口；无显式输出上限的普通API聊天观察正文与工具；显式低上限的失败需明确说明且不自动重试；将A改名“蓝莓灯塔”并重新进入轮换页；选B未保存应禁止运行；保存后核对ID尾码并手动确认，检查新记录与B周期；A聊天和Epoch应保留。真实模型默认输出及复杂任务是否遵循指令仍由用户验收，模拟通过不等于真实Provider通过。

## 正式部署与回退回执

- **真实前端、后端运行SHA：`8fd1acab7f9a780ac9c260079c5ee2208e908c0a`**；systemd实际工作目录、后端health build及正式HTML内精确资源SHA三方核对成功。
- 代码提交：`b450798`主体五项修复；`f9fe9b9`保留无自定义标题时API原null语义；`8fd1aca`补齐上游明确network_error/窗口不足/过滤及max_tokens终态分类。均在独立分支，未覆盖dev、改Tag或重写历史。
- 发布锁内核对：普通活跃Generation、原生绑定、所有queued/waiting/running/retry_wait整理任务及自有Worker活跃运行均为0；没有强停用户生成。
- 一致性备份已在隔离库实际恢复：全部表与序列指纹相同、约束有效；**460个持久文件哈希一致**。包含必要附件、头像、原生Session持久目录、旧构建和配置，保存在root私有位置，未提交Git；没有异地副本，不声称异地灾备。
- 生产Schema保持28条至0027，**无新迁移、无生产数据库恢复覆盖、无清空或用户数据修复写入**。实际应用角色对原5张轮换表零行读写权限验证通过；对本轮新增的偏好标题与generation_event诊断SQL以实际应用Unix身份执行只读零行检查，也通过，不需要新增GRANT。
- 自有Worker代码保持`8ed37daa27bb873e78abacf2e45cec731f7f750c`，随后端依赖空闲重启。独立Claude Gateway/Worker、GOST、备用Xray与Tunnel状态/PID比对不变；共享current指针不变。未修改DNS、代理、SSH、防火墙、网络入口或其他项目。
- 正式[miao.maomao.im](https://miao.maomao.im/)与health HTTP200，HTML含新SHA；`rotation.js`确认含未保存拦截及绑定版本字段；未登录Skill/轮换/诊断接口均401。后端/Worker health与readiness通过。没有用真实账号聊天/记忆或收费模型做发布烟雾测试。
- 旧版本、备份和当前Schema兼容只读降级产物均保留。隔离测试覆盖升级→只读→再次升级；私有运维手册保存本发布专用rollback/resume命令。严重故障在安全边界暂停写入、切兼容只读，不用旧数据库覆盖上线后新增记录，也不删除新列、任务或Session。

## 手机最简验收

1. 刷新或重新打开 **miao.maomao.im 的网页/PWA**。本轮没有发布原生APK，旧APK内置界面不会随网站部署自动升级。
2. 普通API选未显式配置输出上限的伙伴，发送一条需思考/工具的虚构请求；观察真实正文/工具与流式状态。若原来自己配置过2048，仍保留该显式值，不会被本轮擅自改掉。
3. 若真实模型截断/空回复，在诊断中应看到明确错误码、上游结束原因或“未知”、实际输出与思考用量（仅上游提供时）、请求输出上限或“未指定”。不应默默成功或自动重复收费。供应商仍有自己的默认与硬上限，不保证无限输出。
4. 在聊天列表把A重命名为“蓝莓灯塔”，重新进入伙伴→定时任务→日夜轮换，名称应一致。选B但不保存：按钮应禁用并提示未保存。
5. 保存后核对服务端绑定名称和ID尾码，确认弹窗也应是B；只点击一次整理。完成后查看B的新周期和任务，A的聊天/周期保留。B确实没有新范围可正常no_new_chat；仅有未提交生成的输入应明确失败，不能假成功。
6. 关闭页面重开后绑定应恢复；保存网络失败时不要把未确认选择当成成功，先保存取得回执或重新进入确认。任务启动后仍在VPS运行，不依赖PWA前台。

未解决/边界：没有在真实手机和真实GLM/Claude订阅上主动消耗额度验收；特殊兼容服务若要求显式输出上限，仍需要有效用户配置。旧客户端不传绑定预期字段仍兼容旧协议，新页面才具备完整草稿拦截；所有新页面请求都附带ID/版本以避免串绑。仍保留本地上下文检查、普通12/11轮、维护24轮及既有超时，不是无限输入/输出。以上不扩大本轮范围，等待用户真实验收。
