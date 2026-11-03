# 聊天 UI 第一轮改版与 MCP 入口补漏

日期：2026-10-16。应用提交：`82a43cb`，分支 `codex/yanlan-v0.3`。本轮完成后停止，不进入下一轮。

验收地址：https://delete-kodak-pubs-shine.trycloudflare.com/app/ 。本轮仅更新 CC 独立验收实例，正式域名、原 Yanlan、RikkaHub Claude P 均未修改。账号与现有验收数据保留。

## 本轮实现

1. **发送/停止同一个按钮**：保持原 31×31 尺寸和位置，移除输入框下的独立停止行。发送请求期间暂禁用，取得 Generation ID 后显示 X；点击调用原 `/generations/:id/abort`。停止中禁止重复点击，停止失败恢复 X 供重试，收到终态后恢复发送。Enter 不会意外取消生成，中文输入法组合键不触发发送。
2. **状态绑定**：复用原附件发送、幂等键、Web Locks、跨窗口通知及 SSE。增加每会话发送锁，固定发送时的会话身份；旧会话流结束不会重置新会话的停止按钮。没有更改模型协议或消息 Schema。
3. **公开思考/摘要**：仅已有非空公开内容显示“它在想…”按钮，位于对应助手头像旁。默认收起，点击在正文上方展开，再点收起；细字、无外围边框，使用轻量 CSS 网格高度/透明度过渡。流式更新保留展开状态，支持历史消息及系统减少动态效果。内容以 textContent 渲染，不补造内部推理。
4. **动效入口**：删除独立“动效”按钮；星空、Spark、其他动画保留，继续尊重系统减少动态效果和已保存偏好。
5. **Spark**：将现有唯一 Spark 节点停靠在聊天顶栏右侧，复用原播放器、显示开关、点击和键盘互动。聊天内固定停靠防止拖到正文或输入框上，回首页恢复原拖动位置。没有新建另一套 Spark。

## 用户追加指出的 MCP 入口补漏

上一轮的加密 Header 编辑器只在星空工作台接通，普通设置页仍只有 Token，确实漏接了常用入口。本轮按用户后续指正一并修复：

- 设置 → MCP 连接 → 新增：直接显示 Header Name / Header Value，可添加或移除多组。
- 已有连接展开后点击“自定义请求头”，直达同一个加密编辑器并选中该连接；不另造后端实现。
- 新建后先保存 Header，再测试连接；Header 保存失败会提示连接已创建，重试不重复建连接。
- Header 值提交后清空，重新读取只显示名称与已配置状态；退出会清除未提交的敏感值。自定义 Authorization 与内置 Bearer Token 不能同时使用。
- 没有修改 MCP 协议、数据库或现有服务端加密与请求头校验规则；联系人、记忆、Provider 业务未改。

## 修改文件

| 文件 | 变化 |
|---|---|
| `ui/v6.html` | 聊天组件、思考展开、原停止接口绑定、Spark 停靠；普通 MCP 表单入口 |
| `ui/app.js` | 原附件发送状态与会话锁、发送/停止分派、Spark 开关及页面绑定、敏感输入清除 |
| `ui/constellation.css` | 同位置按钮图标、无边框思考过渡、顶栏 Spark 布局 |
| `ui/constellation.js` | 移除动效按钮，保留星空和减少动态效果监听 |
| `ui/manage.js` | 支持从普通设置直达指定 MCP 的现有 Header 编辑器 |
| `ui/sw.js` | PWA shell 升到 0.3.3，配合页面资源版本更新 |
| `ui/tests/gate6.browser.test.mjs` | 原回归及发送/停止、流式思考、跨会话、Spark、窄屏验证 |
| `tests/browser/v03.browser.mjs` | 更新思考选择器，增加普通 MCP 入口的真实 HTTP/DB 验证，截图另存 |

## 检查与结果

- `npm run build`：通过。
- `npm run lint`：通过。
- `node ui/tests/gate6.browser.test.mjs`：**38 项通过**，包括双窗口只发一次、发送中防重、X 停止实际发送 abort HTTP 请求、失败重试、停止中重复点击、完成/中止/错误恢复、旧会话终态不干扰当前按钮、公开思考折叠与流式安全渲染、减少动态效果、Spark 点击/键盘互动与 320/390/1280 宽度无重叠。
- `node ui/tests/gate5.browser.test.mjs`：**9 项通过**，富文本、中文字体、Markdown、公式和窄屏回归。
- `TEST_DATABASE_NAME=yanlan_v03_test TEST_DATABASE_URL='postgresql:///yanlan_v03_test?host=/tmp/yanlan-v03-pg' npx vitest run tests/generation-abort.test.ts tests/generation-abort-race.test.ts tests/tool-call-abort.test.ts --retry=0`：**15 项通过**，在隔离 PostgreSQL 和虚构上游验证真实停止路由、运行时取消、工具中止、幂等和竞态终态唯一。
- `YANLAN_SCREENSHOT_DIR=reports/chat-ui-round1/screenshots node tests/browser/v03.browser.mjs`：**通过**，真实应用 HTTP/数据库、手机/桌面界面、公开摘要聊天及普通设置页新建双 Header、保存、重新打开遮蔽值验证；上游全部为虚构，不调用真实模型。

数据库验证初次因沙盒测试进程退出而未连接成功；改为有一小时上限、仅 Unix socket 的任务独立 systemd 测试集群后，相关 15 项和浏览器集成测试通过。没有拿正式数据库测试，也没有绕过沙盒审批。

截图中的对话、记忆、Key/Header 示例均为虚构。截图：[聊天展开状态](screenshots/phone-chat.png)、[普通 MCP 入口到加密编辑器](screenshots/phone-mcp-entry-fix.png)。

## 部署与人工验收

更新前确认验收库没有进行中的 Generation，并完成验收库及私有文件备份、独立恢复验证。备份目录为 `/var/backups/yanlan-v03/20261016T111146Z`（root 私有）。新版本沿用原数据库和账号，不清空用户测试成果，不执行 migration。上一 release 保留，回滚可恢复原 release 链接、同步 BUILD_ID 并只重启本轮验收服务。

部署后 `/readyz` 返回 200，`/meta` 为 `82a43cb5fd5a710c69c1ac65787cd6659ed0ca21`，六个前端文件与源码 hash 一致；原 CC Yanlan 及 RikkaHub Claude P 的 PID 未变化。本轮临时数据库单元已停止，验收版继续运行。

浏览器若仍显示旧页面，请刷新；若 PWA 弹出更新提示，在当前回复完成后应用更新，无需清除站点数据。

请人工确认：手机真机的 X 按钮手感、真实模型停止响应时间、实际提供公开内容的模型思考展开体验、Spark 互动及键盘弹出时的布局。没有公开思考的模型不显示入口。真实收费模型调用为 0；自动化停止链路通过不等于每个真实模型账号已验证。
