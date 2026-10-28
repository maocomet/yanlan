# Claude P 图片与文本附件支持

> 后续故障更正：附件发布覆盖自有Worker的ExecStart，遗漏旧命令内联的2.1.280路径，实际调用回落基础配置2.1.236，造成Opus5.5的HTTP400版本拒绝。此前对2.1.236的本机模拟验证不足以验证Opus兼容性。现已恢复并独立固定2.1.280；详见cli-pin-restoration.md。

## 基线与范围

基于最新远端核对后的6e77484，独立分支codex/yanlan-claudep-attachments。开发前实际后端c74976f、纸页前端585ff70、自有Worker101ca5d；本轮不合并旧dev，不改数据库迁移、凭据、Claude原生权限或网络入口。用户在本轮明确授权验证通过后直接发布。

原问题：真实聊天前端拒绝external运行时附件；external适配器把图片part变成文件名；Worker与CLI仅接受字符串prompt。已有文本解析、鉴权上传、附件存储、冻结快照及历史重建继续复用。

## 实现

- 现有附件按钮允许Claude P浏览器文件选择和Android原生文件桥接，上传及绑定消息仍走原接口。
- 当前Claude P型号提供图片能力；不信任旧保存的错误file/audio声明，未知型号不猜测图像能力。
- 仅params.adapter=claude-code的外部请求携带瞬态images。文件名/角色/消息序号仍由原文字上下文序列保留，实际图片通过结构化base64 image block送入CLI stdin。图片内容不成为system prompt。
- new/重建包含预算内有效历史图片；resume/fork仅附加本轮trigger图片，既有原生Session的历史图片不重复加载或重发。不改Session身份、Epoch、停止、工具桥接或权限规则。
- Worker服务间鉴权仍保留；拒绝URL、路径、非白名单MIME、不规范base64、魔数不符、大小/哈希不符。Worker只接受规范化image block，不把任意客户端对象原样交给CLI。
- 单图5 MiB、最多20图、合计15 MiB；Worker JSON传输24 MiB，文字/system prompt仍保留原2 MiB限制。此为应用传输限制，不宣称模型具有无限上下文；原有窗口预算仍生效。
- TXT/MD/HTML/JSON/CSV及既有白名单UTF-8文本使用既有受限解析与冻结派生文本；大文件继续明确标记未内联，不假装完整读取。
- 无可用PDF/音频派生结果及Office等格式只提供明确占位；本轮不实现原生PDF、音频、视频、Office理解，也不执行上传代码或脚本。上传/下载保留与模型理解是不同状态。
- 图片base64仅出站内存/进程输入；不新增数据库、公开快照、SSE、诊断或文件静态访问字段。Claude原生Session可能按CLI自身语义保存用户图片，沿用既有受保护Session存储，不读取其私有JSONL。

## 修改文件

src/cc-worker/input.ts新增受限图像传输及校验；adapter.ts/cli-adapter.ts/server.ts扩展受控CLI输入；src/external/protocol.ts/adapter.ts扩展服务间协议；src/chat/generation-create.ts绑定真实Claude P能力与不支持附件回退；lifecycle.ts避免resume/fork重载历史图片；src/routes/v03-models.ts同步模型输入模态；ui/diary/live.js移除旧拦截。测试和scripts/verify-cc-image-input.mjs提供可复核证据。

## 验证

- cc-attachments.test.ts：8项通过，覆盖真实字节/哈希/MIME、URL/路径拒绝、单图/总量/数量限制、new/resume/fork、文件原文、通用external不外泄字节、Worker鉴权/异常阻断、CLI stdin与权限保持。
- cc-cli-adapter.test.ts及cc-worker-server.test.ts：34项既有相关回归通过，含取消、超时、协议、Session与终态行为。
- 独立PostgreSQL虚构用户：2项通过，验证Opus/Sonnet无旧capabilities改库即可冻结真实图片part、HTML原文及未解析PDF占位，生命周期完成，图片字节仅执行时加载，不写入Generation或附件快照。其余15项未选，不计通过。
- ui/diary/cc-attachments.test.mjs：2项通过，执行真实处理器，覆盖浏览器选择器及Android原生文件桥接；无视觉改版，未跑无关完整浏览器套件。
- 真实已配置CLI版本2.1.236，在全新临时HOME/配置目录、虚构key及仅本机模拟API下验证：1次本机请求含真实image block和文字，CLI正常success/exit0；无生产凭据、原生Session或收费请求。脚本可用YANLAN_TEST_CLAUDE_BINARY指定固定可执行文件重现。
- TypeScript构建、改动文件ESLint和git diff --check通过。开发中修正了一处前端测试处理器提取定位错误及测试this别名Lint问题，未跳过失败检查。
- 未调用真实订阅/普通API模型；真实视觉识别质量、手机上传操作仍由用户验收。未触发全套CI或APK构建。

## 客户端与发布边界

PWA发布新资源后可用；Android共用源代码已兼容，但已安装Preview3的本地打包JS仍含旧拦截，需要后续固定签名新版APK才有入口。本轮不擅自构建/签名APK，也不将桥接测试等同于当前手机APK已更新。

无迁移、无私人数据回填；安全发布需先空闲检查、一致性备份实际隔离恢复、新→兼容旧→新只读回退演练，然后切换纸页前端/后端/自有Worker，保留旧产物。回退恢复三者旧代码而不恢复覆盖数据库、不删除上传文件或Session；旧版Claude P图片功能将不可用，但原文件及冻结历史保留。

## 手机验收

1. 正式PWA完全关闭后重开，新发一张PNG/JPEG/WebP，问图中可验证内容；旧失败Generation不会被改写，需要重新发送。
2. 发送小TXT/HTML/JSON文件并请求引用具体段落；同一对话再问文件细节，检查流式回复、停止、思考链、用量与历史恢复。
3. 先发图片再发普通文字，检查Session继续；配置变化新Session时检查预算内历史图片重建。
4. 不支持格式应明确未读取，不能声称读到内容；大图片超限应无收费请求/无卡住生成。

正式发布实际SHA、备份恢复结果及健康状态另记production-release.md，不以本文开发通过冒充已部署。

官方输入契约参考：https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode
