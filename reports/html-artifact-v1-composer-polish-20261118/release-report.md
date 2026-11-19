# Yanlan HTML Artifact V1 + 聊天 Composer 三项修复 · 发布报告

- **发布状态**：**DEPLOYED**（正式 PWA 纯前端受控上线）
- **发布时间**：2026-11-19 UTC（任务日期：2026-11-18）
- **正式站点**：`https://miao.maomao.im`
- **基线整合分支**：`codex/yanlan-development-release-guide`（基线 SHA：`2080e5c21102e39189e75e1ae9b0011d1cf97ea3`）
- **任务书来源**：`maocomet/yanlan` PR #38（`docs/yanlan-html-artifact-v1-composer-polish-20261118`，SHA：`1e742f01cb657e7aea0b36e59c7f0b6d37151b93`）
- **实现分支**：`antigravity/html-artifact-v1-composer-polish`

## 1. 实际运行版本（构建 SHA 与报告提交分开记录）

| 组件 | 实际运行 SHA | 本轮是否变更 | 说明 |
|---|---|---|---|
| **正式 PWA 前端** | `82f21dfdcfad79f688e42905797f3f0e57aea18d` | 是（纯前端更新） | 新不可变静态构建；旧版 `77e4b6c67ef47fcc80af2b5649f68b4e81e8fc05` 完整保留用于即时回退 |
| **后端服务** | `77e4b6c67ef47fcc80af2b5649f68b4e81e8fc05` | 否（PID 未变化） | 零后端代码改动、零重启、零数据库迁移 |
| **自有 Claude P Worker** | `fe28e6d682874964936badb8be12955f5fdd7c4e` | 否（PID 未变化） | 零改动、零重启 |
| **共享 PostgreSQL / PDF 渲染器 / 隧道** | 保持原状 | 否（PID 未变化） | 未重启，未清空或修改任何真实聊天、记忆、附件、草稿或 Session |

> 说明：本报告及其附带截图的后续文档提交 SHA 仅记录验证与上线证据，不冒充上述实际部署的业务构建 SHA（`82f21dfdcfad79f688e42905797f3f0e57aea18d`）。

## 2. 本轮变更内容与文件清单

### 2.1 HTML Artifact V1（主任务）
- 新增独立模块 `ui/diary/html-artifact.js`、`ui/diary/html-artifact.css`，并在 `ui/diary/serve.mjs`、`apps/android-client/scripts/bundle-assets.mjs` 注册资源；在 `ui/richtext.js`、`ui/paper-stream.js`、`prototypes/diary-v1/app.js`、`ui/diary/live.js`、`ui/diary/voice.js` 做最小挂钩。
- **体验与功能**：
  - AI 在正常聊天消息中输出闭合的 ```` ```html ```` 围栏代码块（完整 HTML 文档或几行自包含片段）时，自动渲染符合纸张/手绘风格的作品卡片：自动提取 `<title>`（默认「HTML 作品」）、`预览 | 代码` 切换、`复制`、`下载`。
  - 默认展示独立 `iframe` 中的真实 HTML/CSS 渲染；随时切回语法高亮代码视图且不重建 `iframe`；复制与下载（UTF-8，安全 `.html` 文件名）始终保留**原始完整 HTML 字符串**，不从预览 DOM 回读。
  - 普通 Markdown（段落、列表、表格、KaTeX 公式、Python/JS/CSS 围栏、行内 HTML、嵌套在 Markdown 围栏中的 `html`、无 HTML 标签的说明文本）保持原渲染与原复制按钮；每条消息支持多张独立卡片不串状态。
  - **流式与大内容保护**：生成中或围栏未闭合时保持安全代码视图、绝不逐 token 创建 `iframe`；回复完成后平滑升级为预览。超长代码（> 64K 字符）跳过同步 `hljs` 高亮防止卡顿；超大 HTML（> 256 KiB）降级为安全代码视图并明确提示，复制与下载仍保留完整源码。
- **安全边界**：
  - 父站 CSP 保持 100% 严格不变；`YanlanRichText` 的 `html: false` 与 DOMPurify 净化规则不变。
  - 预览使用 `<iframe sandbox="" referrerpolicy="no-referrer">`（无 `allow-scripts`、无 `allow-same-origin`、无表单/弹窗/顶层导航权限），同时在仅用于预览的 `srcdoc` 头部注入严格 `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src 'none'; connect-src 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; form-action 'none'; base-uri 'none'">`，并在预览前移除 `<script>`、`on*` 事件属性、`javascript:`/`vbscript:`、`<base>`、`<meta http-equiv="refresh">`、外链 `<link>`/`<img>`/CSS `@import`/外部 `url()`、嵌套 `<iframe>` 与外链跳转，同时向用户展示清晰限制提示。

### 2.2 聊天输入框三项 UI 修复
- **移除底部浅绿多余横线**：实测确认来源于 `prototypes/diary-v1/style.css` 的 `.composer form::after`（3px 浅绿 SVG 手绘底线）与 `ui/diary/voice-input.css` 中圆角边框叠加。在 `ui/diary/voice-input.css` 明确取消 `.composer.voice-composer form::after`（`content: none; display: none`），保留唯一完整圆角外框与所有内部按钮；同步确保 `.voice-mode` 正确折叠文字表单。
- **更宽、更矮且支持多行增长**：消除移动端 `.composer`（23px）与 `.voice-composer`（12px）的左右边距叠加，390px 视口下表单宽度由 **320px → 366px**（+46px），默认空框单行高度由 **116px → 88px**（-28px）；按钮保持 **44×44 CSS px** 触控热区；同步修复 `.composer textarea` 继承 `flex: 1` 导致在纵排 `.voice-composer form` 中多行无法增高的问题（改为 `flex: 0 0 auto`）。
- **输入字号实时跟随「外观 → 字体大小」**：将 `.composer textarea` 与 `::placeholder` 绑定至 `var(--chat-font, 16px)`，并在 `applyAppearance()` 中联动 `fitComposer()`，验证 12 / 16 / 22 / 28px 实时同步、重载持久化且不改变按钮图标尺寸。

## 3. 验证结果与证据矩阵

| 验证项 | 验证类型 | 结果 | 证据 |
|---|---|---|---|
| 前端 JS 语法检查（7 文件） | 自动检查 | 通过 | `node --check` 全部通过 |
| 单元与回归测试（11 项） | 自动单测（Node） | 通过（11/11） | `tests/html-artifact.unit.test.mjs`、`ui/diary/phase1-perf.test.mjs`、`ui/diary/phase1-audit-deep.test.mjs` |
| 全仓代码规范检查 | ESLint | 通过（0 错误） | `npm run lint` |
| 真实连接前端完整验收（41 项） | 真实 Chromium + mock 后端 | 通过（41/41，0 页面错误） | `tests/browser/html-artifact-composer.browser.mjs`、`browser/evidence.json` |
| 安全隔离实测（脚本/DOM/外链/同源 API） | 真实 Chromium 网络与事件拦截 | 通过（0 外发、0 同源泄漏） | `browser/artifact-security-390.png`、`browser/evidence.json` |
| 响应式与对比截图（360/390/430/1024px、暗色、大字号、语音模式） | 真实 Chromium 视觉复核 | 通过（0 水平溢出） | `browser/composer-zoom-before-390.png`、`browser/composer-zoom-after-390.png`、`browser/artifact-composer-{360,390,430,1024}.png`、`browser/chat-font22-390.png`、`browser/composer-voice-mode-390.png` |
| 正式站点公网发布后核验 | 公网 HTTPS + 真实 Chromium（未登录边界） | 通过 | `production-deployment.json`（确认 `?rev=82f21dfd...`、SW revision 一致、CSP 不变、`/api/v1/conversations` 401、`YanlanHtmlArtifact` 加载正常） |
| 真实手机端登录态验收 | **待用户手机验收** | 待验收 | 见第 5 节验收步骤 |
| Android WebView 真机下载 | **Android 真机未测** | 未验证（已降级提示） | 未构建/重签 APK；WebView 内点击下载给予清晰复制/PWA 回退提示 |

## 4. 风险、限制与数据保护确认

- **轻量发布与数据保护**：遵循 `docs/development-and-release.md`，本次纯前端静态更新未新建全量数据库/附件备份，未执行数据库迁移或恢复演练；上线前已核验当日既有备份目录存在且无活跃生成任务（活跃生成数 = 0）；仅切换前端服务，未重启后端、Worker、PostgreSQL、PDF 渲染器或隧道，未调用任何付费模型（`paid_calls = 0`）。
- **V1 已知限制**：
  1. 预览沙箱默认禁用 JavaScript 与外部网络资源（如外链 CDN 字体/样式/图片），并在卡片底部如实提示；用户可切换「代码」或「下载」获取 100% 完整原始 `.html` 文件本地打开。
  2. Android App（WebView）未在本轮修改原生下载桥接，检测到原生容器时点击「下载」将提示改用「复制」或在浏览器 PWA 中下载。

## 5. 缓存刷新、手机验收步骤与回退方式

- **缓存刷新**：站点 HTML 与 `/pwa/sw.js` 均为 `no-store`，静态资源已带 `?rev=82f21dfdcfad79f688e42905797f3f0e57aea18d` 不可变版本号。手机 PWA 重新下拉刷新或彻底关闭后重新打开一次即可加载新版。
- **手机端简短验收步骤**：
  1. 打开任意聊天，确认底部输入框只有一圈完整圆角外框（无底部浅绿多余横线）、比此前稍宽稍矮，点击麦克风切到 `speak` 再切回文字，草稿保留。
  2. 进入「外观 → 字体大小」调整字号（如 20 或 22），回到聊天确认输入框文字和占位提示同步变大且按钮不变形。
  3. 让伙伴输出一段带 `<style>` 的 ```` ```html ```` 卡片代码：流式生成时保持代码视图，完成后自动呈现真实排版预览；依次测试「代码 / 预览」切换、「复制」和「下载」。
- **前端回退方式**：上一版不可变前端构建（`77e4b6c67ef47fcc80af2b5649f68b4e81e8fc05`）与原服务配置均完整保留。如需回退，仅移除本次前端 drop-in 配置并重载重启前端静态服务即可原子切回 `77e4b6c67ef47fcc80af2b5649f68b4e81e8fc05`，不影响后端、Worker 或任何新增聊天数据（绝不回滚数据库）。
