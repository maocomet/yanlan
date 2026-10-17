# 新旧 UI 混用修复

2026-10-17。本次只修复新验收入口的界面接线；不修改后端、数据库、正式域名或其他项目。

## 原因与修复

此前真实后端接线加载了旧 `constellation.css` 全局样式，并将 Provider/MCP 入口接到旧工作台。仅覆盖颜色没有消除结构和交互上的混用。这是实现问题，不需要用户重新配置账号或清空浏览器数据。

- `ui/diary/serve.mjs`：不再加载或提供旧工作台与星空全局样式。新入口只加载日记本样式、独立资源页和记忆所需模块。
- `ui/diary/resources.js`：Provider、MCP 均使用新页面内的纸页输入框、手绘开关、居中标题、返回和小屋导航。移除旧覆盖层和重复添加表单。连接配置、模型发现/手动添加、连接测试、多组请求头编辑仍使用原 API。
- `ui/diary/live.js`：MCP 进入独立详情页，新建使用现有纸页弹层；保存后进入真实资源。保持全局连接开关与伙伴授权独立，不改工具执行链路。
- `ui/diary/memory.css`：只提供记忆界面布局，使用纸页背景和轻量卡片。星空/天空/海洋、档案、规则切换、社交资料/事件的原实现保留；没有修改存储、召回或记忆数据。分区样式限定于记忆世界内部，不影响外部入口按钮。
- `ui/diary/live.css`：删除针对旧工作台的补丁，提供新资源页样式。

保存请求头时，已配置的值留空会省略 value 字段，由服务器保留原加密值；输入的值保存后清空，重新读取仅显示名称和已配置提示。全局开关直接保存且有失败回退，连接表单不重复保存开关。手动模型的能力选项作为该模型创建表单的一部分提交，不改变全局启用状态。

旧前端与历史 release 保留供回退，但不作为新界面内部入口。聊天、伙伴列表、小屋、Spark 的既有设计不重新施工。

## 验证边界

`node ui/diary/browser.test.mjs` 使用本地虚构 HTTP 后端和 Chromium，覆盖原有登录、聊天流、停止、公开摘要、配置隔离、恢复与失效清屏，以及新增原生资源页、模型管理、MCP 创建/返回、请求头不回显/留空保留、纸页背景、无旧工作台依赖和多屏宽布局。

另运行原型回归、既有前端/请求头契约测试、lint、typecheck。截图为虚构测试数据：`/tmp/yanlan-diary-unified-mcp.png`、`/tmp/yanlan-diary-unified-provider.png`、`/tmp/yanlan-diary-unified-memory.png`。测试不会把虚构数据写入 CC 的真实验收数据库。

部署只更新 `yanlan-diary-connected.service` 的不可变 release；不重启隧道、后端或其他项目。正式域名未切换。恢复可使用前一 release，通过原更新脚本只回退该前端服务。

人工验收：在同一个新入口刷新后，依次检查设置→模型与连接→具体连接、设置→MCP 连接→具体连接，以及伙伴→记忆→三个分区；确认不再出现旧工作台，返回/小屋正常，原配置仍在。真实模型聊天、实际 MCP 执行与真机触控不以虚构协议测试代替验收。

## 自动化结果

- 联网界面与状态回归：57/57，通过。
- 原型回归：143/143，通过；测试生成的截图未纳入提交。
- 现有前端与网络 Header 契约：14/14，通过。
- `npm run lint`、`npm run typecheck`、`git diff --check`：通过。
- 日志：`/tmp/yanlan-diary-unified-{browser,demo,contracts,lint,typecheck}.log`。

所有浏览器数据均为虚构。真实账号登录后调用模型/工具仍待人工验收。

## 已部署验证

前端代码提交：`35b54ce8baa268dd8e8a3ac509bfd64e940058f3`，已推送 `codex/yanlan-diary-live-v1`。不可变 release 为 `/home/codexdev/workspaces/yanlan-diary-live-releases/35b54ce8baa268dd8e8a3ac509bfd64e940058f3`，前一版 `4f0d455eefb55648dfe92ab17f891cce41ae7f75` 保留。

同一验收地址：**https://mods-buffalo-hometown-field.trycloudflare.com/**。

公网资源 SHA-256 与已提交源码一致；旧 `/legacy/manage.js`、`/legacy/constellation.css` 返回 404。未登录 session/agents 返回 401，外源写入返回 403，后端 readyz 200；登录页在 320/390/768/1280 宽度无横向溢出、无浏览器错误。没有使用真实账号自动登录，模型请求数为 0。证据：`/tmp/yanlan-diary-unified-public.log`。

更新只重启 `yanlan-diary-connected.service`；隧道未重启。Yanlan 后端/Worker 与 RikkaHub Gateway/Worker 的 ActiveState、MainPID、启动时间在部署前后逐字相同，证据为 `/tmp/yanlan-diary-unified-services-{before,after}.txt`。正式域名未切换。
