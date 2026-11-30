# MCP OAuth、2026-07-28 协议与 UI 改版 — 验收报告（2026-11-30）

## 1. 自动化验证矩阵（合并提交 `603728ba69cd6c5896ff7c434d1b92c21cd0b1d7` 前终验）

| 检查项 | 执行命令 | 结果 | 关键实测摘要 |
|---|---|---|---|
| TypeScript 类型检查 | `npm run typecheck` | **通过（退出码 0）** | `tsc -p tsconfig.json --noEmit` 零错误 |
| ESLint 静态检查 | `npm run lint` | **通过（退出码 0）** | `eslint .` 0 errors, 0 warnings |
| 服务端与脚本构建 | `npm run build && npm run build:scripts` | **通过（退出码 0）** | 入口校验、`v0.1` provenance（5 文件字节一致）、release layout 全过 |
| 数据库迁移一致性 | `node --env-file=.env dist/scripts/verify-migrations.js` | **通过（退出码 0）** | journal `0000~0050` 连续；空库/幂等、`0010`、`v0.1`、`0012` 升级路径均达 107 表 + 43 关键索引 + 34 关键 CHECK |
| 15 套 MCP / 审批后端 Vitest | `node --env-file=.env node_modules/vitest/vitest.mjs run tests/mcp-*.test.ts tests/tool-approval*.test.ts`（显式指定 15 文件） | **通过（15/15 文件，117/117 用例）** | 含新增 `tests/mcp-preregistered-oauth.test.ts`（4/4）与 `tests/mcp-stateless-elicitation.test.ts`（3/3）及全量既有 MCP/Bridge/Approval 套件 |
| 资源页按需导航回归 | `node ui/diary/resource-navigation.test.mjs` | **通过（退出码 0）** | `mcp_reads: 1`，进入 `#servers` 未额外提前请求配置接口，`browser_errors: 0` |
| MCP 表单安全与加载回归 | `node ui/diary/mcp-loading.test.mjs` | **通过（退出码 0）** | 挂起/失败禁止编辑覆盖、测试按钮可用、不回显密文、320/390/768px 零横向溢出、`browser_errors: 0` |
| 本次改版全项 Playwright 验收 | `node tests/browser/mcp-oauth-ui-20261130.browser.mjs` | **通过（退出码 0）** | `viewports_checked: [360,390,430,1280]`、`sheet_ratio_390: 0.64`、`decision_posts: 2`（含防连点）、XSS 零执行、Android Back(`dialog.close()`) 清空密文、生成 6 张截图、`page_errors: 0` |
| 聊天性能与稳定性回归 | `node --env-file=.env tests/browser/chat-performance-preview12.browser.mjs` | **通过（14/14 断言）** | 含 `short_10`/`medium_100`/`long_1200`、360/390/430/1024px 零溢出、`Zero page errors` |
| Android 资源同步与单测 | `cd apps/android-client && npm run sync && npm test` | **通过（退出码 0）** | 打包 243 项本地离线资源；Node 单测 10/10（含 `/oauth`/`/oauth-meta`/`/tool-approvals`/`/config` 禁止离线缓存）+ Python APK 报告单测 6/6 |
| Android 固定签名 CI 构建 | GitHub Actions Run [`#46359535052`](https://github.com/maocomet/yanlan/actions/runs/46359535052) | **通过（`success`）** | 在 `headSha=603728ba69cd6c5896ff7c434d1b92c21cd0b1d7` 执行 `:app:testDevelopmentDebugUnitTest`、`:app:lintPreviewRelease`（含 `NetworkPolicyTest`）、`:app:assemblePreviewRelease` 及证书指纹校验 |

---

## 2. 对已有历史测试与局限的客观记录

- **`ui/diary/browser.test.mjs` 现状说明**：
  - 本次已按新弹窗结构更新了 `ui/diary/browser.test.mjs` 的 MCP 编辑流（切换 `#sheet[data-kind="mcp-editor"]`、添加 `/oauth-meta`/`/oauth/config`/`PUT /config` Mock 与 `#sheet [data-close]`）。
  - 执行全量 `node ui/diary/browser.test.mjs` 时，在 **第 1019 行** 既有聊天流程处超时（先于 MCP 章节执行）：`locator('发送消息')` 超时，经诊断（`GEN: { aria: '更多功能', genSize: 0 }`）为合入的 `ui/diary/call.js:298`（空输入框态下将 `.send` 按钮 `aria-label` 设为“更多功能”）与该旧脚本中 22 处未同步更新的 `getByLabel('发送消息')` 等待断言之间的**基线既有不一致**，非本次 MCP 改动引入；本轮按最小改动原则未篡改无关通话逻辑或整份旧脚本非 MCP 用例。
- **尚未在真实外部账号 / 真机上完成的人工验收项**：
  1. **真实 Google 账号 OAuth 浏览器授权与回调换取 Token**：需由用户在生产域名（`https://miao.maomao.im/`）填写真实 Google OAuth Client ID 并亲自完成 Google 同意页登录授权后实测（开发与验收过程严禁使用或录入真实私人凭据与邮箱）。
  2. **真实 Gmail MCP 收发邮件与线上 MRTR 表单审批往返**：后端协议客户端与前端审批卡片均通过本地 HTTP Mock 与协议契约测试；`gmailmcp.googleapis.com` 公网仅只读探测了 PRM（HTTP 200）、Google OpenID 发现及 `server/discover`（返回 `supportedVersions: ["2026-07-28", ...]`），未实际触发邮件读取或外发。
  3. **Android 实体真机安装、Preview 13 -> Preview 14 覆盖升级与外部 Chrome Custom Tab / 系统浏览器跳转回调**：已在模拟器规则单测与 CI Gradle 构建验证，需用户在真机安装 APK 后实测 `openExternalUrl` 跳转浏览器完成 OAuth 授权后返回 App 自动刷新状态。
