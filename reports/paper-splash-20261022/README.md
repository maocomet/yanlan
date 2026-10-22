# 纸面开屏动画接入与验收

2026-10-22。功能分支 `codex/yanlan-paper-splash`；基于新版发布分支 `5375759`，包含上一轮 API/Claude P 修复。仅从 `dev` 的 `9481f13` 取入 `docs/yanlan-splash-for-codex.md`，没有合入旧 dev 代码。说明文件 Git blob 与原件一致：`2b5662c08e3e2b54f2bfbf1a17aa2a820297dfae`。

## 实现

- 将说明中的 CSS、内联 SVG、`ylSplash()` 原函数接入真实连接版入口 `ui/diary/serve.mjs`。SVG 与 JS 原函数逐字保留，测试直接对照说明文件验证。
- 原动画 CSS 只调整说明允许的两处：背景 `#f5f5f2` 对齐首页；层级从600改为1200，覆盖已有Spark。飞檐、风铃、猫猫、星星、雾、颜色及各自关键帧和时长未改。
- 原定2500ms播放、500ms淡出/520ms移除；系统减少动态效果时静态显示700ms后淡出。点击任意处或键盘Enter/空格跳过。按说明使用sessionStorage的`yl-splash`标记，同标签页会话不重播；存储不可用时原函数安全容错。
- 动画下方12px小字，显示真实打开、读取伙伴/设置、恢复聊天、登录或准备完成状态，不伪造百分比。不再显示旧开屏标题“小屋的灯还亮着”，不影响首页本来的问候文案。
- 动画结束而资料未读完时，只保留轻量加载提示；没有额外固定等待。淡出期间隐藏底层重复加载文字，避免出现两行重叠提示。
- 正常加载没有重新加载按钮。实际初始化或关键脚本失败后，显示失败提示、重新加载和既有本机诊断入口，保留聊天/草稿。动画JS/CSS自身下载失败时安全跳过装饰，避免永久遮挡正常应用；关键连接模块失败不会落入静态示例数据。
- 动画显示期间阻止底层误操作，淡出开始即恢复交互，移除后清理观察器。原登录、首屏路由和聊天恢复保持原有业务逻辑。

## 文件

- `docs/yanlan-splash-for-codex.md`：用户原始接入说明。
- `ui/diary/splash.{html,css,js}`：原始动画及外层加载/失败/键盘适配。
- `ui/diary/serve.mjs`：开屏HTML注入、独立资源和版本缓存。
- `ui/diary/live.{js,css}`：真实加载状态及失败样式。
- `prototypes/diary-v1/app.js`：共享渲染器的初始化/完成挂接，仅连接版启用保护。
- `ui/diary/splash-browser.test.mjs`：23项真实Chromium专项检查及虚构截图。
- `ui/diary/browser.test.mjs`：登录测试先跳过新的开屏，继续原163项回归。
- `.github/workflows/diary-splash.yml`：仅前端检查，无数据库、模型、部署或Android构建。

## 测试证据

本地 `npm run lint`、`npm run typecheck` 通过。`node --test ui/diary/cache.test.mjs ui/diary/diagnostics.test.mjs ui/diary/diagnostics-hooks.test.mjs` 11项通过。`node ui/diary/splash-browser.test.mjs` 23项通过；`node ui/diary/browser.test.mjs` 163项通过，无正常启动JS错误。

CI [39748234379](https://github.com/maocomet/yanlan/actions/runs/39748234379) 全部通过，对应 `f29a2f7dbe2dda469368e65fd8c0fddfab87302e`。包含相同23项开屏、11项前端基础和163项聊天回归，以及资源导航专项；不是仅有构建通过。主要功能提交为 `2294625`、`c3fcef9`，`08491ae`/`f29a2f7` 仅调整本次前端CI设施。

覆盖：首次播放、同会话刷新不重播、跳过和键盘操作、减少动态效果、慢加载、真实模拟HTTP失败与重试恢复、核心和装饰资源下载失败、淡出交互释放、320/390/768/1280宽度布局、缓存与原聊天功能。全部使用隔离HTTP模拟后端，无数据库或真实用户资料、无收费模型调用；尚未进行实体安卓手机验收。

首轮CI在GitHub运行器的Microsoft apt软件源403处失败，未进入功能测试。后续使用运行器现有Chrome系统库，只下载Playwright匹配的浏览器，实际浏览器测试仍完整执行，未跳过或削弱校验。第二轮的全部功能检查通过，但截图上传遭账户Artifact配额限制；最终CI不上传占用共享配额的产物，直接在本报告保留虚构截图，未清理历史APK或其他产物。

## 画面

截图来自真实运行的连接版HTML/CSS/SVG和虚构后端。两张动画截图仅在测试中冻结时钟和动画帧以便稳定取样，生产代码时间线不变。

![动画画面](screenshots/mobile-animation.png)

![减少动态效果](screenshots/mobile-reduced-motion.png)

![失败后才出现重新加载](screenshots/mobile-failure.png)

## 发布与人工验收

2026-10-22，用户明确批准后已合并并发布。正式前端实际运行 `9ba8e74fe25b7bdcd922aa9e09e880285ea51071`，通过 CI 的运行代码与合并代码逐项一致。后端及檐岚专属 Worker 仍运行 `8ed37da`，PID、状态与目录保持不变；其他 Claude Gateway/Worker、GOST、Xray和Tunnel同样未变。没有数据库操作、模型调用、Android构建或DNS修改。

仅新增前端的systemd覆盖配置并重启前端；旧前端目录与原启动配置完整保留，配置备份和校验凭证存放root私有目录。若需回退，仅停用本轮 `98-paper-splash-release.conf` 覆盖文件、重新加载systemd并重启前端，即恢复先前前端；不恢复旧数据库，也不重启后端或Worker。部署脚本在上线校验失败时自动执行此回退，本次校验全部通过，未触发回退。

正式域名 `https://miao.maomao.im/` 返回HTTP/2 200和新版SHA。CSS、开屏JS、连接层JS、共享页面JS的字节哈希均与发布清单一致，使用新版本不可变资源缓存；未登录API仍返回401。另用未登录的移动尺寸Chromium通过真实正式入口验证：加载到登录页、动画自动移除、底层可交互、正常不出现重试、同标签页刷新不重播，JS异常和模型请求均为0。此检查没有登录私人账号或读取私人资料，仍需用户实体手机/PWA验收。

发布后手机验收：首次打开观察动画、背景和下方状态；点击画面跳过；同标签页刷新应不重播；新标签页/无痕窗口可重看，不必清空聊天资料。浏览器有时会恢复sessionStorage，因此“关闭又打开”不保证是新会话，本轮严格沿用说明指定的会话标记。系统开启减少动态效果应看到静态版本。登录、聊天输入和小屋导航在开屏结束后应正常操作。

失败与恢复已在模拟环境验证，不需破坏正式服务来制造故障。图片/视频等其他功能未纳入此次改动。
