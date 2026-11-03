# 檐岚 Yanlan v0.2 · Gate 6 前端与 PWA 完成报告

- 日期：2026-08-24
- 分支：`codex/v0.2-gate6-frontend-pwa`
- 基线：`293850dcbd8c3f749fd15d4da94a185aeafffb75`
- 边界：仅 Gate 6 前端、PWA，以及经原 Codex 明确批准的两个最小后端前置契约；不部署、不连接 VPS/Cloudflare/生产数据库、不进入 Gate 7。

## 1. 原 Codex 批准的前置协议

只读复审确认两个真实阻塞后，原 Codex明确批准：

1. `GET /api/v1/auth/status`：公开、只读，只返回 `{ "setup_required": boolean }`；值来自 `AuthService.hasAccount()`，不返回账号、设备、bootstrap 配置或 Secret；响应沿用 `/api/` 的 `no-store`。
2. `/app/` 由当前 Fastify 同源托管：`/app` 308 到 `/app/`；严格 allowlist、真实路径 containment、正确 MIME、`nosniff`；`sw.js` 为 `no-cache` 且 scope 仅 `/app/`。没有 `/app/session`。

对应独立前置提交：`b7e2549 feat(gate6): add frontend auth and app prerequisites`。

## 2. 开工现状盘点

原 `ui/v6.html` 已真实接入 Agent、Conversation、Message、Generation/SSE、Avatar、Provider connection、MCP；但存在以下未完成项：

- 认证仍调用不存在的 `/app/session`，没有账号/设备会话流程。
- Provider 模型来自硬编码与 `yl.providerModels`。
- 主题、背景、字体和气泡只写 localStorage。
- 没有 sync bootstrap/changes/`sync.updated`。
- 没有聊天附件、PWA manifest、Service Worker 或安装/更新状态。
- Generation SSE 只有内存序号与有限重连，没有认证 refresh 或跨窗口发送互斥。

本轮删除了旧 `/app/session` 调用和硬编码模型真源；Gate 5 富文本管线保持原样。

## 3. UI → 后端契约映射

| UI 能力 | 后端契约 | 前端策略 |
|---|---|---|
| 初始化状态 | `GET /auth/status` | 仅 `setup_required=true` 显示 setup |
| 首次初始化 | `POST /auth/setup` | bootstrap 只在临时 password 输入和本次 Bearer header 中存在；提交后清空；恢复码单屏、5 分钟内清除 |
| 登录/续期/退出/恢复 | `POST /auth/login|refresh|logout|recover` | HttpOnly cookie；每个失败请求最多一次 refresh；重试仍 401 即回登录 |
| 当前会话/设备 | `GET /auth/session|devices`、`DELETE /auth/devices/:id` | 标记当前设备、确认后撤销其他设备 |
| 全量/增量同步 | `GET /sync/bootstrap|changes?since=` | 内存 watermark；幂等补拉；`reset=true` 全量重拉 |
| 同步通知 | `GET /sync/events` | `sync.updated` 只作失效提示；断线、恢复前台、恢复网络后主动 changes |
| 共享偏好 | `GET/PUT /me/preferences` | ETag/If-Match；409 拉取最新但保留本地 patch，显式重试 |
| Provider | `/provider-connections`、`/:id/models`、`/:id/models:refresh` | OpenRouter/GLM/DeepSeek；Key 仅写；模型完全来自后端 |
| External runtime | `/external-runtimes`、`/:id/test` | Token 仅写；只展示脱敏配置/测试状态 |
| 附件上传 | `POST /attachments` | XHR 进度/取消；稳定 Idempotency-Key；401 单次 refresh |
| 附件历史/字节 | `GET /attachments/:id`、`/thumbnail`、`/content` | 图片认证缩略图→原图回退；PDF 元数据；音频认证 Blob；统一 revoke |
| 带附件消息 | `POST /conversations/:id/messages` | `{content,attachment_ids}`；失败保留草稿和已上传资源，复用消息幂等键 |
| Generation | `POST /conversations/:id/generations` + 原 SSE | 独立稳定幂等键；Web Lock 持续到 generation 终态；BroadcastChannel 广播 `generation.started/terminal`，同会话窗口各自复用同一 generation SSE 且不重复订阅；后端 active unique 仍为最终权威 |

## 4. 状态机与冲突策略

### 认证

`status → setup | session → refresh(每个逻辑操作最多一次) → authenticated | login`。普通 API、sync SSE、附件上传 XHR 与附件缩略图/内容 raw fetch 的终态 401 共用幂等 `invalidateSession`：refresh 失败或 refresh 成功但原通道重试仍 401，都会先标记未认证，再安全 abort sync/generation/upload，撤销 Blob、清空私有 DOM/内存，最后显示登录；并发通道只执行一次失效流程。SSE 只有真正成功建连后才重置本周期 auth-retry 额度，不会形成 refresh/401 忙循环。Secret、密码、恢复码不进入 localStorage、dataset、URL、日志或 Service Worker。

### 同步

`bootstrap(wall) → changes(since) → next_since`；SSE、`online`、`visibilitychange` 只触发补拉。`reset=true` 丢弃旧 cursor 并全量 bootstrap。客户端按后端 ID 重建视图，不本地创建重复消息。

### 偏好

共享字段为 appearance（主题/背景/字体/气泡）、可见模型、Spark enabled。首次将旧 localStorage 值以 `merge=true` 迁移；成功后清除共享键。失败时旧值/patch 保留；409 获取最新版本但不丢本地 patch，用户可重试。Spark 坐标、手势哈希、草稿与窗口本地状态不上传。

### 附件、发送与跨窗口 Generation

`pending → uploading → ready | error | cancelled`。消息失败保持输入和 ready 附件；同一重试复用 message/generation key，不重新上传。移除已上传附件会调用 DELETE；清理失败明确提示，不静默吞掉。

发送窗口取得 `yanlan-send-<conversation>` Web Lock 后，锁覆盖“写用户消息 → 创建 generation → SSE 终态”全周期。创建成功广播 `generation.started`；同会话其他窗口同步 `activeGeneration`、禁用发送并各自订阅该 generation，`generation.completed/aborted/error` 后发起窗口广播 terminal 清理。每个窗口以 `generationStreams` 去重订阅；认证失效或成功退出会 Abort SSE、终止上传、撤销附件/头像 Blob、清空消息私有 DOM 与私有内存。草稿仍按既定本地契约保留。

## 5. PWA 缓存边界

- Manifest：`/app/manifest.webmanifest`，standalone，scope/start URL 均为 `/app/`，含 192/512 `any maskable` PNG。
- 缓存名：`yanlan-app-shell-v0.2.0-4`；URL 同版本 query。
- 导航：仅 `/app/` network-first；fetch reject 或 HTTP 非 `ok`（含 5xx）均回退版本化首页。
- 静态 shell：只对显式 allowlist cache-first；其他请求不拦截。
- `/api/`：Service Worker 首行排除，不调用 `respondWith`，因此认证、SSE、附件/头像字节、Provider/MCP/偏好响应均不进入 Cache Storage。
- `activate` 删除同前缀旧缓存；waiting worker 只在用户确认且没有草稿/流式回复时 `SKIP_WAITING`。
- Service Worker 不读取或记录 Authorization、Cookie、请求正文或响应正文。

PWA 图标由内置 ImageGen 生成，项目文件为 `ui/icons/icon-192.png` 与 `icon-512.png`。最终 prompt：以檐、山岚和中心四芒 Spark 为主体，浅云白、樱粉、雾蓝、薰衣草配色，中央 70% maskable 安全区，无文字/水印。

## 6. 自动化证据

### 前置路由

- `tests/gate6-frontend-prerequisites.test.ts`：6/6。
- 覆盖 auth/status 未初始化/已初始化/无凭证/no-store；`/app` redirect、首页/资源 MIME/cache、真实 HTTP 编码穿越、危险扩展/目录/测试文件拒绝、同源 SVG 主动内容拒绝、`/app/session` 404、API 认证边界。

### Edge 浏览器

- `ui/tests/gate5.browser.test.mjs`：9/9（Markdown/KaTeX/mhchem/XSS/流式节流/raw/滚动/字体/390×844/无 CDN）。
- `ui/tests/gate6.browser.test.mjs`：25/25。
- 覆盖 setup/login/recover 原表单失败后重试、临时 Secret、设备、偏好迁移、sync reset/SSE、Provider refresh/429、后端 modalities 动态筛选、ETag 409、附件上传/失败重试/历史 PDF/音频/Blob revoke、两个真实 Page 并发发送与 completed/aborted 解锁、logout 失败重试与成功清理、普通 API / sync SSE / attachment XHR / attachment raw bytes 四条 401 通道的一次 refresh、统一清理与防循环，以及 API / sync SSE / attachment XHR 在 refresh 成功但重试仍 401 时的有限请求次数与终态清理；thumbnail 401 不回退 content；manifest/SW API 缓存边界与导航 5xx 离线回退、waiting worker、离线与 390×844。

### 已运行命令

| 命令 | 结果 |
|---|---|
| `npm run typecheck` | exit 0 |
| `npm run build` | exit 0 |
| `npm run build:scripts` | exit 0 |
| `npm ci --prefix ui/tests` | exit 0 |
| `npm test --prefix ui/tests` | exit 0；34 browser checks（Gate 5 9 + Gate 6 25） |
| `node --check ui/app.js` | exit 0 |
| `node --check ui/sw.js` | exit 0 |
| `node --check ui/tests/gate6.browser.test.mjs` | exit 0 |
| `npx vitest run tests/auth.test.ts tests/gate6-frontend-prerequisites.test.ts` | exit 0；15/15 |
| `SKIP_DB_TESTS=1 npx vitest run` | exit 0；44 files / 427 tests passed，40 files / 466 DB tests skipped；116.58s |

跳过项均由调用方显式设置 `SKIP_DB_TESTS=1`；未把 mock 结果表述为 DB E2E。

第二轮复审修复后实际重跑：`npm test --prefix ui/tests`、`npm run typecheck`、`npm run build`、`npm run build:scripts` 及相关 `node --check` 均 exit 0。第二轮新增的三项 Gate 6 浏览器检查首次针对性运行即通过，没有隐藏失败；本轮未重新运行 DB E2E、真机或 Provider 实凭证测试。

第三轮复审修复后再次实际重跑上述前端、typecheck/build/build:scripts 与语法检查，均 exit 0。Gate 6 为 25/25；第三轮新增三项用例覆盖 refresh endpoint 成功、原 API/SSE/XHR 重试仍 401。全量非 DB、DB E2E、真机及真实 Provider 本轮未重跑。

### 第一轮复审与针对性测试失败记录

- **生产缺陷：认证 listener 跨模式残留。** 首次修复只移除 submit 的 `{once:true}` 后，recover 测试实际显示“`两次密码不一致`”而不是恢复错误；原因是 setup listener 仍挂在复用的 `#sessionForm` 节点。改为每次 `showAuthMode` 替换表单节点，保证模式 listener 隔离，同时保留同一模式失败后的重试能力。
- **测试夹具：双页真实 click actionability。** 两个 Playwright `page.click()` 中，先发窗口很快广播并禁用了另一页按钮，第二个 click 等待 enabled 而超时。测试改为两页并行派发 click 事件，使 Web Locks 的同刻竞争可重复；生产逻辑未因该失败更改。
- **测试夹具：双页 SSE 计数断言过早。** 第三次发送已经创建 generation，但断言在两页 SSE route 均进入前读取计数，得到 4 而非 6。改为等待 message、generation 与两个订阅计数共同收敛。
- **测试夹具：离线回退标题期望错误。** 实际 `v6.html` 标题为“檐岚”，测试误写旧展示名；修正 fixture 断言。
- **测试夹具：sync reset 与 recover 后后台 bootstrap 竞态。** 偶发复用了仍在进行的 `syncPromise`，reset 调用未产生新 bootstrap；测试先等待既有同步完成再注入 reset。
- **测试夹具：logout revoke 精确数组假设错误。** 页面已有 PDF/音频历史 Blob，成功退出正确撤销了全部 URL，不只人工加入的一个；断言改为验证私有目标包含于完整撤销集合并确认 Map 清空。

### 第三轮针对性测试失败记录

- **测试夹具：旧 sync loop 计入新周期。** 第一次运行 refresh-success/SSE-retry-401 用例时，断言收到 3 次而非预期 2 次 `/sync/events`。原因是测试先清零 Node 侧计数、后停止登录自动启动的旧 sync loop，旧请求在两步之间进入 route；不是生产状态机重复 refresh。夹具改为先 `stopSync()` 并等待旧 AbortSignal 退出，再清零计数并启动被测周期。修正后稳定断言 SSE 请求 2 次、refresh 1 次、随后统一失效；API 与 XHR 新用例首次通过。

## 7. 安全自查

- 没有真实 Secret、OAuth、API Key、代理或数据库凭据；测试值均为显式假值。
- password/recovery/bootstrap/Provider Key/External Token 只在瞬时输入与请求内存中，提交成功或失败均清空。
- 会话只由 HttpOnly cookie 持有；没有 token localStorage、URL 或 dataset。
- 附件字节只存在网络响应、Blob 与内存 URL；不写 localStorage/Cache Storage；Blob 生命周期结束即 revoke。
- 模型、Provider/MCP、sync SSE 只展示后端脱敏 DTO；不显示 Key/Token。
- Gate 5 DOMPurify/KaTeX trust=false/raw source/节流与 XSS 测试未退化。
- `/app/` 静态路由只发布明确文件与目录，不暴露仓库任意文件；realpath 防 symlink/path escape。
- `.svg` 已从静态 MIME allowlist 移除；当前运行时无不可替代 SVG 文件，公开目录中的 SVG fixture 返回 404。
- 附件 raw bytes 已统一使用 `no-store` 私有 fetch helper；401 只 refresh 一次，仍失败即走统一失效路径，缩略图 401 不再回退请求 content。
- 头像仍保持既有专用 `/avatar-assets/:id/content` 端点与 Blob 契约，但 `v6.html` 内两处旧头像 raw fetch 尚未改用本轮附件 helper；它们依赖前置元数据 API 的认证状态，并会把字节 401 当读取失败/跳过。本轮未扩大头像协议，后续如统一只能复用相同终态认证处理，不能改成静态 URL。

## 8. 未执行

- 真实手机安装、iOS“添加到主屏幕”、Android安装横幅：**未执行**。
- 长期（30 天）登录与真实设备 A/B 跨网络同步：**未执行**。
- 真实 Provider Key、真实模型刷新、真实附件大文件/长音频播放：**未执行**（无凭证，遵守 Secret 边界）。
- DB E2E、空库/v0.1 migration、VPS/Cloudflare/生产 smoke：**未执行**。
- 部署、推送、tag、Release：**未执行**。

## 9. 提交

- `b7e2549`：frontend prerequisites（auth/status + Fastify `/app/`）。
- `27a32ad`：账号/同步、Provider/附件与 PWA 前端实现。
- `cfde649`：初版报告与自动化证据。
- `6675bff`：第一轮复审修复与更新证据。
- `3aeac4c`：第二轮统一认证失效清理与任务书总览修复。
- 第三轮 refresh-success/retry-401 有限重试修复：本报告所在独立提交（不 amend）。
