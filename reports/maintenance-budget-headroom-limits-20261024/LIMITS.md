# Yanlan 模块限制核查（2026-10-24 北京时间）

范围：初始生产构建 `787fbfa47225b1959f3112a2df9a7b49709295a2` 的有效配置审计，以及已发布修复构建 `ef386fc7e0efcd89769073ef5c1730ffeb83ab44` 的差异；文件/配额/限流配置没有随发布变更。生产环境仅查询状态和白名单数值；没有导出聊天、记忆、提示词、凭据或工具正文。数值不是模型实际能力证明。未逐个调用真实 Provider 探测，不进行付费模型测试。

## 先区分三种限制

1. 存储限制：文件能否上传、保存多久，与模型能否理解它不同。
2. 输入预算：每次实际发给模型的提示词、历史、附件、记忆及工具声明合计可占多少。
3. 输出预算：单次模型响应可使用多少；某些模型的思考与工具参数共享这份额度。一个 Generation 可能有多次工具往返，并非总共只使用一次输出额度。

## 模块清单

| 模块 | 核实的值或行为 | 配置范围、注意事项与来源 |
|---|---|---|
| 模型窗口 | 元数据/手动窗口优先；未知时回退32768 tokens | 32768是发送预算，**不是模型真实上限**。手动数值校验1～16777216不代表模型支持这么长。`src/context/budget.ts` |
| 输入计算 | 窗口减输出预留、10%安全余量（至少128）、工具声明估算及256通知余量 | 启发式估算，非精确Tokenizer；不允许无限发送。工具声明计一次；工具参数与返回会继续占输入。`budget.ts`、`wire-budget.ts` |
| 普通API默认输出 | 未配置时最多默认2048 tokens（小窗口不超过窗口1/4） | 优先已有max_completion_tokens/max_output_tokens/max_tokens。本轮不改变正常聊天输出。`budget.ts` |
| 整理输出 | 已核实官方GLM-5.3 Flash/X默认16384；其他有可信输出元数据时默认最多8192；未知能力仍沿用保守2048 | 显式配置优先、不得超过已知上限；官方GLM维护任务默认reasoning_effort=low。并非所有模型统一16K。`resolveMaintenanceBudget` |
| 官方GLM整理窗口修复 | 本分支：缺少元数据时，对已校验官方标准API与精确Flash/FlashX模型采用1,000,000参考窗口 | 元数据和手动配置优先。第三方、Coding接口和未知型号不套用。普通聊天不受此维护专用识别影响。官方文档写1M，采用较保守的十进制1,000,000。见下方来源 |
| Claude P窗口 | 已识别Sonnet4.5/4.6标准参考200000；不假设1M权限 | 正常resume不重放全部历史；维护为独立new Session。CLI真实压缩边界不等于数据库保留边界。`budget.ts`、`rotation/runner.ts` |
| 历史保存 | 没有因输入窗口自动删除数据库原始聊天/工具结果的机制 | 输入不足按因果整轮裁剪；Epoch基础固定最近30条可见消息，并保留相关工具/附件；后续新增消息继续累积。跨旧Epoch重新生成拒绝。`context/history.ts`、`truncation.ts`、`rotation/epoch.ts`、`service.ts` |
| 普通工具循环 | 当前实现总响应轮数最多5；其中最多4批工具执行 | 条件为`rounds < MAX_TOOL_ROUNDS`，到第5轮不再执行新工具；这是代码实际行为，不能写成“可执行5批工具”。维护总响应轮最多24，最多23批工具。本轮未改次数。三个`runtime.ts` |
| 工具结果 | 完整结果持久化并按有效输入预算重放；没有统一8KiB模型结果截断 | 仍有旧摘要工具常量/注释，但当前modelToolResult已走完整脱敏JSON。修复一条仍断言旧8KiB行为的过期测试，改为验证完整内容。`context/tool-transcript.ts`、`runtime/tool-loop.ts` |
| 生成时限 | 普通API默认10分钟，外部Claude默认30分钟；维护每个Generation5分钟 | 可配置generation_timeout_ms为1秒～30分钟；这是每个Generation时限，不是上传时限。`chat/lifecycle.ts`、`rotation/runner.ts` |
| 伙伴资料 | 名称100、简介200、详细介绍5000、系统提示词20000字符 | 这些是配置字段上限，不是模型输入窗口。`routes/agent.ts` |
| 消息附件关联 | 单条消息最多20个附件ID；批量消息写入最多100条 | 上传接口仍逐文件上传；关联数量不保证模型同时支持全部多模态输入。`routes/message.ts` |
| Skill导入 | 上传10MiB；单文件1MiB；解包总16MiB；最多256文件/512压缩条目 | SKILL.md最多128KiB、frontmatter最多8192字节；库最多128个/256MiB。脚本不得执行，资源须可读UTF-8白名单。`skills/package.ts`、`service.ts` |
| Skill读取 | 默认6000、最多12000个Unicode码点；目录默认10/最多20项 | **仍受当轮剩余输入预算约束**。本轮改为按序列化结果实际估算分页，保留offset/next_offset；并为维护工具增长预留输入空间。不是要求完整Skill必须分3页。`skills/service.ts` |
| GitHub导入 | 总25秒；每次请求10秒；最多300次受控请求 | 只允许受控GitHub入口，不允许任意重定向；目录/下载仍受包大小限制。`skills/github.ts` |
| 记忆正文 | 创建/更新正文通常最多20000 JS字符、标题200、关键词最多30个且每个100 | 普通搜索默认20、最多50，返回摘要；memory_get日常最近3条修订，完整历史分页长期保留。管理页单次列表最多500条，**不是库只能存500条**。`managed-memory/service.ts`、`declarations.ts` |
| 自动RECALL | Trigger取前2000 JS字符匹配；最多5项、召回正文合计最多4000 JS字符 | 按稳定顺序取，不是向量搜索。其外还有提示构造预算与整体窗口。快照内topK/3000 estimated tokens/2秒字段不能全当成独立硬限制：应以实际执行循环为准。`ManagedMemoryService.recall` |
| ALWAYS | 当前正常生成使用fullAlways，正式ALWAYS整体读取；不受上述每项4000的普通裁剪分支限制 | 最终仍受模型总输入预算约束；变更后下一轮生效，冻结旧Generation不变。`generation-create.ts`、`managed-memory/service.ts` |
| MCP连接与调用 | 初始化默认15秒；工具调用/发现默认30秒；发现最多100页/500工具 | 不是所有模型可同时接受500工具：实际还检查模型/手动max_tools和Schema预算。会话失效的404只重建重试一次。`mcp/client.ts` |
| MCP Header | 最多20组；名字1～100字符；值最多8192字符 | 禁止控制字符、重复和保留字段，Authorization与其他认证冲突时拒绝。值加密/遮蔽。`mcp/custom-headers.ts` |
| MCP OAuth | 认证state10分钟；请求10秒；响应64KiB；探测4秒；最多100个待认证state | state进程内保存，重启可能需重新发起认证。`mcp/oauth.ts`、`oauth-discovery.ts` |
| 附件上传（线上有效配置） | **单文件64MiB；总配额2GiB；图片120MP；PDF200页；音频600秒** | 配置可调。上传接口当前单文件，虽有“每请求5文件”配置，不等于已实现同时传5个。文件数与消息关联附件数也不同。`config/load.ts`、`routes/attachment.ts` |
| 附件进入模型 | 普通纯文本默认内联256KiB；可受控扩展到2MiB | 超出后可能变为明确引用，不代表64MiB文件全文已进入模型。图片/PDF/音频另受真实Provider能力、解析状态和上下文预算约束。`attachment/plain-text.ts`、`context/attachment*.ts` |
| 上传等待 | 前端上传请求5分钟；普通GET20秒、普通写请求30秒 | 网络慢可能超时，与64MiB上限不同。普通JSON请求线上1MiB，multipart附件走独立限制；前端代理对附件请求65MiB、其他API请求32MiB，均不取代后端校验。`ui/diary/live.js`、`serve.mjs`、`server/app.ts` |
| 头像 | 解码后图片最多2MiB | 独立于聊天附件64MiB；头像路由已单独预留Base64膨胀及64KiB包封，不套用普通JSON的1MiB。`avatar/service.ts` |
| API限流（线上开启） | 每IP全局300/分钟；消息60/分钟；生成+retry10/分钟 | health/readiness与SSE流豁免；工具内部调用不经过此HTTP限流。上传10/小时桶**实际仅匹配头像POST**，不是所有附件10/小时。`server/plugins/rate-limit.ts` |
| 认证与同步 | 登录类限流10/分钟；设备会话默认30天；增量同步保留窗口7天 | 同步保留7天不等于聊天只保存7天；过期游标需按现有同步协议处理。`config/load.ts` |
| 后台整理 | 每助手绑定1个对话；北京时间00:00；最多32个因果分段；冻结范围64MiB | 摘要每段6000字符；单次提案1～20、每任务最多100；手动与午夜隔离。单轮大到无法安全放入一个分段则明确失败，不删原历史。`rotation/runner.ts`、`service.ts`、`tools.ts` |
| Provider连接阶段重试 | 显式HTTP429/5xx最多额外重试2次；Retry-After最多等待30秒 | 读流开始后、网络断开或未知是否被接受的请求不盲重开。这与任务层的3次尝试是两层限制，不能混为一次总次数。`runtime/retry.ts` |
| Claude P自有Worker | 默认最多2个活跃进程、单请求1MiB；首响应30秒、空闲120秒、单次运行30分钟 | 配额观测缓存10分钟，最多使用24小时前的上次有效观测并明确标注陈旧；订阅真实额度由上游决定。后端维护5分钟截止仍可先触发。`cc-worker/server.ts`、`main.ts`；原有Worker构建不变。 |
| 整理重试 | 最多3次尝试、最多2次重试；退避约60/120秒 | 本分支：context_budget_exceeded保留原码并停止同配置自动重试；必要Skill与完成工具仍须真正成功。瞬态错误继续有限重试。失败不会创建新Epoch或写正式记忆。`rotation/runner.ts` |
| 提案审核 | 后台待审核提案无24小时自动过期；审核CAS/固定资料保护仍生效 | 审核列表默认40/最多80；不应与旧USER_OPINIONS临时确认24小时机制混淆。`rotation/review.ts` |
| 诊断 | 前端最多7天、400条、256KiB，仅记错误；后端HTTP错误内存最多400条 | 后端重启丢失内存HTTP记录；持久化Generation/工具失败最近7天最多200条可重查。诊断不保存聊天/记忆/工具正文。`ui/diary/diagnostics.js`、`server/diagnostic-errors.ts` |
| PWA离线 | Service Worker只缓存公共诊断备用页面等指定资源 | 不缓存私人聊天/API/附件；不能据此宣称PWA已具完整离线聊天。`ui/diary/pwa/sw.js`。本轮未构建APK、未更改Android签名或原生限制。 |

## 本次真正导致失败的组合

生产最近维护快照：窗口32768，输出16384，安全3277，工具声明1563，通知256，剩余输入 **11288 tokens**。这11288还要容纳原聊天、Skill正文、参考文件以及增长的工具参数/结果。原分页算法又按剩余预算简单除2，导致2169字主文件分多次读取。实际成功保存maintenance_finish后继续请求模型收尾，把摘要参数也重新计入输入，触发本地预算检查；runner再将真错误包装成provider_error，导致原配置重试。

本分支修复：可信官方GLM维护窗口识别；保留小窗口回归；分段时留出约1/3输入空间（最低2048、最高8192）给工具增长；分页核算序列化结果；实际完成工具成功后不再请求无必要收尾；真实预算错误不再原样付费重试。正常聊天的输出限制与其他模块上限没有一起放大。

## 官方来源与核实边界

- [GLM-5.3 Flash/FlashX 官方规格](https://docs.z.ai/guides/vlm/glm-5.3-flash)：1M上下文、128K输出；本轮重新读取确认。
- 本文线上配置从实际运行进程解析后仅输出白名单数值；最近预算只查询冻结数值字段。没有调用真实模型验证其极限容量。
- 上游模型、Cloudflare套餐、运营商链路及设备WebView还有独立限制，本次未逐项压测，不作已验证承诺。
