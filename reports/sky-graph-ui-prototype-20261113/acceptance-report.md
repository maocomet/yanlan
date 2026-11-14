# Yanlan · 天空 Sky 记忆星图与手绘纸张卡片 UI 原型验收报告

- **日期**：2026-11-14（含用户评审后「移除画布内记忆标题」微调更新）
- **分支**：`antigravity/yanlan-sky-graph-prototype`（派生自 `docs/yanlan-sky-graph-ui-prototype-20261113` `1a4bd77`，基线为已发布功能线 `codex/yanlan-artifact-v11-fixes` `53fa4eb`）
- **对应任务书**：
  - [`docs/tasks/yanlan-sky-graph-ui-prototype-20261113.md`](../../docs/tasks/yanlan-sky-graph-ui-prototype-20261113.md)
  - [`docs/tasks/yanlan-sky-graph-label-free-20261114.md`](../../docs/tasks/yanlan-sky-graph-label-free-20261114.md)
- **状态**：**仅原型交付（Prototype Only）**，不合并、不部署、未触碰任何正式前端或后端代码。

---

## 1. 仓库基线与并行 PR 核查记录

开工前及微调前对 `maocomet/yanlan` 活跃分支、PR 与 UI 文件变更进行了完整排查：
- **已发布功能基线**：`origin/codex/yanlan-artifact-v11-fixes`（`53fa4eb5cef8177d6f86709cbf8aacc694e8f62e`）。`origin/dev`（`a383eb9`）仍停留在 2026-11-03，未误用 `dev`。
- **并行召回 PR 隔离情况**：
  - PR #27（`codex/yanlan-recall-bm25-shadow-v1`）：`ui/` 零改动，未合入本分支。
  - PR #28（`codex/yanlan-recall-reviewer-shadow-bcd`）：仅改动 `ui/diary/live.js` 与 `ui/diary/resources.js`，未改动 `ui/memory-scene.js` / `ui/diary/memory.css` / `ui/memory-layout.js`，未合入本分支。
- **正式代码零改动检查**：`git diff origin/docs/yanlan-sky-graph-ui-prototype-20261113 -- ui/ src/ drizzle/ apps/ deploy/ ops/` 为空，所有新增与修改文件严格限制在 `reports/sky-graph-ui-prototype-20261113/` 下。

---

## 2. 2026-11-14 用户反馈微调：移除星图画布内所有记忆标题

根据 `docs/tasks/yanlan-sky-graph-label-free-20261114.md`：
1. **画布零记忆标题（`demo/graph.js` & `demo/sky-graph-standalone.html`）**：
   - 彻底移除 `drawLabels()` 及画布内一切 `fillText / strokeText` 节点标题绘制逻辑；
   - 无论 25 / 100 / 300 节点规模，在常态空闲、鼠标悬停（hover）、键盘聚焦（focus）、点击选中（selected）、搜索命中高亮、双指/滚轮放大等任何状态下，**画布上只呈现三色手绘圆点与真实关联线，不出现任何记忆标题文字或原生 `title` 悬浮框**；
   - 单文件手机免服务预览版 [`demo/sky-graph-standalone.html`](demo/sky-graph-standalone.html) 已同步重新生成并经自动化测试验证。
2. **单击圆点直接弹卡显示完整标题**：
   - 轻点任一圆点立即打开手绘纸张记忆卡片，在卡片顶部清晰展示完整记忆标题、分类色点、正文、读取规则与关联/历史。
3. **保留搜索、记忆列表与无障碍播报**：
   - 顶栏搜索框输入关键词时，画布内匹配圆点保持明亮、非匹配圆点降暗，同时显示匹配条数；
   - 底部独立「记忆列表」继续显示完整记忆标题（并自动联动当前搜索词过滤），点击列表项即可定位并打开对应记忆卡片；
   - 键盘方向键在星点间移动焦点时，`[data-announce]`（`aria-live="polite"`）继续向屏幕阅读器播报节点完整标题、分类与关联条数。

---

## 3. 自动化与交互验收清单（37/37 项通过）

测试脚本：[`demo/browser.test.mjs`](demo/browser.test.mjs)，在 Headless Chromium（`DPR=2`）下通过 `CanvasRenderingContext2D.prototype.fillText / strokeText` 拦截器（Canvas Spy）与 DOM 检查实测运行，原始数据见 [`verification-metrics.json`](verification-metrics.json)。

### 3.1 视口、无标题画布与响应式布局验收
| 视口尺寸 | 溢出检查 (`scrollWidth <= clientWidth` & `scrollHeight <= clientHeight`) | 节点与关联线全量绘制 | 画布文字调用 (`canvasTextCalls`) / DOM 标题泄漏 | 12 点分页已移除 | 外网请求 / 报错 | 截图证据 |
| --- | --- | --- | --- | --- | --- | --- |
| **360×780**（小屏手机） | 通过（`360×780`） | 25 点 / 20 边全绘 | `0` 次 / 无泄漏 | 是 | 0 外网请求 / 0 报错 | [`screenshots/sky-360.png`](screenshots/sky-360.png) |
| **390×844**（主流手机） | 通过（`390×844`） | 25 点 / 20 边全绘 | `0` 次 / 无泄漏 | 是 | 0 外网请求 / 0 报错 | [`screenshots/sky-390.png`](screenshots/sky-390.png) |
| **430×932**（大屏手机） | 通过（`430×932`） | 25 点 / 20 边全绘 | `0` 次 / 无泄漏 | 是 | 0 外网请求 / 0 报错 | [`screenshots/sky-430.png`](screenshots/sky-430.png) |
| **1024×768**（宽屏/平板） | 通过（`1024×768`） | 25 点 / 20 边全绘 | `0` 次 / 无泄漏 | 是 | 0 外网请求 / 0 报错 | [`screenshots/sky-1024.png`](screenshots/sky-1024.png) |

### 3.2 星图视觉与手势交互验收
- [x] **手绘小圆点与三色分类**：移除旧版 28px `✧` 字符星，采用 `3.2–6px` 手绘微瑕圆点 + 钢笔细描边（金色 `DAILY` `#d4ab55`、薄荷色 `AI_OPINIONS` `#3f9d90`、玫瑰色 `USER_OPINIONS` `#bb7398`）。
- [x] **全状态画布无记忆标题**：Canvas Spy 实测在空闲、悬停高亮、双指放大、点选开卡、键盘聚焦、搜索过滤及 25/100/300 节点下，`fillText` 与 `strokeText` 调用次数均为 `0`，`.sky-stage` 内无任何节点标题文本或 `[title]` 属性。
- [x] **44×44 CSS px 触控热区**：命中半径设为 `22px`（等效 `44×44 CSS px`），密集处取距离指尖最近节点（距离相同时按 ID 确定性决胜）。
- [x] **真实关联线与 Demo A 高亮风格**：仅绘制 fixtures 中明确存在的关联边（25 点样例共 20 条边，无空间邻近伪边）；常态 `rgba(84,104,128,0.46)` 清晰可见，选中/悬停时焦点节点、一跳邻居与直接相连边（`2px` 暖金墨色）置顶高亮，其余节点与边降暗但保持可读（见 [`screenshots/sky-390-highlight.png`](screenshots/sky-390-highlight.png)）。
- [x] **进场散开后静止 & 重复打开位置稳定**：首次进入执行一次 `1300ms` 轻缓散开动画后停止 `requestAnimationFrame`；确定性种子 + `localStorage` 缓存保证刷新重开坐标 100% 一致；模拟新增 1 条记忆时，原有 25 个节点坐标保持完全不变，仅新节点局部松弛。
- [x] **单指拖动 vs 轻点弹卡防冲突**：从节点上方起手单指拖动（移动 `> 8px`）平滑平移画布（实测位移 `57.7px`），`cardOpen === false`，不会误触打开卡片。
- [x] **双指捏合缩放**：双指 `PointerEvent` 捏合缩放顺畅（实测 `k: 2.36 -> 5.90`），放大后画布依然零文字标签，且手指抬起时绝不误判为单击弹卡。
- [x] **适配全图 / 重置视图**：右下角提供 `＋`、`−`、`全图` 按钮（均 `≥44×44 CSS px`），点击 `全图` 或按数字键 `0` 平滑恢复全图适配视图。
- [x] **轻点直接打开卡片（选 A）**：单次轻点节点立即弹出手绘纸张记忆卡片并展示完整标题，无需二次点击；打开卡片时保留选中高亮与当前缩放比例，关闭后平滑回到原相机位置并恢复焦点。
- [x] **搜索、记忆列表与键盘无障碍支持**：
  - 搜索“薄荷”时画布高亮 3 个匹配圆点并显示 `找到 3 条`（画布文字调用 `0` 次），打开「记忆列表」显示对应 3 条记忆的完整标题；
  - 画布聚焦后按方向键切换星点时，`[data-announce]` 播报 `植物照顾宜少量多次，AI 观点，1 条关联。回车打开卡片。`（画布文字调用 `0` 次），按 `Enter` 直接打开对应卡片。
- [x] **单文件免服务版同步验证**：直接加载 `sky-graph-standalone.html?n=25` 实测 `canvasTextCalls === 0`，轻点节点立即打开卡片并显示完整标题。
- [x] **减少动态效果（`prefers-reduced-motion`）**：系统开启 `reducedMotion: 'reduce'` 或勾选原型开关时，`animating === false`，进场散开与抽屉动画全部立即跳过。

### 3.3 手绘纸张记忆卡片验收
- [x] **层级重排且零功能删减**：见 [`screenshots/sky-390-card.png`](screenshots/sky-390-card.png) 与旧入口映射对照图 [`screenshots/sky-390-card-legacy-map.png`](screenshots/sky-390-card-legacy-map.png)。
  - 顶部显示分类色点、类型（事件/观点）、完整标题、记录日期与版本号；
  - 正文支持双击/回车编辑，长正文在抽屉内独立纵向滚动（`overscroll-behavior: contain`）；
  - 正文下方主操作行仅放高频的 **「编辑」「追加」**；
  - **「读取规则」** 改为清晰的三段式切换器（手动 `MANUAL` / 召回 `RECALL` / 必读 `ALWAYS`）并展示关键词；
  - **「关联记忆」** 默认折叠展开，平时仅展示关联列表供点击跳转，点击 **「管理关联」** 才显露各行的 `解除` 与 `建立关联 / 新建关联记忆`；
  - **「版本与历史」** 折叠区收纳修订记录、完整历史与恢复、追加历史；
  - **「整理」** 折叠区收纳低频的拆分与合并（重要记忆自动禁用拆分合并并提示）；
  - **「删除记忆」** 置于底部虚线分隔的独立危险区，带二次确认。
- [x] **演示模式诚实反馈**：所有修改/删除/关联操作均弹出明确的 `演示模式：没有保存，内容保持不变。` 状态提示，不伪造保存成功。

### 3.4 100 / 300 节点密集星图压力测试
- **100 节点 + 91 条关联边**（[`screenshots/sky-100-nodes-390.png`](screenshots/sky-100-nodes-390.png)）：`canvasTextCalls = 0`，首次布局计算 `64.5ms`（二次打开 `0ms`），连续缩放/平移平均单帧绘制 `0.93ms`（最大 `1.1ms`），无掉帧、无隐藏节点。
- **300 节点 + 292 条关联边**（[`screenshots/sky-300-nodes-390.png`](screenshots/sky-300-nodes-390.png)）：`canvasTextCalls = 0`，首次布局计算 `321.9ms`（二次打开 `0ms`），连续缩放/平移平均单帧绘制 `2.41ms`（最大 `3.8ms`），远低于 `16.6ms`（60fps）预算，全部节点与边在同一画布完整呈现。

---

## 4. 已知限制与未测试项（诚实披露）

1. **浏览器仿真 vs Android 真机**：本次所有触控、双指捏合与视口截图均在 Linux 环境下的 Playwright Headless Chromium（开启 mobile/touch 仿真，`DPR=2`）中完成，**尚未在物理手机或 Android WebView 真机上实测手指捏合阻尼与软键盘弹起手感**（可下载单文件 [`demo/sky-graph-standalone.html`](demo/sky-graph-standalone.html) 在真机浏览器直接体验）。
2. **仅静态虚构数据**：本轮严格遵守第一阶段边界，未连接真实后端 API，未验证真实用户在数百条记忆下的网络加载耗时与后端分页上限。
3. **等待用户最终确认**：请确认移除画布标题后的星图视觉、圆点与线条比例、以及卡片交互是否满意；确认前不进入第二阶段正式 UI 集成。
