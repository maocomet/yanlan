# Google OAuth 回调补充验收 · 2026-11-30

AGY 在原始 UI/OAuth 任务发布后继续修复回调，在 verbose 测试阶段耗尽额度。接手时工作树位于 fix/mcp-oauth-state-persistence-20261130，基线 fe10fde，15 个文件已暂存。原发布的验收、截图及限制保存在同目录 acceptance.md。沿用该工作树，AGY 的 tmux 会话保留。

AGY 的排查记录显示那次 Google 授权已保存凭据，后续访问一次性回调显示失效。仅凭这段记录无法确定重复请求的发起者。另一次测试连接 HTTP 400 属于后续 MCP 握手，本次没有进行真实账号复测。

## 改动

- 0051 新增临时授权表，保存 state 与 code 的哈希及加密的 PKCE verifier。获取回调处理权时原子取出并清除 verifier。应用实例通过 PostgreSQL 共享状态。
- 生产路径在同一事务中提交授权凭据、审计与完成状态。数据库提交失败时均可回滚。相同浏览器回调在短时间内可得到已完成结果，JSON 接口及不同 code 仍维持严格一次性语义。
- 成功的浏览器请求收到 303 跳到无查询参数的完成页，可安全刷新。HEAD 返回 405。错误页提供重新发起授权的提示。
- PWA 与 Android 沿用现有 MCP 界面，清理轮询监听，Android 返回时刷新 OAuth 状态。新增 CATEGORY_BROWSABLE 用于系统浏览器跳转。

## 实际验证

| 环境 | 证据 |
|---|---|
| 接手后的本地隔离库与模拟服务 | 15 套 MCP / 审批测试串行执行，119/119 通过 |
| 最终事务修改后 | 3 套 OAuth 服务、OAuth 路由及助手映射测试，26/26 通过。包含进程实例更换、并发重复回调仅换票一次、HTML 303、JSON 重放拒绝、HEAD 不消费 state、注入提交失败后凭据及完成时间均为空 |
| 最终代码 | npm run build、build:scripts、lint 成功。合并提交与测试提交树内容一致 |
| 隔离迁移 | journal 0000 至 0051 连续；空库、幂等、0010、v0.1、0012 升级通过；108 表、45 个关键索引、38 个关键 CHECK。验证器部分固定日志标签仍写 0047 |
| 真实 Chromium + fixture | 360、390、430、1280 CSS px，390px 弹层占比 0.64，审批提交 2 次，6 张截图，页面错误 0。复用原版面截图，不以此作为真机返回验收 |
| Android 本地 | sync 打入 243 项资源，10 个 Node 测试及 6 个 Python 测试通过 |

## 验收边界

真实 Google 同意页、生产换票、Gmail MCP 握手及收发邮件、实体 Android 覆盖升级及外部浏览器返回、真实 FCM 投递和其他线上 MCP 的实际工具调用均未在本轮执行。未导入真实聊天、记忆或附件到测试环境。全量旧 UI 脚本的历史超时见原始验收报告。本次未重跑该全量脚本。

## 后续发现工具 HTTP 400

收到用户追加反馈后，用完全相同的匿名 JSON-RPC 请求对照访问 Google 官方 Gmail MCP。server/discover 和 tools/list 在缺少 Mcp-Method 时均返回 HTTP 400、JSON-RPC -32020 Header mismatch；仅补齐请求头，两者均为 HTTP 200。用最终编译的 McpClientService 直接访问官方公网端点，成功解析 30 项工具且全部具名。此次公开目录共一页，无需访问任何邮箱。

2026-07-28 分支现在为每次请求生成与正文一致的 Mcp-Method，并为 tools/call 生成 Mcp-Name；用户自定义 header 大小写不会覆盖该路由信息。旧版 initialize 协议保持原行为。测试服务校验请求头与正文一致，覆盖握手、目录及调用；工具调用测试仅在 fixture 中执行。[MCP 官方规范发布说明](https://blog.modelcontextprotocol.io/posts/2026-07-28/)

目录可见性与工具执行权限分别验证。公开目录成功无法证明真实账号的邮件权限或工具调用成功。Google 要求 Workspace MCP 所用 OAuth 客户端标记为 AI-powered agent，旧版设置教程遗漏了这项。若后续真实工具调用出现权限错误，可核对该选项、API 启用和对应 scope。[Google Gmail API 发布说明](https://developers.google.com/workspace/gmail/release-notes)
