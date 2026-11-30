# MCP OAuth、Google Workspace 适配与 Android Preview 14 发布回执与配置教程（2026-11-30）

## 1. 发布摘要（CC 生产与 GitHub 构建对齐）

- **集成提交（`codex/yanlan-android-preview-phase2`）**：`603728ba69cd6c5896ff7c434d1b92c21cd0b1d7`（合并 PR [#63](https://github.com/maocomet/yanlan/pull/63)）
- **上一运行版本（回退目标）**：`a2e25e7ddfaa8ccf6060fedb4d9ede0b3584e768`
- **CC Worker（未变更，持续固定）**：`fe28e6d682874964936badb8be12955f5fdd7c4e`（`yanlan-v03-worker-preview.service`，切换后 `active`，`worker_pid=1434657`）

---

## 2. 数据库备份、恢复演练与 0050 迁移回执

- **迁移前备份**：`/var/backups/yanlan-mcp-oauth-20261130/yanlan_v03_preview_test.pre-0050.dump`（`864M`）
  - SHA-256：`c8227bb431688c579c9ecd7e05fdc608ac3432984fbe24728360d3cbf918f473`（`sha256sum -c SHA256SUMS` 返回 `OK`）
  - `pg_restore --list`：`737` 条 TOC 项
  - **隔离恢复演练**：在临时库 `yanlan_restore_rehearsal_20261130` 全量恢复并通过 `mcp_server` 计数核验（`4` 条），演练后已执行 `DROP DATABASE` 清理。
- **迁移应用与权限校验**：
  - 已在事务中执行 `drizzle/0050_mcp_oauth_client_v1.sql` 并写入 `drizzle.__drizzle_migrations`（`id=51`、`hash=f5b38425d929ed9ad015800360b8a7264220a5b6d4a5b8857a65d90510746cf4`、`created_at=1795694400000`）。
  - 验证结果：`privs_ok=true`（`yanlan-v03` 具备 `public.mcp_oauth_client_v1` `SELECT/INSERT/UPDATE/DELETE` 权限）、`mcp_server_count=4`（`1f916`、`github`、`gmail kebao`、`xmcp` 全部原样保留）、`triggers_enabled=7`（7 个记忆/向量/轮换关键触发器保持启用状态）、`migration_count=51,latest_id=51`。

---

## 3. 服务切换与健康核验

- **后端（`yanlan-v03-preview.service`）**：
  - 释放目录：`/opt/yanlan-v03/releases/603728ba69cd6c5896ff7c434d1b92c21cd0b1d7`（`current` 软链与 systemd drop-in 同步指向）
  - `/healthz`：`{"status":"ok","version":"0.3.0","build":"603728ba69cd6c5896ff7c434d1b92c21cd0b1d7","uptime_s":7}`
  - `/readyz`：`{"status":"ok","checks":{"config":{"database_url":"ok","auth_token":"ok","secret_master_key":"ok"},"db":"ok"}}`
- **PWA 前端（`yanlan-paper-ui-review.service`）**：
  - 释放目录：`/opt/yanlan-v03/frontend-releases/603728ba69cd6c5896ff7c434d1b92c21cd0b1d7`（`frontend-current` 软链与 systemd drop-in 同步指向）
- **公网验证（`https://miao.maomao.im`）**：
  - 首页返回 `rev=603728ba69cd6c5896ff7c434d1b92c21cd0b1d7`
  - `/pwa/sw.js` HTTP `200`
  - `/api/v1/mcp-oauth/callback?state=invalid&code=test` HTTP `403`（回调入口连通且拒绝非法 state）
  - 未登录 `/api/v1/conversations` HTTP `401`
  - 启动期 `journalctl` 无报错、无凭据泄露。

---

## 4. 回退方案

1. **应用层一键回退到 `a2e25e7ddfaa8ccf6060fedb4d9ede0b3584e768`**：
   ```bash
   ssh cc "sudo /var/backups/yanlan-mcp-oauth-20261130/switch-mcp-oauth-20261130.sh rollback"
   ```
   （迁移 `0050` 为纯新增表 `public.mcp_oauth_client_v1`，对上一版本 `a2e25e7` 保持向后兼容。）
2. **数据库全量冷回退（仅极端事故使用）**：
   先停止 `yanlan-v03-preview.service`、`yanlan-paper-ui-review.service` 与 Worker，核对 `/var/backups/yanlan-mcp-oauth-20261130/SHA256SUMS` 后使用 `yanlan_v03_preview_test.pre-0050.dump` 恢复。

---

## 5. 固定签名 Preview 14 APK 下载入口与元数据

- **GitHub Actions 构建**：[Run #46359535052](https://github.com/maocomet/yanlan/actions/runs/46359535052)（`success`，`headSha=603728ba69cd6c5896ff7c434d1b92c21cd0b1d7`）
- **Private Draft Release Tag**：`android-preview-14-603728ba69cd6c5896ff7c434d1b92c21cd0b1d7`
  - Release 页面（登录仓库权限后可见）：https://github.com/maocomet/yanlan/releases/tag/untagged-a896bee978581945e0af
  - 直接资源链接：https://github.com/maocomet/yanlan/releases/download/untagged-a896bee978581945e0af/app-preview-release.apk
  - `gh` 命令行下载：
    ```bash
    gh release download android-preview-14-603728ba69cd6c5896ff7c434d1b92c21cd0b1d7 -p app-preview-release.apk
    ```
- **固定签名与包信息**：
  - `application_id`：`im.maomao.yanlan.preview`
  - `version_code`：`14`（`version_name`：`0.4.0-preview.14`，可从 Preview 13 直接覆盖升级）
  - 签名证书 SHA-256：`0a6ffd7163653d92ec3546f2761ae105e992f6944bbdadd761b6b59342387852`（`certificate_identity_verified: true`）
  - APK 文件名 / 大小：`app-preview-release.apk`（`88,748,934` bytes）
  - APK SHA-256：`352c486b7da1c4077325a073db59127f3e1805a3ded28c6594a7b5553a667624`
  - `firebase_client_configured`：`true`

---

## 6. Google Workspace Gmail MCP（Personal Mode / 自有 Client ID）配置教程

> 适用于在檐岚中连接 Google 官方 Gmail MCP（`https://gmailmcp.googleapis.com/mcp/v1`）并由个人 Google 账号授权。Google 该端点未开放 OAuth 动态客户端注册（DCR），必须使用以下自建 OAuth Client 方式。

### 第一步：在 Google Cloud Console 创建 OAuth 客户端

1. 打开 [Google Cloud Console](https://console.cloud.google.com/) 并新建或选择一个个人项目（建议仅用于个人 Assistant）。
2. 在左侧导航 **APIs & Services -> Library** 中搜索并启用 **Gmail API**（以及如官方 Workspace MCP 文档要求启用对应 API）。
3. 进入 **Google Auth platform -> Branding / Audience（或 OAuth consent screen）**：
   - **User Type**：个人账号选择 **External（外部）**。
   - **Publishing status**：保持 **Testing（测试中）** 即可（个人自用无需提交公开审核；注意 Google Testing 模式下 Refresh Token 约 7 天会过期，过期后在檐岚点击“重新认证”即可）。
   - **Test users**：点击 **+ Add users**，务必添加你将用于授权登录的真实 Google 邮箱账号，否则授权阶段会被 Google 拦截（`Access blocked`）。
   - **Scopes（可选预配置）**：可添加 `https://www.googleapis.com/auth/gmail.readonly`（按需才添加 `gmail.labels` / `gmail.modify` / `gmail.send`）。
4. 进入 **Google Auth platform -> Clients（或 Credentials）-> Create OAuth client ID**：
   - **Application type**：选择 **Web application**（即使你主要在 Android 客户端点击，回调终点也是檐岚公网后端）。
   - 勾选 **Use this client for an AI-powered agent**。Google 要求 Workspace MCP 使用已标记的客户端；较早创建且没有此标记的客户端可能需要新建。详见 [Google 官方发布说明](https://developers.google.com/workspace/gmail/release-notes)。
   - **Name**：如 `Yanlan Gmail MCP`。
   - **Authorized redirect URIs（极其重要，必须一字不差）**：
     ```text
     https://miao.maomao.im/api/v1/mcp-oauth/callback
     ```
5. 点击 **Create** 后保存页面显示的 **Client ID**（以及 **Client Secret**；Web 应用类型均提供 Client Secret）。

### 第二步：在檐岚填写并完成 OAuth 授权

1. 在檐岚 PWA 或 Android 客户端进入 **设置 -> MCP 连接**。
2. 点击已有的 **`gmail kebao`** 行右侧的 **「配置 OAuth」**（或点击卡片本体，也可通过右上角 **「＋ 添加连接」** 新建）：
   - **名称**：例如 `gmail kebao`
   - **服务器 URL**：
     ```text
     https://gmailmcp.googleapis.com/mcp/v1
     ```
   - **Header 区域**：如无自定义鉴权头请保持空行（不要同时填写 `Authorization` 头，会与 OAuth 互斥）。
   - **展开「OAuth（可选）」**：
     - **Client ID**：粘贴第一步生成的 Google Web Client ID。
     - **Client Secret**：粘贴对应的 Google Client Secret（若使用纯 PKCE Public 客户端则留空）。
     - **Scopes**：保持页面默认勾选的只读范围 `https://www.googleapis.com/auth/gmail.readonly`；只有确定需要发信或改标签时，再按需点选下方常用权限芯片（`gmail.modify`、`gmail.send`）。
     - **回调地址（只读）**：确认显示为 `https://miao.maomao.im/api/v1/mcp-oauth/callback`（与 Google Cloud Console 填入完全一致）。
3. 点击底部左侧 **「保存连接」**（新建时弹窗会就地转为编辑态，无需关闭重开）。
4. 点击 **「OAuth 认证」**：
   - 在弹出的系统浏览器 / 新标签页登录你在 **Test users** 中登记的 Google 账号并确认权限；
   - 看到回调成功提示后返回檐岚，状态会自动刷新为 **“已授权”**。
5. 点击底部右侧 **「测试连接」**：
   - 即使连接开关尚未全局开启，系统也会安全执行只读 `2026-07-28` 协议握手与工具发现，显示已发现的 Gmail 工具数量（此时数据库 `enabled` 仍保持不变）。
6. 确认工具探测成功后，回到 MCP 连接列表将 **`gmail kebao`** 的全局 **「启用」** 开关打开，再进入对应 **伙伴设置 -> MCP 工具** 勾选允许该伙伴使用此连接。

### 第三步：使用与撤销权限说明

- **发送/修改邮件高风险确认**：当助手调用会修改/外发的操作触发 Google MRTR 表单确认时，聊天页面会自动弹出 **“MCP 操作确认”** 卡片；推荐优先使用 **「允许一次」**、**「拒绝」** 或 **「取消」**。
- **撤销授权**：可在编辑弹窗点击 **「清除本地授权」** 清除服务端 Token（会保留 Client ID/Secret 方便后续一键重连）；如需在 Google 侧彻底收回授权，可点击弹窗内提示链接前往 [Google 账号第三方应用权限管理](https://myaccount.google.com/permissions) 移除对应应用。
