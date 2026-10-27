> 当前维护说明（2026-10-27）：本页包含历史排查记录；当前版本、权限、诊断与发布边界见 [维护说明](maintenance.md)。不要未经核对执行历史生产操作。

# 檐岚 Yanlan Backend v0.1 · 常见故障排查

本文档覆盖启动 / 运行期常见故障：**症状 → 检查命令 → 处理**。部署模型与备份恢复见 [ops/README.md](../ops/README.md)；API 见 [api.md](api.md)；事件见 [events.md](events.md)。

> 约定：生产服务 `yanlan.service`，环境变量在 `/etc/yanlan.env`（0600 root，不入 Git），release 在 `/opt/yanlan/current`，日志走 journald，DB 库/角色 `chat_backend`。**本仓库不含真实 Key / 口令 / 连接串。**

---

## 1. 服务启动失败

**症状**：`systemctl status yanlan.service` 显示 `failed` / 进程反复退出；`/healthz` 无响应。

**检查命令**
```bash
systemctl status yanlan.service --no-pager
journalctl -u yanlan.service -n 100 --no-pager
/opt/yanlan/runtime/node/bin/node --version        # Node 22 LTS
ls -l /opt/yanlan/current                          # 软链目标存在？
```

**常见原因与处理**
- **配置加载失败**（`ConfigError`，如 `PORT` / `NODE_ENV` / `LOG_LEVEL` 非法、`SECRET_MASTER_KEY` 非 32 字节 Base64）→ 检查 `/etc/yanlan.env` 键值格式；修正后 `systemctl restart yanlan.service`。
- **启动时 DB 不可达**（服务可能仍起，但 `/readyz` 503；见 §2）。
- **依赖 / 端口占用**：`ss -ltnp | grep :4000`；`npm ci --omit=dev` 后 `dist/` 是否最新（重新 `npm run build && npm run build:scripts`）。
- **进程反复 OOM / 崩溃**：`journalctl -u yanlan.service -n 200` 找栈；确认 `/opt/yanlan/current` 与运行目录可写（头像目录 `AVATAR_DATA_DIR`）。

---

## 2. 数据库不可达

**症状**：`/readyz` 503 且 `checks.db = "error"`；日志出现 `database_error` / ECONNREFUSED。

**检查命令**
```bash
curl -s http://127.0.0.1:4000/readyz | jq .          # checks.db
journalctl -u yanlan.service -n 100 --no-pager | grep -iE 'database|ECONNREFUSED'
systemctl status postgresql --no-pager
runuser -u postgres -- psql -d chat_backend -Atqc 'SELECT 1'
# 连接串目标（生产在 /etc/yanlan.env，DATABASE_URL）——只核对主机/端口/库名，不泄露口令
```

**处理**
- PostgreSQL 未运行 → `systemctl start postgresql`（或 `pg_ctlcluster <ver> main start`）。
- 连接串错误（host/port/dbname）→ 修正 `/etc/yanlan.env` 的 `DATABASE_URL` 后重启服务。
- 认证失败 → 确认 role 名 / 口令；生产 `chat_backend` role 只走 TCP + 口令（`/etc/yanlan.env`），备份/巡检走 postgres peer auth。
- 磁盘满（导致 PG 拒绝写）→ 见 §9。

---

## 3. `/readyz` 503（关键配置缺失）

**症状**：`curl /readyz` 返回 503，`checks.config` 某项为 `error`。

**检查命令**
```bash
curl -s http://127.0.0.1:4000/readyz | jq .checks.config
grep -E '^(AUTH_TOKEN|SECRET_MASTER_KEY|DATABASE_URL)=' /etc/yanlan.env >/dev/null && echo present || echo missing
```

**处理**（`readyz` 只报告，不写值）
- `database_url: error` → 未配置 `DATABASE_URL`（或配置后未重启）。补配置 + `systemctl restart yanlan.service`。
- `auth_token: error` → 未配置 `AUTH_TOKEN`。**部署时生成真实随机值**（如 `openssl rand -hex 32`），写入 `/etc/yanlan.env`（0600），重启。
- `secret_master_key: error` → 未配置 `SECRET_MASTER_KEY`。必须为 **32 原始字节的 Base64/Base64URL**（`openssl rand -base64 32`），长度不符会初始化失败（fail closed）。**更换主密钥会使既有密文不可解**，非必要时不要轮换。

---

## 4. Provider 401 / 429 / 5xx

**症状**：Generation 终态 `generation.error`；`error.code` 为 `provider_error` / `provider_overloaded` / `rate_limit` / `timeout` 等。

**检查命令**
```bash
curl -s http://127.0.0.1:4000/meta                      # 服务在跑
curl -s http://127.0.0.1:4000/api/v1/provider-connections \
  -H "Authorization: Bearer $AUTH_TOKEN" | jq .          # 查看连接 status / enabled
journalctl -u yanlan.service -n 200 --no-pager | grep -iE 'provider|401|429|5[0-9][0-9]'
```

**处理**
- **401（认证失败）**：`provider_connection` 的 Key 失效 / 填错 → `POST /api/v1/provider-connections` 新建连接（Key 仅写不返），再用 `PUT /agents/:id/runtime` 重新绑定。PATCH 不能改 Key（Secret version 不可变）。
- **429（限流 / 欠费）**：Provider 侧限流或余额不足 → 稍后重试；检查 OpenRouter / GLM 控制台余额与额度；`rate_limit` 也可能是本地滑动窗口（见 §1 `RATE_LIMIT_*`，超限返回 `retry_after_seconds`）。
- **5xx / 过载 / 超时**：Provider 侧过载 → 指数退避重试（`POST /generations/:id/retry` 复用原快照）；持续失败换模型 / 换 Provider。
- `provider_unconfigured`（500）→ `enabled=0` 或绑定缺失：`GET /provider-connections` 核对 `enabled`；`GET /agents/:id` 核对 `runtime_config`。

---

## 5. MCP Server 不可达

**症状**：Generation 内工具失败，`tool_call.status=failed`、`error_code=mcp_error`；`POST /mcp-servers/:id/test` 返回 `status=error`。

**检查命令**
```bash
curl -s http://127.0.0.1:4000/api/v1/mcp-servers \
  -H "Authorization: Bearer $AUTH_TOKEN" | jq .            # enabled / status
curl -s http://127.0.0.1:4000/api/v1/mcp-servers/$ID/test \
  -H "Authorization: Bearer $AUTH_TOKEN" | jq .            # 连接测试
journalctl -u yanlan.service -n 100 --no-pager | grep -iE 'mcp|initialize'
```

**处理**
- Server 未启动 / 地址错 → 修正 `url`（PATCH 支持）；`transport` 需匹配实际（streamable-http / sse / stdio）。
- `auth_type=bearer` 但 token 失效 → **新建 server**（PATCH 拒绝 `auth_token`，Secret version 不可变）并重新绑定 `agent_mcp_link`。
- `enabled=0` → fail-closed，不发连接：`PATCH /mcp-servers/:id { "enabled": true }`。
- 工具被 6.5 全局同名冲突剔除 → `GET /tool-calls/:id` 核对 `mcp_server_id` 归属；避免两个 server 暴露同名工具。
- 工具发现未启用 → `POST /mcp-servers/:id/tools/refresh` 返回 `provider_unconfigured`（需配置 SecretStore）。

---

## 6. External Runtime 下线

**症状**：Generation 终态 `generation.error`，`error.code = external_runtime_error`（502）或 `provider_unconfigured`（500）；`GET /external-runtimes/:id/status` 502。

**检查命令**
```bash
curl -s http://127.0.0.1:4000/api/v1/external-runtimes/$ID/status \
  -H "Authorization: Bearer $AUTH_TOKEN" | jq .
curl -s http://127.0.0.1:4000/api/v1/external-runtimes/$ID/test \
  -H "Authorization: Bearer $AUTH_TOKEN" | jq .
journalctl -u yanlan.service -n 100 --no-pager | grep -iE 'external_runtime'
```

**处理**
- External 进程没起 / 端口变 → 启动外部服务；`base_url` 有误 → PATCH 修正。
- `auth_token` 失效 → **新建 external_runtime**（PATCH 拒绝 `auth_token`）并重新绑定 runtime。
- `enabled=0` fail-closed → `PATCH /external-runtimes/:id { "enabled": true }`。
- 仅某个 Generation 失败 → 查看错误信封 `technical_details`（脱敏）与日志 `request_id` 定位。

---

## 7. SSE 断连 / 重放异常

**症状**：前端 SSE 断开后重连拿不到缺失事件 / 事件重复 / 一直不关闭。

**检查命令**
```bash
curl -N http://127.0.0.1:4000/api/v1/generations/$GEN_ID/stream \
  -H "Authorization: Bearer $AUTH_TOKEN"                 # 观察 id:/event:/data: 帧
curl -s "http://127.0.0.1:4000/api/v1/generations/$GEN_ID/stream?after_seq=3" \
  -H "Authorization: Bearer $AUTH_TOKEN"                 # 续接验证
journalctl -u yanlan.service -n 100 --no-pager | grep -iE 'sse|generation'
```

**处理**
- **断线重连**：客户端应携带 `Last-Event-ID: <最后收到的 seq>`（或 `?after_seq=`）续接；服务端按 `seq` 去重 + gap catch-up，不重不漏。客户端未带续接点 → 从 `after_seq=0` 全量重放。
- **事件重复**：正常（重放 + 实时按 `seq` 去重是防御性设计）；客户端按 `seq` 去重即可。
- **连接不关闭（已终态）**：已终态 Generation 应重放终态后关闭；若仍挂着，检查是否为 `generation.completed` 之后新开的连接（此时 `after_seq` 应 ≥ 终态 seq → 服务端直接关闭）。
- **ping 过多**：`ping` 间隔 15s（生产默认）；客户端不应据此判事件缺失。

---

## 8. 头像上传失败

**症状**：`POST /api/v1/avatar-assets` 返回 400 / 413。

**检查命令**
```bash
curl -s http://127.0.0.1:4000/api/v1/avatar-assets \
  -H "Authorization: Bearer $AUTH_TOKEN" | jq .            # 已有资源
journalctl -u yanlan.service -n 100 --no-pager | grep -iE 'avatar|mime|magic'
ls -ld "$(grep AVATAR_DATA_DIR /etc/yanlan.env 2>/dev/null | cut -d= -f2 || echo /opt/yanlan/current/data/avatars)"
```

**处理**
- **400 `validation_error`**：MIME 不在白名单 / 魔数与声明不一致 / base64 非法 → 用合法图片（白名单见实现 `src/avatar/`）重传。
- **413 `payload_too_large`**：超过 `MAX_REQUEST_BODY_BYTES`（缺省 1MB）→ 用更小图片，或调大环境变量后重启。
- **404（content 读取）**：磁盘文件缺失（被手动删 / 目录搬移）→ 文件级恢复（见 ops/README 备份），DB 元数据仍在。
- 目录不可写 → 修正 `AVATAR_DATA_DIR` 属主 / 权限（`yanlan` 用户可写）。

---

## 9. 磁盘 / DB 水位告警（journald `[diskcheck]`）

**症状**：`journalctl -u yanlan-diskcheck.service` 输出 `[diskcheck]` warn（磁盘可用 < 20%，或 `chat_backend` DB 大小 > 1 GiB）。此检查**只读**，不进 `/readyz`（8-5）。

**检查命令**
```bash
journalctl -u yanlan-diskcheck.service -n 50 --no-pager
df -hP "$(grep AVATAR_DATA_DIR /etc/yanlan.env 2>/dev/null | cut -d= -f2 || echo /opt/yanlan/current/data/avatars)"
runuser -u postgres -- psql -d chat_backend -Atqc "SELECT pg_database_size('chat_backend')"
systemctl list-timers --all | grep -E 'yanlan-(backup|diskcheck)'
```

**处理**
- **磁盘 < 20%**：手工清理（不自动删）：旧 release 由部署流程保留（不自动删），确认后人工清理；备份 retention 14 天由 `yanlan-backup.timer` 管理；头像/日志占满 → 迁移 `AVATAR_DATA_DIR` 或扩盘。
- **DB > 1 GiB**：`chat_backend` 单用户历史量大 → 评估 archive；确认不需要历史时走备份 + 重建（**禁止 `DROP DATABASE chat_backend`，见 ops/README「禁止」**）；正常记录无需处理（仅告警）。
- **告警误报 / fail-open**：单次检查失败只 warn 不退出非零（只读巡检不触发监控误报）。

---

## 10. 快速自检清单

```bash
curl -fsS http://127.0.0.1:4000/healthz && echo OK        # 进程存活
curl -fsS http://127.0.0.1:4000/readyz  && echo READY      # 就绪（配置 + DB）
systemctl status yanlan.service --no-pager | head -5
journalctl -u yanlan.service -n 50 --no-pager | tail -20
journalctl -u yanlan-backup.service -n 20 --no-pager       # 备份最近一次
journalctl -u yanlan-diskcheck.service -n 20 --no-pager    # 磁盘/DB 水位
```
