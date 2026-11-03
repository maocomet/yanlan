> 当前维护说明（2026-10-27）：本页含历史服务与部署模板，不能据此认定当前生产拓扑。执行前请阅读 [当前维护规则](../docs/maintenance.md)，逐一核实实际服务版本；本轮未部署或停用任何服务。

# Yanlan Backend · 部署运维说明（v0.2 / Gate 8）

本目录存放檐岚 Backend 的 systemd / 部署骨架。真实执行涉及 VPS 写操作，必须先获人工批准；本文命令不得用于身份不明确的 staging/production 数据库。

## 部署模型

```text
https://yanlan.maomao.im ──▶ Cloudflare Tunnel ──▶ http://127.0.0.1:4000
                                                     （cloudflared，token 模式）
                                                          │
                                                          ▼
                                 systemd: yanlan.service（User=yanlan）
                                 /opt/yanlan/current ──▶ releases/<ts>/
```

- 公网入口只有 Cloudflare Tunnel；服务本身只监听 `127.0.0.1:4000`。
- 隔离 Node 22 LTS：`/opt/yanlan/runtime/node`（不替换系统 Node 20）。
- 环境变量在 `/etc/yanlan.env`（root:root 0600，不入 Git / release）。

## Canonical 标识（4.0 一次钉死）

| 项 | 值 |
|---|---|
| systemd unit | `yanlan.service` |
| Linux user/group | `yanlan` |
| release root | `/opt/yanlan`（`releases/<ts>/` + 顶层软链 `current -> releases/<ts>`） |
| env | `/etc/yanlan.env`（0600 root） |
| runtime | `/opt/yanlan/runtime/node` |
| PG database / role | `chat_backend` / `chat_backend` |
| 端口 / 监听 | `4000` / `127.0.0.1` |
| 公网域名 | `yanlan.maomao.im`（Cloudflare） |

## VPS 首次装配（一次性，需人工批准）

```bash
# 1. 专用系统用户（无 sudo，不加无关 group）
adduser --system --group --home /opt/yanlan --no-create-home --shell /usr/sbin/nologin yanlan

# 2. 目录布局
install -d -o root -g root -m 0755 /opt/yanlan/releases
install -d -o root -g root -m 0755 /opt/yanlan/runtime

# 3. 隔离 Node 22 LTS（不碰系统 Node 20）
#    VERSION=$(curl -fsSL https://nodejs.org/dist/index.json | python3 -c "...latest v22...")
#    curl -fsSLO https://nodejs.org/dist/${VERSION}/node-${VERSION}-linux-x64.tar.xz
#    tar -xJf node-${VERSION}-linux-x64.tar.xz -C /opt/yanlan/runtime --strip-components=1
#    最终路径: /opt/yanlan/runtime/node/bin/node + bin/npm

# 4. /etc/yanlan.env（root:root 0600）—— 真实值由人工提供，绝不自动生成/覆盖
#    AUTH_TOKEN / SECRET_MASTER_KEY（32 raw bytes Base64）为待人工项

# 5. 安装 systemd unit
install -o root -g root -m 0644 ops/yanlan.service /etc/systemd/system/yanlan.service
systemctl daemon-reload && systemctl enable --now yanlan.service
```

## 发布（每次发版）

```bash
# 本地：构建 + 打包（产物仅 dist/ scripts/ drizzle/ package*.json）
npm run build && npm run build:scripts
tar -czf yanlan-release.tgz \
    --exclude='.git' --exclude='.env*' --exclude='node_modules' \
    --exclude='src' --exclude='tests' --exclude='reports' \
    dist scripts drizzle package.json package-lock.json

# 上传到 VPS 后（root）
ops/deploy.sh /path/to/yanlan-release.tgz
```

`ops/deploy.sh` 自动完成：建 release → `npm ci --omit=dev` → preflight → 原子切 `current` → restart → healthz/readyz → 失败切回 previous。**旧 release 一律保留，不自动删除。**

### migration 0000–0013 门禁

1. 记录当前 release、服务状态、`healthz/readyz`、数据库精确名称和 Drizzle journal；确认无 active Generation/Worker run 与非 idle 会话。
2. 先运行 `ops/backup.sh`，并用 `pg_restore --list` 校验新备份；记录文件名和回滚点，不在报告中记录连接串或 Secret。
3. 使用标准构建产物：`npm run build:scripts` 后入口必须是 `dist/scripts/migrate.js` 与 `dist/scripts/verify-migrations.js`，禁止使用含 checkout/worktree 名的路径。
4. `DATABASE_URL` 只由 root-owned 环境在进程内提供；先只读核验 `current_database()` 精确匹配目标。存在 staging/production/共享库歧义时立即停止。
5. 执行 `npm run db:migrate`，再执行 `npm run verify:migrations`。验收 journal 必须连续为 `0000`–`0013`，并检查关键 FK/ON DELETE、CHECK、索引、回填哨兵和既有数据计数；第二次 migrate 必须幂等。`0013` 新增附件 owner、发布/删除恢复状态与 owner 索引；历史行仅在可唯一确定用户时回填，否则保持 `NULL` 并在读取/关联路径 fail-closed。
6. 原子切换 release，正常重启 Backend/Worker，再验 `healthz/readyz`、socket owner/group/mode、active run/Generation 和非 idle DB session 均收口。

仓库 verifier 支持空库、`0010→0013`、`0012→0013` 与权威 `v0.1-backend`（该 tag 的 `0000`–`0003`）升级路径。真实演练只能使用名称明确以 `_test` 结尾的一次性隔离数据库，结束后精确删除并确认不存在。

## 回滚（应用级）

```bash
# 手动：把 current 切回上一个 release 并重启
PREV=$(readlink /opt/yanlan/current)
RELEASE=$(ls -1t /opt/yanlan/releases/ | sed -n 2p)   # 上一个
ln -s /opt/yanlan/releases/$RELEASE /opt/yanlan/current.tmp.$$
mv -Tf /opt/yanlan/current.tmp.$$ /opt/yanlan/current
systemctl restart yanlan.service
curl -fsS http://127.0.0.1:4000/healthz && curl -fsS http://127.0.0.1:4000/readyz
```

应用级失败先把 `current` 切回上一 release 并正常重启。migration 采用只向前策略：不得在失败现场擅自执行 destructive down migration；保留 journal、日志和备份证据，由复审决定向前修复或在停写条件下从已验证备份恢复。

## Claude Code Worker

生产模板为 `deploy/systemd/yanlan-cc-worker.service.example`：独立 `claude` nologin 用户、`Group=yanlan`，仅通过 `/run/yanlan/*.sock` 与 Backend/Tool Runtime 通信，不开放公网端口。工作区、私有临时目录和 `CLAUDE_CONFIG_DIR` 位于 `/var/lib/yanlan-cc`；Secret 只在 root-owned `EnvironmentFile` 中，禁止放入 argv、Git 或 journal。

- Node 与 Claude 使用受审绝对路径；Claude binary 按版本目录固定，`DISABLE_AUTOUPDATER=1`、`DISABLE_UPDATES=1`。
- systemd 保持 `NoNewPrivileges`、`ProtectSystem=strict`、受限 `ReadWritePaths`、`LimitNOFILE`、`MemoryMax`、`CPUQuota`、`TasksMax`；socket 必须为预期 owner/group/mode。
- 版本升级：新建版本化 binary 目录 → 离线核验版本/文件 → 更新 unit 的绝对路径 → `daemon-reload` → 正常 restart → health/ready、socket、无 orphan child 验证。旧版本保留作回滚，不改交互式全局 symlink。
- OAuth 重新登录必须由用户在受控终端完成，Token 只写 root-owned Secret 文件；不得要求用户把 Token 发到聊天。登录失败时 Worker fail-closed，不启用危险权限或 `--dangerously-skip-permissions`。
- quota 内部端点缺省关闭；开启时仅低频刷新，使用至少 10 分钟 TTL、有界 last-good 与 429 退避，失败不得阻塞聊天。

## 备份 / 恢复（4.11）

**备份**：每日 `04:37` 由 `yanlan-backup.timer` 触发 `yanlan-backup.service`，运行 `ops/backup.sh`：
- `pg_dump -Fc chat_backend` → `/var/backups/yanlan/chat_backend-<UTC ts>.dump`
- 认证走 `runuser -u postgres`（peer auth），备份路径**不持有 DB 口令**
- `pg_restore --list` 校验后才原子 rename（`.partial` → `.dump`，同文件系统）
- retention：14 天，仅删 `chat_backend-*.dump` 且超期文件（不碰其他文件）
- 手动触发：`systemctl start yanlan-backup.service`
- 查看：`systemctl list-timers --all | grep yanlan-backup`；`journalctl -u yanlan-backup.service -n 50`

**恢复演练**：`ops/restore.sh`（安全边界：**只允许恢复目标 `chat_backend_restore_test`**，默认拒绝 production）：
```bash
ops/restore.sh --status               # 只读三库状态
ops/restore.sh <dump>                 # CREATE chat_backend_restore_test + pg_restore
ops/restore.sh --drop                 # 验收后删除 chat_backend_restore_test
```
- 恢复目标不存在时自动 CREATE；已存在则 STOP（不自动 DROP，须人工判断遗留）
- 恢复永不写入 `chat_backend` / `chat_backend_test`
- 完整演练流程：先备份 → `restore.sh <dump>` → 验证 schema/行数/关键约束 → `restore.sh --drop`

**禁止**：`DROP DATABASE chat_backend` / `chat_backend_test`；`pg_restore` 直接进正式/常规测试库；`rm -rf /var/backups/yanlan`；宽泛 wildcard 删除；修改 PostgreSQL 配置；停止 PostgreSQL。

## 磁盘 / DB 大小检查（8.2）

每日 `04:47` 由 `yanlan-diskcheck.timer` 触发 `yanlan-diskcheck.service`，运行 `ops/disk-check.sh`：

- **磁盘**：`df -P` 检查 `AVATAR_DATA_DIR`（缺省 `/opt/yanlan/current/data/avatars`，目录不存在时沿路径向上取最近存在祖先）所在分区可用空间，`< 20%` → warn；
- **DB 大小**：`runuser -u postgres -- psql -d chat_backend -Atqc "SELECT pg_database_size('chat_backend')"`，`> 1 GiB` → warn；
- **只读检查**：不清理 / 不扩容 / 不进入 readyz 决策（8-5 / §11）；DB 大小走 postgres peer auth，**不接触任何 DB 口令**；脚本/unit 不含 Secret；
- **fail-open**：任一检查失败只 warn 不退出非零（只读巡检不触发监控误报）；
- 输出进 journald（`[diskcheck]` 前缀）：`journalctl -u yanlan-diskcheck.service -n 50`；
- 手动触发：`systemctl start yanlan-diskcheck.service`；
- 定时器查看：`systemctl list-timers --all | grep yanlan-diskcheck`。

安装（VPS 写操作，additive / reversible；安装前先告知）：
```bash
install -o root -g root -m 0755 ops/disk-check.sh /opt/yanlan/ops/disk-check.sh
install -o root -g root -m 0644 ops/yanlan-diskcheck.service /etc/systemd/system/yanlan-diskcheck.service
install -o root -g root -m 0644 ops/yanlan-diskcheck.timer   /etc/systemd/system/yanlan-diskcheck.timer
systemctl daemon-reload
systemctl enable --now yanlan-diskcheck.timer
```

回滚：`systemctl disable --now yanlan-diskcheck.timer` + 删除 `/etc/systemd/system/yanlan-diskcheck.{service,timer}` + `/opt/yanlan/ops/disk-check.sh` + `daemon-reload`（不影响既有服务）。

## HTTP 健康巡检（cron）

`ops/yanlan-healthcheck.sh` 每次检查生产域名的 `/healthz` 与 `/readyz`：两者都必须返回 2xx 且
`status=ok`，`/readyz` 还必须满足 `checks.db=ok`。异常和恢复写入 syslog；异常时向 ntfy
专属主题推送，持续异常每次巡检都会再次提醒。

- cron：`ops/yanlan-healthcheck.cron`，每 6 小时执行一次；
- 配置：`/etc/yanlan-healthcheck.conf`，必须为 `root:root 0600`，包含 `NTFY_TOPIC`；
- 脚本：`/usr/local/sbin/yanlan-healthcheck`，`root:root 0755`；
- 状态：`/var/lib/yanlan-healthcheck/state`；
- 日志：`journalctl -t yanlan-healthcheck`；
- 手动验证：`sudo /usr/local/sbin/yanlan-healthcheck`。

配置示例（真实随机 topic 不进 Git）：

```sh
BASE_URL='https://yanlan.maomao.im'
NTFY_SERVER='https://ntfy.sh'
NTFY_TOPIC='replace-with-a-long-random-topic'
```

安装：

```bash
install -o root -g root -m 0755 ops/yanlan-healthcheck.sh /usr/local/sbin/yanlan-healthcheck
install -o root -g root -m 0644 ops/yanlan-healthcheck.cron /etc/cron.d/yanlan-healthcheck
install -o root -g root -m 0600 <prepared-config> /etc/yanlan-healthcheck.conf
```

## Cloudflare（4.10 已接入，人工面板动作）

主隧道 `cloudflared` 为 token 模式（`/etc/systemd/system/cloudflared.service`，`--token-file /etc/cloudflared/token`），ingress 在 Cloudflare 面板远程管理，本机无 config.yml。`yanlan.maomao.im → http://127.0.0.1:4000` 已作为**新增一条 Public Hostname** 接入既有 token 隧道（人工面板操作，未改其他 hostname / ingress / `/etc/cloudflared`，未 restart cloudflared）。DNS CNAME 由面板自动生成（proxied）。

- 验证：`curl -fsS https://yanlan.maomao.im/healthz` / `/readyz` → 200
- 回滚：面板删除 `yanlan` 这条 Public Hostname 即停止路由；不删 tunnel / credentials / 其他 hostname

## 禁止

- 不 `rm -rf /opt/yanlan`、不删旧 release、不删 `/etc/yanlan.env`、不删 systemd unit、不删 `yanlan` user。
- 不替换系统 Node 20 / 不改全局默认 Node。
- `/etc/yanlan.env` 绝不进 Git / release / 报告。
- 不自动生成/覆盖正式 Secret（`AUTH_TOKEN` / `SECRET_MASTER_KEY` 需人工提供）。
- 不改 nftables；不动其他项目 systemd 单元。
- 不 push / force push。
