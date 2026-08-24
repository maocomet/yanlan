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
| Generation | `POST /conversations/:id/generations` + 原 SSE | 独立稳定幂等键；Web Locks 防同浏览器窗口重复 Message/Generation；后端 active unique 仍为最终权威 |

## 4. 状态机与冲突策略

### 认证

`status → setup | session → refresh(最多一次) → authenticated | login`。撤销、过期或 refresh 失败不会循环；Secret、密码、恢复码不进入 localStorage、dataset、URL、日志或 Service Worker。

### 同步

`bootstrap(wall) → changes(since) → next_since`；SSE、`online`、`visibilitychange` 只触发补拉。`reset=true` 丢弃旧 cursor 并全量 bootstrap。客户端按后端 ID 重建视图，不本地创建重复消息。

### 偏好

共享字段为 appearance（主题/背景/字体/气泡）、可见模型、Spark enabled。首次将旧 localStorage 值以 `merge=true` 迁移；成功后清除共享键。失败时旧值/patch 保留；409 获取最新版本但不丢本地 patch，用户可重试。Spark 坐标、手势哈希、草稿与窗口本地状态不上传。

### 附件与发送

`pending → uploading → ready | error | cancelled`。消息失败保持输入和 ready 附件；同一重试复用 message/generation key，不重新上传。移除已上传附件会调用 DELETE；清理失败明确提示，不静默吞掉。

## 5. PWA 缓存边界

- Manifest：`/app/manifest.webmanifest`，standalone，scope/start URL 均为 `/app/`，含 192/512 `any maskable` PNG。
- 缓存名：`yanlan-app-shell-v0.2.0-1`；URL 同版本 query。
- 导航：仅 `/app/` network-first，失败回退版本化首页。
- 静态 shell：只对显式 allowlist cache-first；其他请求不拦截。
- `/api/`：Service Worker 首行排除，不调用 `respondWith`，因此认证、SSE、附件/头像字节、Provider/MCP/偏好响应均不进入 Cache Storage。
- `activate` 删除同前缀旧缓存；waiting worker 只在用户确认且没有草稿/流式回复时 `SKIP_WAITING`。
- Service Worker 不读取或记录 Authorization、Cookie、请求正文或响应正文。

PWA 图标由内置 ImageGen 生成，项目文件为 `ui/icons/icon-192.png` 与 `icon-512.png`。最终 prompt：以檐、山岚和中心四芒 Spark 为主体，浅云白、樱粉、雾蓝、薰衣草配色，中央 70% maskable 安全区，无文字/水印。

## 6. 自动化证据

### 前置路由

- `tests/gate6-frontend-prerequisites.test.ts`：5/5。
- 覆盖 auth/status 未初始化/已初始化/无凭证/no-store；`/app` redirect、首页/资源 MIME/cache、真实 HTTP 编码穿越、危险扩展/目录/测试文件拒绝、`/app/session` 404、API 认证边界。

### Edge 浏览器

- `ui/tests/gate5.browser.test.mjs`：9/9（Markdown/KaTeX/mhchem/XSS/流式节流/raw/滚动/字体/390×844/无 CDN）。
- `ui/tests/gate6.browser.test.mjs`：13/13。
- 覆盖 setup 显示门禁、临时 Secret、登录/设备、偏好迁移、sync reset/SSE、Provider refresh/429、ETag 409、附件上传/失败重试/历史 PDF/音频/Blob revoke、manifest/SW 缓存边界、waiting worker、撤销 401 防循环、离线与 390×844。

### 已运行命令

| 命令 | 结果 |
|---|---|
| `npm run typecheck` | exit 0 |
| `npm run build` | exit 0 |
| `npm run build:scripts` | exit 0 |
| `npm ci --prefix ui/tests` | exit 0 |
| `npm test --prefix ui/tests` | exit 0；22 browser checks |
| `node --check ui/app.js` | exit 0 |
| `node --check ui/sw.js` | exit 0 |
| `node --check ui/tests/gate6.browser.test.mjs` | exit 0 |
| `npx vitest run tests/auth.test.ts tests/gate6-frontend-prerequisites.test.ts` | exit 0；14/14 |
| `SKIP_DB_TESTS=1 npx vitest run` | exit 0；44 files / 426 tests passed，40 files / 466 DB tests skipped；101.69s |

跳过项均由调用方显式设置 `SKIP_DB_TESTS=1`；未把 mock 结果表述为 DB E2E。

## 7. 安全自查

- 没有真实 Secret、OAuth、API Key、代理或数据库凭据；测试值均为显式假值。
- password/recovery/bootstrap/Provider Key/External Token 只在瞬时输入与请求内存中，提交成功或失败均清空。
- 会话只由 HttpOnly cookie 持有；没有 token localStorage、URL 或 dataset。
- 附件字节只存在网络响应、Blob 与内存 URL；不写 localStorage/Cache Storage；Blob 生命周期结束即 revoke。
- 模型、Provider/MCP、sync SSE 只展示后端脱敏 DTO；不显示 Key/Token。
- Gate 5 DOMPurify/KaTeX trust=false/raw source/节流与 XSS 测试未退化。
- `/app/` 静态路由只发布明确文件与目录，不暴露仓库任意文件；realpath 防 symlink/path escape。

## 8. 未执行

- 真实手机安装、iOS“添加到主屏幕”、Android安装横幅：**未执行**。
- 长期（30 天）登录与真实设备 A/B 跨网络同步：**未执行**。
- 真实 Provider Key、真实模型刷新、真实附件大文件/长音频播放：**未执行**（无凭证，遵守 Secret 边界）。
- DB E2E、空库/v0.1 migration、VPS/Cloudflare/生产 smoke：**未执行**。
- 部署、推送、tag、Release：**未执行**。

## 9. 提交

- `b7e2549`：frontend prerequisites（auth/status + Fastify `/app/`）。
- `27a32ad`：账号/同步、Provider/附件与 PWA 前端实现。
- 文档与最终回归结果：本报告所在收尾提交。
