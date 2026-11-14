# Yanlan · 天空 Sky 记忆星图与手绘纸张卡片 UI 原型验收报告

- **日期**：2026-11-14
- **分支**：`antigravity/yanlan-sky-graph-prototype`（派生自 `docs/yanlan-sky-graph-ui-prototype-20261113` `1a4bd77`，基线为已发布功能线 `codex/yanlan-artifact-v11-fixes` `53fa4eb`）
- **状态**：**仅原型交付（Prototype Only）**，不合并、不部署、未触碰任何正式前端或后端代码。

---

## 1. 仓库基线与并行 PR 核查记录

开工前对 `maocomet/yanlan` 活跃分支、PR 与 UI 文件变更进行了完整排查：
- **已发布功能基线**：`origin/codex/yanlan-artifact-v11-fixes`（`53fa4eb5cef8177d6f86709cbf8aacc694e8f62e`）。`origin/dev`（`a383eb9`）仍停留在 2026-11-03，未误用 `dev`。
- **并行召回 PR 隔离情况**：
  - PR #27（`codex/yanlan-recall-bm25-shadow-v1`）：`ui/` 零改动，未合入本分支。
  - PR #28（`codex/yanlan-recall-reviewer-shadow-bcd`）：仅改动 `ui/diary/live.js` 与 `ui/diary/resources.js`，未改动 `ui/memory-scene.js` / `ui/diary/memory.css` / `ui/memory-layout.js`，未合入本分支。
- **正式代码零改动检查**：`git diff origin/docs/yanlan-sky-graph-ui-prototype-20261113 -- ui/ src/ drizzle/ apps/ deploy/ ops/` 为空，所有新增文件严格限制在 `reports/sky-graph-ui-prototype-20261113/` 下。

---

## 2. 自动化与交互验收清单（28/28 项通过）

测试脚本：[`demo/browser.test.mjs`](demo/browser.test.mjs)，在 Headless Chromium（`DPR=2`）下实测运行，原始数据见 [`verification-metrics.json`](verification-metrics.json)。

### 2.1 视口与响应式布局验收
| 视口尺寸 | 溢出检查 (`scrollWidth <= clientWidth` & `scrollHeight <= clientHeight`) | 节点与关联线全量绘制 | 12 点分页已移除 | 外网请求 / 报错 | 截图证据 |
| --- | --- | --- | --- | --- | --- |
| **360×780**（小屏手机） | 通过（`360×780`） | 25 点 / 20 边全绘 | 是 | 0 外网请求 / 0 报错 | [`screenshots/sky-360.png`](screenshots/sky-360.png) |
| **390×844**（主流手机） | 通过（`390×844`） | 25 点 / 20 边全绘 | 是 | 0 外网请求 / 0 报错 | [`screenshots/sky-390.png`](screenshots/sky-390.png) |
| **430×932**（大屏手机） | 通过（`430×932`） | 25 点 / 20 边全绘 | 是 | 0 外网请求 / 0 报错 | [`screenshots/sky-430.png`](screenshots/sky-430.png) |
| **1024×768**（宽屏/平板） | 通过（`1024×768`） | 25 点 / 20 边全绘 | 是 | 0 外网请求 / 0 报错 | [`screenshots/sky-1024.png`](screenshots/sky-1024.png) |

### 2.2 星图视觉与手势交互验收
- [x] **手绘小圆点与三色分类**：移除旧版 28px `✧` 字符星，采用 `3.2–6px` 手绘微瑕圆点 + 钢笔细描边（金色 `DAILY` `#d4ab55`、薄荷色 `AI_OPINIONS` `#3f9d90`、玫瑰色 `USER_OPINIONS` `#bb7398`）。
- [x] **44×44 CSS px 触控热区**：命中半径设为 `22px`（等效 `44×44 CSS px`），密集处取距离指尖最近节点（距离相同时按 ID 确定性决胜）。
- [x] **真实关联线与 Demo A 高亮风格**：仅绘制 fixtures 中明确存在的关联边（25 点样例共 20 条边，无空间邻近伪边）；常态 `rgba(84,104,128,0.46)` 清晰可见，选中/悬停时焦点节点、一跳邻居与直接相连边（`2px` 暖金墨色）置顶高亮，其余节点与边降暗但保持可读（见 [`screenshots/sky-390-highlight.png`](screenshots/sky-390-highlight.png)）。
- [x] **进场散开后静止 & 重复打开位置稳定**：首次进入执行一次 `1300ms` 轻缓散开动画后停止 `requestAnimationFrame`；确定性种子 + `localStorage` 缓存保证刷新重开坐标 100% 一致；模拟新增 1 条记忆时，原有 25 个节点坐标保持完全不变，仅新节点局部松弛。
- [x] **单指拖动 vs 轻点弹卡防冲突**：从节点上方起手单指拖动（移动 `> 8px`）平滑平移画布（实测位移 `57.7px`），`cardOpen === false`，不会误触打开卡片。
- [x] **双指捏合缩放**：双指 `PointerEvent` 捏合缩放顺畅（实测 `k: 2.36 -> 5.90`），手指抬起时锁定完成态直至全部手指离开，绝不误判为单击弹卡。
- [x] **适配全图 / 重置视图**：右下角提供 `＋`、`−`、`全图` 按钮（均 `≥44×44 CSS px`），点击 `全图` 或按数字键 `0` 平滑恢复全图适配视图。
- [x] **轻点直接打开卡片（选 A）**：单次轻点节点立即弹出手绘纸张记忆卡片，无需二次点击；打开卡片时保留选中高亮与当前缩放比例，关闭后平滑回到原相机位置并恢复焦点。
- [x] **键盘与无障碍支持**：画布聚焦后支持方向键在星点间按方位跳转并播报 `aria-live`（含标题、分类、关联数）、`Shift + 方向键` 平移、`+ / - / 0` 缩放与重置、`Enter / Space` 打开卡片、`Tab` 焦点环限制在抽屉内、`Escape` 关闭卡片并归还焦点。
- [x] **减少动态效果（`prefers-reduced-motion`）**：系统开启 `reducedMotion: 'reduce'` 或勾选原型开关时，`animating === false`，进场散开与抽屉动画全部立即跳过。
- [x] **完全离线运行**：配置严格 CSP（`connect-src 'none'`），测试全程外网请求数为 `0`。

### 2.3 手绘纸张记忆卡片验收
- [x] **层级重排且零功能删减**：见 [`screenshots/sky-390-card.png`](screenshots/sky-390-card.png) 与旧入口映射对照图 [`screenshots/sky-390-card-legacy-map.png`](screenshots/sky-390-card-legacy-map.png)。
  - 顶部显示分类色点、类型（事件/观点）、标题、记录日期与版本号；
  - 正文支持双击/回车编辑，长正文在抽屉内独立纵向滚动（`overscroll-behavior: contain`）；
  - 正文下方主操作行仅放高频的 **「编辑」「追加」**；
  - **「读取规则」** 改为清晰的三段式切换器（手动 `MANUAL` / 召回 `RECALL` / 必读 `ALWAYS`）并展示关键词；
  - **「关联记忆」** 默认折叠展开，平时仅展示关联列表供点击跳转，点击 **「管理关联」** 才显露各行的 `解除` 与 `建立关联 / 新建关联记忆`；
  - **「版本与历史」** 折叠区收纳修订记录、完整历史与恢复、追加历史；
  - **「整理」** 折叠区收纳低频的拆分与合并（重要记忆自动禁用拆分合并并提示）；
  - **「删除记忆」** 置于底部虚线分隔的独立危险区，带二次确认。
- [x] **演示模式诚实反馈**：所有修改/删除/关联操作均弹出明确的 `演示模式：没有保存，内容保持不变。` 状态提示，不伪造保存成功。

### 2.4 100 / 300 节点密集星图压力测试
- **100 节点 + 91 条关联边**（[`screenshots/sky-100-nodes-390.png`](screenshots/sky-100-nodes-390.png)）：首次布局计算 `48.6ms`（二次打开 `0ms`），连续缩放/平移平均单帧绘制 `1.06ms`（最大 `2.2ms`），无掉帧、无隐藏节点。
- **300 节点 + 292 条关联边**（[`screenshots/sky-300-nodes-390.png`](screenshots/sky-300-nodes-390.png)）：首次布局计算 `289.9ms`（二次打开 `0ms`），连续缩放/平移平均单帧绘制 `2.99ms`（最大 `6.1ms`），远低于 `16.6ms`（60fps）预算，全部节点与边在同一画布完整呈现。

---

## 3. 已知限制与未测试项（诚实披露）

1. **浏览器仿真 vs Android 真机**：本次所有触控、双指捏合与视口截图均在 Linux 环境下的 Playwright Headless Chromium（开启 mobile/touch 仿真，`DPR=2`）中完成，**尚未在物理手机或 Android WebView 真机上实测手指捏合阻尼与软键盘弹起手感**。
2. **仅静态虚构数据**：本轮严格遵守第一阶段边界，未连接真实后端 API，未验证真实用户在数百条记忆下的网络加载耗时与后端分页上限。
3. **待用户确认的设计项**：圆点精确半径（当前 `3.2–6px`）、关联线粗细与弧度、卡片按钮分组方式、背景四角淡云线装饰（可在左上角原型面板一键开关对比）、进场散开时长（当前 `1300ms`）均等待用户审阅确认后再进入第二阶段正式集成。
