# 檐岚 Yanlan v0.2 · Gate 5 完成报告

- 日期：2026-08-23
- 分支：`codex/gate5-richtext`
- 独立 worktree：`D:\yannan\.worktrees\gate5`
- 范围：仅 Gate 5 客户端富文本渲染
- 明确未做：Gate 6、Provider、附件、多设备同步、PWA、Claude Code 后端、后端协议修改、部署、推送

---

## 1. 交付结果

Gate 5 的 15 项任务书复选框均已完成并回填。现有 `ui/v6.html` 的布局、浅色主题体系、三种中文字体选项、Spark 本地资源、手势解锁界面及原有交互保持不变；改动集中在消息正文渲染、本地静态依赖和浏览器测试。

核心文件：

- `ui/v6.html`：消息 raw state、SSE 节流/最终渲染、自动滚动与富文本样式集成。
- `ui/richtext.js`：安全 Markdown → DOMPurify → KaTeX/mhchem 渲染管线。
- `ui/vendor/`：固定版本运行时资源、中文字体和完整许可证文本。
- `ui/tests/gate5.browser.test.mjs`：使用本机 Chromium 浏览器的 Gate 5 自动化验收。

本实现从零接入公开依赖，没有复制 RikkaHub 的 AGPL-3.0 源码。

## 2. 数据与渲染管线

每个消息对象只保存一份 `rawContent`。历史消息、发送回显和 SSE 输出均从该字段渲染；复制、编辑、重试 API 也只读写该字段，不从 `innerHTML` 或 `textContent` 还原消息。

渲染顺序：

1. `markdown-it` 以 `html: false` 解析 raw 文本；支持标题、列表、引用、表格、任务列表、行内/围栏代码和链接。
2. 围栏代码由 highlight.js 按显式语言高亮，并生成本地复制按钮和语言标签。
3. Markdown 结果经 DOMPurify 的 HTML-only profile 净化；禁止 style、iframe、object、embed、form、图片、SVG、MathML 输入和危险属性。Gate 5 不启用 Markdown 图片，避免消息正文静默加载追踪像素；图片/附件 UI 仍留给 Gate 6。
4. 链接再执行协议白名单，只允许 HTTP、HTTPS、mailto 和安全相对地址；外链统一补 `target="_blank" rel="noopener noreferrer"`。
5. 在净化后的 DOM 文本节点上运行 KaTeX auto-render；支持 `$…$`、`$$…$$`、`\(…\)`、`\[…\]`，忽略 `pre/code`。
6. mhchem 随 KaTeX 本地加载，覆盖分子式、反应式、上下标、电荷和箭头。

KaTeX 使用 `trust: false`、`throwOnError: false`。单个公式错误保留原文/温和错误；渲染阶段异常会回退到已净化 Markdown，Markdown 阶段异常则使用 `textContent` 显示完整 raw 文本，消息不会空白。

## 3. SSE 性能与交互

- `text.delta` 只向 `rawContent` 追加，不直接拼 DOM。
- 使用 75ms 定时窗口和 `requestAnimationFrame` 合并渲染。
- `message.completed` 与 `generation.completed` 取消待执行任务并同步做一次完整最终渲染。
- 流式渲染检测当前选区；选区位于消息内时推迟临时重渲染，避免破坏选择。
- 滚动只在富文本真正更新后发生；用户离开底部 56px 即暂停跟随，回到底部恢复。
- 修复了“上滑前已排队的动画帧仍滚到底部”的竞态：动画帧执行时再次检查跟随状态。
- 表格、代码块、显示公式和长 URL 在气泡内独立横向滚动/换行，不扩大移动端页面宽度。

## 4. 固定本地依赖

运行时不访问 CDN。固定版本、用途与许可证详见 `ui/vendor/README.md`，完整许可证位于 `ui/vendor/licenses/`。

主要版本：markdown-it 14.1.0、markdown-it-task-lists 2.1.1、DOMPurify 3.2.6、KaTeX/mhchem 0.16.22、highlight.js 11.11.1、Lucide 0.383.0；三种中文字体也已本地化。所有 CSS 引用的字体资源均存在。

## 5. 测试命令与真实结果

安装固定测试依赖：

```powershell
npm ci --prefix ui/tests
```

浏览器验收：

```powershell
npm test --prefix ui/tests
```

真实结果（本机 Microsoft Edge：`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`）：

```text
PASS Markdown / fenced code / KaTeX / mhchem rendering
PASS XSS corpus: script / event attributes / javascript: / SVG / Math mix
PASS Unclosed Markdown fence and formula stay visible
PASS 75ms SSE throttle, raw buffer, selection guard, final full rerender
PASS Copy / edit / retry read only raw message state
PASS Auto-scroll pauses on user scroll-up and resumes at bottom
PASS Light theme and three local Chinese fonts
PASS 390x844 mobile layout: table/code/long URL containment
PASS No runtime CDN/external requests and no page errors

9 browser checks passed
```

额外复跑结果：

| 命令 | 真实结果 |
|---|---|
| `npm ci --prefix ui/tests` | 通过，exit 0；按 lockfile 安装 1 个测试包 |
| `node --check ui/richtext.js` | 通过，exit 0 |
| `node --check ui/tests/gate5.browser.test.mjs` | 通过，exit 0 |
| `npm run typecheck` | 通过，exit 0；未改后端协议且 TypeScript 回归为绿 |
| 本地 CSS 资源引用审计 | 365 个 vendor 文件；缺失 CSS URL 引用 0 |

测试过程记录：首轮自动滚动用例发现一个真实的排队动画帧竞态，修复后通过；并行 CPU 负载复跑时曾触发一次测试等待窗口抖动，测试改为最多 1 秒的条件轮询后，单独全量复跑稳定为 9/9、exit 0。即时断言仍证明 delta 不会绕过 75ms 节流直接更新 DOM。

## 6. 边界确认

- 未修改任何 API 路径、请求体、SSE 事件名或后端协议。
- 未新增 Provider、附件、同步、PWA 或 Claude Code 后端能力。
- 未部署、未推送、未创建 tag/release。
- 提交为本 Gate 的单一独立 commit；本报告与实现位于同一提交，最终 hash 以 `git rev-parse HEAD` 的交付输出为准。
