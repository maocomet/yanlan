# Yanlan 日记本真实后端验收入口

这个入口复用已确认的日记本渲染器，但使用 `live.js` 从 CC 的既有 `/api/v1` 读写真实验收数据。独立原型仍由原服务提供；不会导入其虚构伙伴、聊天、记忆或 localStorage。

`serve.mjs` 是绑定回环地址 4518 的独立静态服务和固定后端反向代理，只连接 `127.0.0.1:4503`；不接受用户指定目标，不加载任何后端运行凭证。代理保留 Host、Origin、Cookie、If-Match、Idempotency-Key、Last-Event-ID 等必要头，继续由后端校验会话、CSRF、助手权限和工具权限。API、媒体及页面均 no-store；不注册 Service Worker。上传限制 32MiB 是入口上限，后端更小的限制仍生效。

## 接线范围

- 云端账号登录、会话 Cookie、续期、失效清屏、退出设备；Token 不进入 JS、URL 或存储。
- 伙伴详情、姓名、提示词、真实连接及模型目录、模型参数/能力、配置完成与新建会话。Sonnet 列表和实际 ID 来自后端，没有沿用原型中的简化 ID。
- 消息写入与 Generation 创建分步执行，各自固定幂等键；不确定结果时复用同一动作，不自动重复创建。X 调用后端 abort，发送途中停止则避免启动尚未创建的回复。
- fetch SSE、公开 reasoning.delta、事件序号去重、断线续读、刷新恢复，终态以服务器快照及已存消息重新加载。工具进度与会话绑定，不自动批准头像权限。
- 附件上传/消息绑定和受认证的附件读取；Claude P 原生附件输入仍不支持。附件在 Generation 确认前保留，避免失败后重试重复写入消息。
- 伙伴 MCP Server link 与逐工具 settings 授权，关闭连接不清除原选择；本地工具来自真实 catalog，记忆工具不逐项选择。模型工具总开关与流式参数放在其他设置。
- 复用现有记忆管理、社交资料/事件、ALWAYS/RECALL/MANUAL、修订及查询实现；不新写召回、不迁入私人数据。全局 Provider/MCP/加密 Header 管理复用原管理组件。
- 自己的头像上传、选择及同一后端图库；称呼、会话显示标题、归档、上次打开时间放入已有版本化 preferences 的 `diary_v1` 命名空间，CAS 合并，不改数据库结构。草稿仅在会话存储中保存，退出清除。

`ui/manage.js` 只增加可选的单连接过滤参数，`ui/memory-scene.js` 只增加可选的直达分区参数，旧调用默认行为保持；原后端/旧前端部署 release 没有替换。

## 明确限制

- 现有后端没有“用户直接指定助手图片”接口：此入口明确提示不支持，提供备用头像表情编辑，未调用模型绕过，也未伪造保存。
- 本入口尚未接入本地手势锁/PWA 安装与更新；不会把其缺失说成通过验收。后端安全会话继续强制校验。正式域名前必须补齐或明确验收这些能力。
- 通用 external runtime 若没有可枚举模型目录，不编造模型候选；Claude Code 使用后端明确列表。真实可用性、配额、供应商差异和模型工具执行仍需用户实际请求验收。
- 记忆和全局连接管理复用现有交互，纸页样式已适配，但精细布局与真机手感仍可能需要后续调整。
- 偏好支持后端 CAS；伙伴 runtime/settings 的既有接口不提供跨设备字段 CAS。客户端串行写入并重新读当前值，但不能声称解决了所有跨设备并发。
- 暂未进行真实模型请求、真实账号登录后的完整联调或整机重启演练；静态/协议测试不等于生产验证。

## 验证与部署

```sh
PATH=/opt/claude-p/runtime/node/current/bin:$PATH
FONTCONFIG_FILE=/tmp/yanlan-v03-fontconfig.xml \
LD_LIBRARY_PATH=/tmp/yanlan-v03-browser-libs/usr/lib/x86_64-linux-gnu \
node ui/diary/browser.test.mjs
```

该测试创建独立的回环 HTTP 假后端，使用虚构账号、数据与 SSE，绝不连接 CC 数据库或模型。另跑原型回归、lint/typecheck，以及已有 auth/static/header/model-id 契约测试。部署时用 Git archive 创建只含已提交前端资产的独立 release，`ops/diary/install-preview.py` 仅安装两个全新的专属 unit，拒绝覆盖已有 unit；不读密钥、不改 DNS、不重启现有后端/Worker/隧道。两 unit 配置开机启动，但临时 Quick Tunnel 域名重启后可能变化，不视为正式域名。

回退：回到原验收入口或独立原型即可；本次没有数据库迁移，也不回滚或删除通过正常 API 保存的数据。如需停用新入口，只操作 `yanlan-diary-connected.service` 和 `yanlan-diary-connected-tunnel.service`，保留旧入口、后端和所有持久数据。正式域名切换仍等待用户最终确认。

当前自动化结果：联网入口 **38/38** 检查通过（含实际 HTTP 代理 + 虚构后端状态 + 浏览器），独立原型 **143/143** 回归通过，既有前端认证/静态资源与 MCP Header/模型 ID 契约 **14/14** 通过，lint/typecheck 通过。日志分别为 `/tmp/yanlan-diary-live-browser-delivery.log`、`/tmp/yanlan-diary-live-demo-final.log`、`/tmp/yanlan-diary-live-contracts.log`、`/tmp/yanlan-diary-live-lint-delivery.log`、`/tmp/yanlan-diary-live-typecheck.log`。真实 CC 后端 `readyz` 为 200，但未使用真实凭据自动登录或发模型请求；公网入口和部署结果另记录到交付报告。

接线后的补充修复：快速导航采用递增序号，迟到的旧页面请求不能覆盖新页面；退出/失效后丢弃上一会话的读取结果，渲染时从当前伙伴和会话重新确定工具目录、生成状态。新增慢响应导航与并发 401 回归后，联网入口最终为 **40/40** 检查通过，日志 `/tmp/yanlan-diary-live-browser-final-race.log`。`ops/diary/update-preview.py` 只更新本任务的前端 unit 并保留旧 release，不重启隧道或后端。
