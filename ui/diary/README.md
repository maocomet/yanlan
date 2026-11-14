> 当前维护说明（2026-10-27）：本页保留纸页 UI 演进与历史验收说明。当前真实前端、PWA 与 Android 共用关系见 [根 README](../../README.md)；旧“验收环境/尚未切换”描述仅对当时有效，不代表当前发布状态。

# Yanlan 日记本真实后端验收入口

这个入口复用已确认的日记本渲染器，但使用 `live.js` 从 CC 的既有 `/api/v1` 读写真实验收数据。独立原型仍由原服务提供；不会导入其虚构伙伴、聊天、记忆或 localStorage。

`serve.mjs` 是绑定回环地址 4518 的独立静态服务和固定后端反向代理，只连接 `127.0.0.1:4503`；不接受用户指定目标，不加载任何后端运行凭证。代理保留 Host、Origin、Cookie、If-Match、Idempotency-Key、Last-Event-ID 等必要头，继续由后端校验会话、CSRF、助手权限和工具权限。API、媒体及页面均 no-store；不注册 Service Worker。上传限制 32MiB 是入口上限，后端更小的限制仍生效。

## 接线范围

- 云端账号登录、会话 Cookie、续期、失效清屏、退出设备；Token 不进入 JS、URL 或存储。
- 伙伴详情、姓名、提示词、真实连接及模型目录、模型参数/能力、配置完成与新建会话。Sonnet 列表和实际 ID 来自后端，没有沿用原型中的简化 ID。
- 消息写入与 Generation 创建分步执行，各自固定幂等键；不确定结果时复用同一动作，不自动重复创建。X 调用后端 abort，发送途中停止则避免启动尚未创建的回复。
- fetch SSE、公开 reasoning.delta、事件序号去重、断线续读、刷新恢复，终态以服务器快照及已存消息重新加载。工具进度与会话绑定。当前功能分支默认免逐次工具审批，但继续执行服务端伙伴/工具授权。
- 附件上传/消息绑定和受认证的附件读取；Claude P 原生附件输入仍不支持。附件在 Generation 确认前保留，避免失败后重试重复写入消息。
- 伙伴 MCP Server link 与逐工具 settings 授权，关闭连接不清除原选择；本地工具来自真实 catalog，记忆工具不逐项选择。工具能力依据提供商声明判断，授权按伙伴和工具分别管理；流式参数放在其他设置。文件创造默认关闭，授权后有可用检索模型时默认进入工具箱，否则安全直通。
- 复用现有记忆管理、社交资料/事件、ALWAYS/RECALL/MANUAL、修订及查询实现；不新写召回、不迁入私人数据。全局 Provider/MCP/加密 Header 使用日记本原生页面，复用既有后端接口，不加载旧工作台。
- 自己的头像上传、选择及同一后端图库；称呼、会话显示标题、归档、上次打开时间放入已有版本化 preferences 的 `diary_v1` 命名空间，CAS 合并，不改数据库结构。草稿仅在会话存储中保存，退出清除。

`resources.js` 提供全局连接、模型及多组请求头编辑。`ui/memory-scene.js` 继续复用记忆读写/社交交互，只通过 `/memory.js` 加载；独立 `memory.css` 仅覆盖记忆区域，不加载旧 `constellation.css` 全局样式。旧调用默认行为保持；原后端/旧前端部署 release 没有替换。

## 明确限制

- 当前功能分支已加入伙伴图片头像选择、真实今日使用时间和普通 API 最后一轮行内编辑；需要配套后端及新增迁移，现有部署尚未更新。详情见 `reports/v0.3/backend-usage-avatar-last-turn.md`。
- 本入口尚未接入本地手势锁/PWA 安装与更新；不会把其缺失说成通过验收。后端安全会话继续强制校验。正式域名前必须补齐或明确验收这些能力。
- 通用 external runtime 若没有可枚举模型目录，不编造模型候选；Claude Code 使用后端明确列表。真实可用性、配额、供应商差异和模型工具执行仍需用户实际请求验收。
- 记忆编辑复用已有交互与数据语义，Provider/MCP 已使用独立日记本设置页；真机手感与真实连接执行仍须人工验收。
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

原部署基线自动化结果：联网入口 **57/57** 检查通过（回环 HTTP 代理 + 虚构后端 + Chromium），独立原型 **143/143**，既有前端/网络 Header 契约 **14/14**；lint/typecheck 通过。日志位于 `/tmp/yanlan-diary-unified-{browser,demo,contracts,lint,typecheck}.log`。联网检查包含不加载旧工作台、纸页记忆、MCP 原生页面/创建/返回/请求头保留、Provider 原生配置/模型管理，以及登录、SSE、停止、会话恢复和失效清屏。

部署与本次界面修复见 `reports/v0.3/diary-ui-unification.md`。`ops/diary/update-preview.py` 只更新本任务的前端 unit 并保留旧 release，不重启隧道或后端。真实账号登录后的模型和工具执行仍由用户人工验收。

本次后端功能分支自动化：联网入口71/71、原型143/143、相关后端225/225，补充测试见上述报告。此分支增加两项数据库迁移，不能按原先“仅前端、无迁移”的更新步骤直接部署；本轮未更新现有服务。

用户后续授权部署后，本分支业务版本 `3e7bb54` 已更新到既有 CC 隔离验收入口，保留原临时网址，验收库升级至20项迁移，实际进程15项冒烟通过；正式域名未切换。备份、回退与验收步骤见 `reports/v0.3/backend-features-preview-deployment.md`。前述“未部署”是开发交付时的历史状态。
