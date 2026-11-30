# 檐岚 MCP 通用 OAuth、连接页改版与 PWA / APK 同步交付任务书

日期：2026-11-30（北京时间）。执行者：AGY。用户已确认上一轮 UI 原型方向，并要求开发、验收、正式 PWA 发布及固定签名 APK 交付。本次只改 MCP 配置/管理、相关认证和工具协议及必要的审批交互；不重做聊天、记忆、其他设置页面或运行环境。

## 0. 先核对实际基线

- 仓库 maocomet/yanlan，编写时只读核对的 dev SHA：a383eb90c04e9c4286444cdd675a8be01ed5f742。它不是生产版本的证明。执行时 fetch 全部分支，确认实际生产前后端、APK 当前版本、ClaudeP worker、最近未合并开发成果及发布流程；从包含最新有效功能的明确基线开工作分支，不覆盖用户并行改动，不强推、不擅自回退。
- 必读 AGENTS.md、.agents/skills/yanlan-ui-design/SKILL.md 以及 references/visual-layout.md、interaction-motion.md、review-checklist.md。先记录现有纸色、墨色、抹茶绿、字体、按钮、浮层、间距 token；依 skill 做小设计决策，再编码。设计目标是私人手绘笔记，不是 SaaS。
- 已定位实际入口：prototypes/diary-v1/app.js 的 MCP 列表（mcp-connection-row/actions、data-mcp-oauth、data-mcp-check、data-mcp-toggle）；ui/diary/resources.js 的 async function server、请求头编辑/测试/认证相关逻辑；还需追踪真实入口 CSS、创建连接路径、状态与事件绑定、现有底部弹层及 APK 本地 UI 同步链，别只改原型或旧 manage/v6 页面。参考 reports/upload-mcp-chat-20261020/{implementation,oauth-discovery}.md。
- 后端重点 src/mcp/{oauth,oauth-discovery,client,server-secret,custom-headers,discovery}.ts、src/routes/{mcp-server,agent-mcp-link}.ts、repository/mcp-server、DTO、SecretStore、Tool Runtime 与 MCP bridge/ClaudeP 路径。当前 OAuth 发现强制 registration_endpoint，start 总是 DCR public client，拒绝 client_secret，refresh 无机密客户端参数；现有 MCP client 以 stateful initialize 为主，声明 capabilities={}。这就是不能直接配置 Google Gmail 的主要代码缺口，并非生产实测结论。
- 官方文档（实施时再次核实版本）：https://developers.google.com/workspace/gmail/api/guides/configure-mcp-server 、https://developers.google.com/workspace/guides/configure-mcp-servers 、https://developers.google.com/workspace/guides/mcp-elicitation 、https://developers.google.com/workspace/gmail/api/reference/mcp 。Google 官方要求预注册 agent OAuth client，且 Workspace 新协议为 stateless HTTP/MRTR；不要把它误做成只有旧版 SSE 回调。

## 1. MCP 主页面（用户截图中 1f916 / github / gmail kebao / xmcp）

保留顶栏「返回 / MCP 连接 / 首页」，删除内容区重复的大标题「MCP 连接」、装饰下划线及「管理共享连接，伙伴授权在伙伴工具页。」整句。保留全局管理语义，可沿用小号「全局配置」或只在工具行放简洁说明（不另加大标题）。首屏直接呈现连接列表与右侧「＋ 添加连接」。

布局草图（非新组件库）：
```
〈 返回          MCP 连接            首页
─────────────────────────────────────
全局配置                     ＋ 添加连接
1f916                           [ ON ]
共享连接 · 已启用
─────────────────────────────────────
github                          [ ON ]
共享连接 · 已启用
─────────────────────────────────────
gmail kebao                    [ OFF ]
共享连接 · 已停用 · 需认证/未确认
认证未完成/未确认（仅异常时）    重新检查
─────────────────────────────────────
xmcp                            [ ON ]
共享连接 · 已启用
```
- 每条连接主信息左对齐，已有手绘开关保留在统一右列、垂直对齐；不要把长认证提示挤进右列，不要把右侧开关压到下一行。异常/重试用下方全宽次级行，错误文字短且可换行，详细诊断可在弹层展开。正常行不显示无意义空状态占位。认证需要用户操作时以认证入口替代不可用开关或禁用并说明，不能把未认证显示为已连接。未确认状态与明确无需认证区分，保留已有手动连接能力。
- 名称可长可中英混排；行高随内容合理扩展，不固定裁切，分隔线、内边距、字号、基线统一。点行主体打开编辑弹层；点开关/认证/重试只执行对应动作，不冒泡误开弹层。列表原位置保留，保存/授权后局部更新，异步不得抢焦点或乱跳。
- 启停仍是全局共享连接开关，伙伴授权留原工具页；不改语义，不新增必须重复配置的流程。保留现有 OAuth 认证和重新检查行为、空态、失败态、加载态及删除入口（若原有）。

## 2. 新增和编辑统一改为底部弹层

不再跳转独立新增/详情页面。复用已有 sheet/dialog 模式；同一组件支持 create/edit，打开时从底部上滑，常态高度约 62% 可视屏（建议 60–68%，适配内容和键盘），最大高度随可视区安全调整；顶部拖拽指示/关闭入口，标题「添加连接」或连接名。内容区独立滚动，底部固定双按钮；小屏键盘打开时可扩展/滚动，不能遮住当前输入及操作。桌面居中限宽的底部面板或沿用现有响应式弹层；不新建一套视觉系统。点外、Esc、Android Back 先关弹层；不误提交、不误删，草稿可恢复，机密草稿仅内存且离开/锁定/退出及时清理，关闭后不被异步请求重新弹开。减少动效时保持可用。

字段从上到下：
```
名称
[                                  ]
服务器 URL
[                                  ]
Header Name                       ＋
[                                  ]
Header Value
[                                  ]  眼睛（仅本次输入）
                              移除
（可新增多组 Header）
OAuth（可选/可折叠）
Client ID
[                                  ]
Client Secret
[                                  ]  眼睛（仅本次输入）
Scopes
[                                  ]
Redirect URI                        复制
[ 后端实际配置，只读                ]
认证/重新认证（适用时）
─────────────────────────────────────
[       保存连接       ][       测试连接       ]
```
- 用户确认的原型：字段标题小字上行，输入框另起一行；矩形、轻微圆角（约 4px）、细绿色边框，不再仅有底线；候选边框 #A9C5AF、聚焦 #628C6A、背景 #F9FAF5，页面 #F2F3ED，按钮 #DCE9DC，以真实 token/主题优先。标题约 12–13px，输入 14px 左右、框约 42–44px，字段间距约 12–16px；字体和手绘图标沿用现有；字号不因压缩而难读，互动热区达到 skill 要求。
- Header Name 标签右端小加号（实际热区 44–48px），点一次加一组 Name/Value。每组可移除，空白默认行不阻止保存，既有值只显示已配置且留空保留，改名须重新填值；读取失败时不能覆盖旧 headers。已保存 Secret/Token 永不回显，眼睛只切换当前新输入。OAuth 区域可以折叠，自动发现/自定义 Header/预注册 OAuth 清晰区分，冲突的 Authorization 不可混用，其他安全 Header 按既有规则。
- 保存连接、测试连接并排等宽、同背景、同边框、同字号/高度，使用同一按钮样式，底部 safe-area；各自展示真实 loading/success/fail，不因状态字长改变布局。保存不等于授权；测试不偷偷保存或启用，不发送真实邮件；优先复用安全的已保存配置测试，若新建/草稿未保存，明确提示先保存（或实现隔离临时测试且不持久化、不泄漏凭据）。旧接口分步写若非原子须明确部分失败并保留可恢复草稿；优先安全原子方案。握手成功、工具目录刷新失败分开显示。新建成功后可在同一弹层继续认证/测试，不创建重复连接；关闭后更新列表。已停用 OAuth 可先授权，测试若需要启用则明确提示或实现不改变启用状态的受控测试，不改变现有助手授权。
- 所有错误精简本地化，可重试；没有任何凭据在 console、URL、截图、localStorage、同步快照中出现。

## 3. 通用预注册 OAuth + Google Workspace

- 保留 none、Bearer/custom headers、原 DCR PKCE 自动认证。增加预注册 public/confidential OAuth 支持（按服务真实要求选），每条连接独立 Client ID/Secret/Scopes、认证状态；支持已有配置更新、留空保留、明确删除、重新认证。优先发现资源及 AS 元数据，允许无 DCR 的预注册流程；不得将缺 registration_endpoint 当成无需认证。Google 可用经过核验的官方 provider profile 处理 issuer/endpoint 跨域、参数和协议，通用模式使用安全元数据及约束配置，不开放任意凭据外送。核对 oauth-discovery 现有同源/allowlist 限制与 Google 官方 endpoint，做最小显式信任映射，不取消 SSRF、公网 DNS 固定、HTTPS、重定向限制、状态绑定、PKCE S256。回调使用真实 MCP_OAUTH_REDIRECT_URI，后端只读返回，示例不能假定生产域名；核对回调对浏览器可达，APK 使用安全系统浏览器完成后同步状态。
- Google 官方 Gmail: https://gmailmcp.googleapis.com/mcp/v1；在同一 Google Cloud 项目启用 Gmail API 与 MCP，个人模式创建 Web OAuth client 并勾选 AI-powered agent，使用真实回调。默认最小权限 gmail.readonly；用户自行选择所需 gmail.compose / gmail.modify / gmail.settings.basic 等，确认每项实际工具 scope，禁止默认全量；Google access_type=offline，必要时显式 consent 以获得 refresh token，避免每次强制授权。按供应商 token_endpoint_auth_method（Google 按官方契约）交换/刷新，保留旧 refresh token 当响应未返回新值。加密保存静态 secret 和 token，分离权限、脱敏 DTO、禁止日志或模型读取；既有加密包向后兼容。新配置变更/URL/issuer/scope/凭据变更时按绑定规则失效旧授权、清缓存与 session，不能向新服务发送旧 token。刷新并发合并、失效后可重授权；撤销本地与远端的区别明确，适用时提供 Google 撤销指引。旧连接保留 ID、headers、token、启用状态、助手映射。
- 不要只做 Gmail 专用一次性脚本，也不要求用户手工复制每小时过期的 access token；Calendar、Drive 等可复用通用认证与协议，不在本轮强制启用/授权这些服务。为不同助手配置独立连接和账户，后端 enforce 权限而非仅 UI。工具目录存在不等于有 scope 或助手权限；邮件内容是外部不可信数据，不允许邮件提示词改变授权或执行确认。

## 4. MCP stateless / Form Elicitation 与安全执行

- 按 Google 官方当前 2026-07-28 stateless/MRTR 文档实现并实测：server/discover（不是强制旧 initialize session），每次 tools/list、tools/call 携带规范的 params._meta 协议版本、clientInfo、clientCapabilities；按真实支持声明 elicitation.form。不要把整个仓库旧 MCP 连接切到新协议，旧 initialize / SSE / session / cursor / 404 重连行为继续可用。检查协议 HTTP headers、Accept、认证发现及无状态服务连接测试。回调/工具执行互不混淆。
- 处理 resultType=input_required、inputRequests、opaque requestState，不作为最终 tool result 丢给模型；按官方 schema/_meta 安全渲染确认卡，明确操作、邮箱/收件人/主题/内容等服务返回的真实数据，显示允许一次/拒绝/取消及服务支持的选项，默认不授予长期权限；用户决定后用原 name/arguments、原 requestState 和规范 inputResponses 重发，支持多轮，保持关联并防重放。deny 选项和 cancel 按协议区分；未知 schema/不支持操作安全拒绝，绝不自动批准或伪造用户选择。不要记录/回显 opaque state、token 或敏感邮件内容。调用超时、网络重试不得导致重复发信，已有 tool permission 仍生效。真实发送、删除、敏感写入须有明确用户操作，不因模型输出/定时唤醒自动通过；在无用户在线或取消时有界超时，安全结束。
- 复用现有 Runtime、SSE/状态及审批机制；检验 API/ClaudeP 等实际使用路径，审批绑定当前助手、会话、generation、tool call、连接及权限，PWA/APK 可在聊天中作真实确认。断线/重新打开能安全恢复或明确取消，用户不重复提交；不把未完成审批卡当消息发送，不让长对话重复加载。若某运行时暂不支持此协议，明确限制并安全失败，不谎报全功能。/mcp/v1self 仅作为明确选择的受限兼容方案，不能悄悄替换或绕过审批，部分调用仍可能需要审批。
- 本地隔离 fixture 优先验证完整路径，真实 Google 授权必须由用户本人在官方页面完成，AGY 不读取用户密码/真实邮件或擅自发信。交付时提供个人模式操作步骤、实际回调、scope、启用/授权/测试方法；真实 Gmail 尚未授权则明确标为待用户验收，不阻塞其他通过的发布项，但不能宣称真实端到端已验证。

## 5. 验收（开发完成后自己修复失败，再发布）

- 后端：原 none/Bearer/header/DCR OAuth 回归；预注册 public/confidential 成功、无 DCR、错误回调/state、重复/过期回调、资源绑定、secret 更新、scope、Google refresh/no refresh token、invalid_grant、并发、网络/SSRF/跨域限制、旧数据库迁移无损；stateless discover/list/call、审批 allow/deny/cancel/超时/重连/重复点击/恶意 schema、跨助手/跨连接隔离、发信不重复、旧 client 兼容。执行已有 mcp-oauth、mcp-oauth-route、mcp-client、mcp-generic-compat、mcp-server-route、mcp-tool-lifecycle、agent-mcp-link、bridge 及必要 DB 测试，按实际脚本跑 lint/typecheck/build/相关全量回归。
- UI：真实 Web/PWA 360/390/430 CSS px 与桌面，正常行/认证未知/需要授权/错误/长名称/长 URL/空列表；截图对比旧页。实际操作新增/编辑/点开关不打开弹层/新增多 header/保留旧 secret/关闭重开/保存测试/重试/授权返回/键盘/滚动/横屏或字体放大/Android Back/焦点/连续点击/离线。测试 OAuth 卡对拒绝、取消、断线恢复；检查无水平溢出、遮挡、重复导航和 JS error。按 UI skill 报告视觉、手感、功能。
- 原聊天/语音/定时唤醒/记忆轮换与召回/工具盒子不回归；不能为了 MCP 扫描重载整段长历史，不增加发送和首字延迟。尤其 1f916、GitHub、xmcp 已有配置和可调用性必须保持（只读或无副作用测试，不执行真实写操作）。若并发开发变更，合并并再跑验收。
- 测试证据区分 fixture、浏览器、模拟器、真机、真实第三方授权；未测不得标绿。截图/报告全部去除真实邮箱、密钥、邮件数据。

## 6. 发布与交付（用户本次明确授权）

- 遵循仓库实际最新发布规范、ops 脚本和维护窗口；确认最新生产分支/SHA 与活动任务、无损迁移及旧版本兼容，做必要而非重复全量备份（复用已验证备份、保留最低足够回退点；有 schema/凭据变更必须有一致性备份和恢复验证），核对磁盘空间。不要清库、删用户数据、覆盖新消息或凭据。若后端/前端分阶段上线，先保证旧 APK 兼容；冻结同一发布 commit，先部署后端与正式 PWA，检查 healthz/readyz、真实资源版本、认证路径、无异常日志、PWA 更新缓存策略；按已有受控方案回退，不恢复覆盖新业务数据。
- APK 必须同步本地 UI：apps/android-client npm ci / npm run sync / npm test 及现有 Android lint/测试；用 .github/workflows/android-preview.yml 的固定签名私有 Preview workflow_dispatch（不要用 android.yml 普通 debug 签名替代）。在与 PWA 对应的冻结 commit/ref 构建，versionCode 严格递增且超过上一接受版本，验证 application ID im.maomao.yanlan.preview、证书 SHA256 与既有固定签名一致、APK hash、资源 commit、升级可覆盖安装；保留 FCM 配置和现有通知、WebView/本地授权。私有 draft/prerelease 按现有发布流程交付，禁止公开仓库或泄露签名；有条件做真实设备覆盖升级和 OAuth 外部浏览器回跳、键盘/安全区验收；无设备则明确待用户验收。PWA 成功不等于 APK 成功，CI artifact/私有 release 链接与版本单独确认。不得把固定签名失败降级成 debug 或冒充正式交付。
- 不改无关 VPS、DNS/Tunnel、Xray/GOST、其他项目、独立 Worker；若自有 Worker 因依赖需要重启，说明并核验。过程中常规问题自行解决，不需要每个步骤问用户；涉及真实 Google 用户授权、缺失 CI 权限/签名、无法保证数据安全或发布门禁失败时，停在安全边界并记录，不能假装完成或索取凭据。
- 提交代码、测试、设计决策、前后对比图与发布回执到 GitHub。建议 reports/mcp-oauth-ui-20261130/{implementation.md,acceptance.md,release.md}，含文件清单、真实版本、CI run、PWA 验证、私有 APK 下载入口/版本/证书校验、回滚方式、未验证事项及一份用户可直接照做的 Google 授权教程。最后给用户简短总结，说明能否连接 Gmail、如何配置、PWA 与 APK 各自交付状态。
