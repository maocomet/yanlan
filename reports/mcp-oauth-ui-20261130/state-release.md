# OAuth 回调补充发布回执 · 2026-11-30

[修复 PR #64](https://github.com/maocomet/yanlan/pull/64) 合并到 codex/yanlan-android-preview-phase2。代码提交 1e1114b，冻结构建与部署提交 42fd9b666045b7202eea954818ffb632d8fabc0c。后端与 PWA 的前一版本均为 603728ba69cd6c5896ff7c434d1b92c21cd0b1d7。

## 数据与切换

- 复核已有全量恢复演练记录，在 CC 核验其归档 SHA-256。本次另做 schema 归档和一致的 MCP 专项归档（连接、headers、OAuth 客户端、助手映射及迁移账本），校验归档 SHA-256。
- 在独立临时库恢复 schema 与迁移账本。第一次演练因过滤恢复未带入账本序列值，在插入账本时回滚。按恢复账本最大 ID 同步临时库序列后，恢复与迁移演练通过。生产序列原为 51，仅查询核实；临时库已清理。
- 0051 在事务内增量创建 state 表、索引及授权，核对应用角色的四项权限。迁移前后四张既有 MCP 表全行摘要一致，账本 52 条、最新 ID 52，七个业务触发器启用。回退可保留新增表和发布后业务数据。
- 复用原流程的活跃任务检查后切换。后端与 PWA 进程工作目录均核实为冻结 SHA。Worker 在切换期间 PID 从 1434657 变为 1448609，仍运行原版本 fe28e6d682874964936badb8be12955f5fdd7c4e，状态 active。
- 启动期间 readiness 重试后通过，healthz 返回冻结 SHA。公网首页与 service worker 缓存版本匹配；线上 resources.js 与验证文件逐字节一致。完成页 200、空 state 浏览器回调 403、HEAD 405、未登录会话 API 401。后端 systemd 错误优先级日志在检查窗口计数为零。
- 后端关键编译文件与迁移 SQL 的生产哈希与验证产物一致。回退使用本次 CC 受限备份目录 yanlan-state-42fd9b6 下的 switch.sh rollback，先检查活跃任务，切回上一组服务构建；保留当前数据库。

## Google Gmail 工具发现补充发布

根据用户追加反馈，已取消仅含 OAuth 修复的中间签名任务 46369674503，未交付中间 APK。[PR #65](https://github.com/maocomet/yanlan/pull/65) 修复无状态 MCP 请求路由头；代码 746536b，最终合并与发布 SHA 为 7a97ac0c9f66198d5476f1dc8edec195ad7a5f7b。后端构建与 lint 成功，五套相关测试 36/36 通过，涵盖旧版协议、预注册 OAuth、MCP 路由与无状态流程。

第二次发布沿用 0051 和现有恢复点，没有追加数据库迁移。核对源码后复用字节相同的 PWA、数据库迁移及依赖，后端增量替换已验证的客户端编译文件。经过活动任务检查后切换；后端 healthz/readyz 成功，公网首页与 service worker 均显示最终 SHA，resources.js 与本地验证产物字节相同。完成页可访问，回调 HEAD 为 405，未鉴权会话接口为 401。Worker 在第二次切换后 active，PID 1451692，运行目录仍为 fe28e6d。回退到含 OAuth 修复的 42fd9b6，使用 CC 受限备份目录 yanlan-routing-7a97ac0 下的 switch.sh rollback。

**公网实测**：从 CC 最终后端构建实际执行 mcpProbe 和 listTools，对 Google 官方端点仅请求 server/discover 与 tools/list，成功返回 stateless、30 项具名工具。没有提供账号凭据或执行任何工具。账号实际授权范围、账号下的邮件操作、助手调用与真机行为仍待用户验收。

## 最终固定签名 APK

[GitHub 固定签名 CI #46371068483](https://github.com/maocomet/yanlan/actions/runs/46371068483) 已成功。在私有草稿发布中下载并校验 APK，包名 im.maomao.yanlan.preview，版本 0.4.0-preview.15，versionCode 14 → 15，Firebase 客户端配置存在。签名身份账本通过，证书 SHA-256 为 0a6ffd7163653d92ec3546f2761ae105e992f6944bbdadd761b6b59342387852，与 Preview 14 相同。

APK 共 88,748,994 字节，实测 SHA-256 为 d72dddfc953d7975f3621f4360a7f1c3c5c56739eb893feba49e6af07d36716c。包内资源清单提交为 7a97ac0c9f66198d5476f1dc8edec195ad7a5f7b，resources.js 与线上对应文件字节相同。实际设备覆盖安装、推送投递及浏览器回跳仍待验收。[下载 Preview 15 APK](https://github.com/maocomet/yanlan/releases/download/untagged-ea0b9c930f6bb4c51732/app-preview-release.apk) · [私有发布页](https://github.com/maocomet/yanlan/releases/tag/untagged-ea0b9c930f6bb4c51732)
