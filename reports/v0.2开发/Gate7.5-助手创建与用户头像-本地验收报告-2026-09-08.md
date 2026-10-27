# Gate 7.5 助手创建与用户头像本地验收报告（2026-09-08）

## Gate 7.5 R1 复审返修状态

- [x] P1-1：待配置助手跨刷新/跨设备恢复与会话创建 fail-closed；隔离 PostgreSQL 配置、同步、会话门禁及竞态用例已实跑。
- [x] P1-2：头像设置/清空与资源软删除竞态；本人/助手双向 barrier、审计回滚与通知次数已在隔离 PostgreSQL 实跑。
- [x] R1 追加 P1：普通 profile PATCH 与配置完成并发时不得将 `configuration_state` 从 ready 回退为 pending；双方向 barrier 与审计失败回滚已实跑。
- [x] R1 追加 P2：编辑已 ready 且零会话的助手只保存并刷新原界面，不创建或打开会话。
- [x] R1 最后返修：标准 migration 构建入口不再依赖 checkout/worktree 目录名；`db:migrate` 与 `verify:migrations` 均映射到稳定真实产物，并有构建后自动门禁。

以上三个 P1 的代码、聚焦测试、完整非 DB 回归及隔离 PostgreSQL 证据现已齐全；Gate 7.5 总项继续保持未完成，等待真实账号桌面与实体手机跨设备闭环。

### R1 实现与当前证据（2026-09-08）

- 分支 `codex/v0.2-gate75-r1-p1-fixes`，独立 worktree `C:\Users\hp\.codex\worktrees\a35e\yannan`，精确基线 `ef0a14c12f9843bc2d5f08a546583b5a6ea6212e`；该提交与 `codex/v0.2-gate7-r3-real-validation` 当时 HEAD 一致且祖先核验 exit 0。未修改 `D:\yannan` 主工作区或其他 worktree。
- 本次追加返修从洁净 HEAD `de0f126ba979604b158cc1bae6851ffc57377156` 开始；分支、精确 HEAD、祖先关系与独立 worktree 均核验通过。仍未修改 `D:\yannan` 主工作区或其他 worktree。
- P1-1 新增唯一 `pending|ready` 解析/写入契约。缺失、未知字符串、非法类型均 fail-closed 为 `pending`；普通 profile patch 禁止写 `configuration_state`。Agent 列表、详情、sync bootstrap/changes 正式返回配置状态，Agent 的同步 `updated_at` 取 actor/profile 较新值。专用完成接口在事务内锁 profile、确认 Runtime 已落库后才置 ready，审计同事务，重复完成不重复审计或通知。会话创建对非 ready 返回项目既有 `409 invalid_state`。
- UI 对 pending 明示“待配置”，点击恢复同一助手的向导，不进入聊天或自动建会话；Runtime/模型/MCP 加载开始时先清空旧选项，任一加载失败均禁止提交。创建/续配仍使用同一助手 ID，各写步骤幂等；ready 后才进入或按需创建会话。
- P1-2 的统一锁序为 `avatar_asset FOR UPDATE` → `user_account` 或 `agent_avatar_state` 引用方行。软删除、本人设置/清空、助手设置/清空均遵守该顺序；资源 active 校验在锁内。软删除数据与 `avatar_asset.delete` 审计同事务；本人变更数据与审计同事务；`sync.updated` 统一只在事务成功返回后触发，幂等无变化、冲突或回滚均不通知。
- 新增 PostgreSQL barrier hooks：`beforeAssetLock` 与 `afterAssetLock` 精确证明第二个事务阻塞在同一资源行，不使用 sleep；用例覆盖本人 PUT-vs-DELETE、助手 set-vs-DELETE、state/history、审计失败回滚及通知次数。
- 追加 P1 将普通 profile PATCH 的 actor/profile 读取、部分合并、upsert 与 AuditLog 全部收进同一事务，并与配置完成接口统一使用 `agent_profile FOR UPDATE`。明确锁序为“事务 → profile 行锁 → 基于锁后最新值合并/写入 → 审计 → commit”；通知只在事务成功返回后一次触发。生产 `AgentProfile` 写路径复查结果：创建事务只插入初始 pending；普通 profile PATCH 使用上述行锁；配置完成使用同一行锁置 ready；不存在其他用陈旧整份 `user_managed` 覆盖配置状态的生产路径。
- 新增不依赖 sleep 的 profile barrier 用例覆盖 PATCH 先锁/complete 等待、complete 先锁提交/PATCH 后读取 ready、普通字段保留、最终 ready，以及审计失败时 profile 回滚且不通知；31 个 Agent/Runtime 配置数据库用例已在本轮一次性隔离 `_test` 库全部实跑通过。
- 追加 P2 现在仅在“新建助手”或“pending 首次配置完成”时创建并打开默认会话；编辑已 ready 助手只保存、同步刷新并停留原界面。首会话幂等键按 agent ID 稳定生成。浏览器受控 fake API 已验证 ready 助手在保存前后会话数均为 0。
- 已通过：`npm run typecheck`、`npm run build`、`npm run build:scripts`、修改范围 targeted ESLint、`node --check`、完整浏览器自动化（9 + 29 checks）、完整非 DB Vitest（66 files passed / 42 skipped；626 passed / 494 skipped）。
- R1 数据库终验已按用户单独授权完成：仅使用 SSH 别名 `cc` 对应主机的本机 Unix-socket PostgreSQL，创建本轮唯一一次性库 `gate75_r1_20260908_dcbef5b2_test`，执行前核验 exact `current_database`、新建标记、public user relation=0，且明确不等于已知业务/staging/shared 库。未读取或记录连接 Secret，未调用真实模型或外部服务。

### R1 追加复审验证（基线 `de0f126`）

| 命令/范围 | 结果 |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `npm run build` | exit 0 |
| `npm run build:scripts` | exit 0 |
| 修改范围 targeted ESLint | exit 0 |
| `node --check ui/gate75.js` 与浏览器测试脚本 | exit 0 |
| 配置状态聚焦 Vitest（显式 `SKIP_DB_TESTS=1`） | exit 0：2 passed / 31 skipped；31 个 DB 用例只记 skipped |
| `npm test --prefix ui/tests` | exit 0：Gate 5 为 9 checks，Gate 6/7.5 为 29 checks |
| 完整非 DB Vitest（显式 `SKIP_DB_TESTS=1`） | exit 0：66 files passed / 42 skipped；626 passed / 494 skipped |
| 安全 `_test` PostgreSQL 能力探测 | exit 0：三个相关环境变量均未设置，5432/5433 不可达，psql/Docker/Podman 均不存在；未运行 migration/DB tests |
| `git diff --check` | exit 0 |

### R1 隔离 PostgreSQL 终验（基线 `55de628`）

- 执行前重新核验独立 worktree、分支 `codex/v0.2-gate75-r1-p1-fixes`、洁净 HEAD `55de62825600abaf012f8f96a99cab5f0fb157d7` 与祖先链，均通过。第一次准备的空库 `gate75_r1_20260908_ce225a6a_test` 因用户误发暂停消息而在 migration 前安全删除；恢复后重新创建全新库 `gate75_r1_20260908_dcbef5b2_test`，没有复用前一目标或共享库。
- `npm run db:migrate` 在数据库连接前 exit 1，原因是该脚本寻找不存在的 `dist/scripts/migrate.js`，而本 worktree 实际脚本输出为 `dist/yannan/scripts/migrate.js`；随后直接执行同一构建产物 `node dist/yannan/scripts/migrate.js` exit 0。migration journal=13，public tables=33，indexes=90，check constraints=48；`tests/schema.test.ts` exit 0，7/7 passed。
- `tests/agent-runtime-config.test.ts` 最终 exit 0，31/31 passed，覆盖 pending/ready 严格状态、complete、bootstrap/changes、pending 会话门禁、未知状态 fail-closed、profile PATCH↔complete 双方向 barrier、普通字段保留、审计失败回滚与通知次数。首次全文件为 29 passed / 2 failed，定位为 sync 测试错误地使用 legacy Bearer 而非 device session cookie；修正夹具后聚焦 2 passed / 29 skipped，再全文件 31/31 passed。
- `tests/avatar-route.test.ts` exit 0，22/22 passed，覆盖本人头像与助手头像、PUT/set-vs-soft DELETE barrier、统一锁序、审计失败回滚、历史与 sync 通知次数。
- `tests/gate6-account-sync.e2e.test.ts` 最终 exit 0，25/25 passed；夹具显式把非向导测试 Agent 准备为 ready，并针对每连接 SSH 握手的高延迟预热测试池、扩大测试/收尾时限。此前失败和超时均保留为诊断过程，未计为通过。
- `tests/conversation-message.test.ts` 最终 exit 0，20/20 passed；首次修正 pending 夹具后 20 项断言均通过但 afterAll 在 60 秒超时，扩大仅测试收尾时限后命令完整 exit 0。`tests/generation-create.test.ts` 独立 exit 0，25/25 passed。最终数据库验收合计 130 passed、0 skipped（7+31+22+25+20+25）。
- 静态与非 DB 复验：`npm run typecheck`、`npm run build`、`npm run build:scripts`、三个修改测试文件的 targeted ESLint 均 exit 0；完整非 DB Vitest 最终 exit 0，66 files passed / 42 skipped，626 passed / 494 skipped。首次非 DB 命令因受限沙箱无法加载 Vitest 配置而 exit 1、0 项执行，获准后原命令通过；494 skipped 均保持为 skipped，没有冒充 passed。
- 收口前在目标库确认 active Generation=0、除检查自身外非 idle session=0。停止本机代理后，普通 `dropdb` 因 4 条仅连接该随机测试库的 idle 会话被 PostgreSQL 拒绝且未删除；核验会话全部为该库本地 Unix-socket `postgres` idle 连接后，仅终止这 4 条本任务会话，再普通 `dropdb` exit 0，`remaining=0`。本机 5432/5433 listener=0，本任务代理/SSH/Node/Vitest 进程=0，临时辅助文件已删除；未触碰其他库、进程或文件。
- 本轮数据库夹具修正独立提交为 `e11b096`；未 amend、push、tag、Release、部署或进入 Gate 8。三个 P1 子项据真实数据库证据恢复为 `[x]`，Gate 7.5 总项仍未完成。

### R1 标准 migration 入口返修（基线 `d4d5a6d`）

- 根因是 `tsconfig.scripts.json` 位于仓库根却配置 `rootDir: ".."`：TypeScript 以 worktree 父目录作为公共源码根，当前 checkout 目录名因而进入相对输出路径，生成不稳定的 `dist/<checkout-name>/scripts/*`。修复为仓库根 `rootDir: "."`、`outDir: "dist"`，产物稳定为 `dist/scripts/*` 与 `dist/src/*`。
- `package.json` 的两个标准命令继续明确指向 `dist/scripts/migrate.js` 与 `dist/scripts/verify-migrations.js`；`build:scripts` 编译完成后立即运行 `verify-script-entrypoints`，同时核验 tsconfig 根/输出目录、两个 package script 的最终 node 目标和两个真实文件。回归使用动态临时 checkout 名验证，不写死当前 `yannan` 或 worktree 名，并覆盖错误 rootDir、目录名泄漏及缺少任一入口时 fail-closed。
- 安全入口探测还发现 verifier 只接受 0000–0011，而仓库已有 0012；同步将 journal 契约更新为连续 0000–0012 共 13 项，空库/0010 升级文案与流程更新至 0012，并将 `user_account_avatar_asset_id_idx` 纳入完整 schema 关键索引断言。
- 验证：`npm run typecheck`、`npm run build`、`npm run build:scripts` 与 targeted ESLint 均 exit 0；聚焦 Vitest 最终 2 files、22 passed、0 skipped、exit 0。首次受限沙箱运行在 Vitest 启动前 exit 1、0 项执行，获准后通过。
- 两个标准 npm 命令均在明确移除 `DATABASE_URL` 后完成构建、打印双入口 verified，并进入各自稳定 CLI：`npm run db:migrate` 按设计以“DATABASE_URL 未配置”exit 1；`npm run verify:migrations` 先确认 journal 0000–0012，再按设计以“DATABASE_URL 未配置”exit 1。另以无数据库副作用的模块导入探测确认两个编译入口及导出存在，exit 0。这里的两个 exit 1 是安全 fail-closed 证据，不记作 migration 通过；上一节 130 项真实数据库证据仍来自已删除的一次性 `_test` 库。
- 本返修不改变 migration SQL 或运行时业务代码，因此当轮无需再次连接 VPS；没有创建数据库、隧道或测试进程。修复独立提交为 `0ef7b32`，未 amend、push、部署、tag/Release 或进入 Gate 8。其后的 staging 部署证据以紧接的 2026-09-09 小节为准。

### CC VPS staging 部署与零模型预验收（2026-09-09）

- 部署前在集成 worktree `D:\yannan.worktrees\v0.2-gate5-gate6` 核验分支 `codex/v0.2-gate5-gate6-integration`、洁净 HEAD `654bc9e3713e207b02b15674d6c69ed45e4cc4de`，并确认 `d289794e19195763299659f6a683e8daab689ebd`、`d2d36096385fb14af90ef885922fb0c57f0d9414` 均为其祖先。只连接获准 SSH 别名 `cc`；未连接 Fuxia 或其他主机。
- staging 身份门禁：units 为 `yanlan-gate7-staging.service` 与 `yanlan-cc-worker-gate7-staging.service`，应用只监听 `127.0.0.1:4400`，数据库精确为 `yanlan_gate7_staging_test`。migration 前 journal=12（0000–0011）、0012 schema 对象不存在、active Generation=0、Worker active_runs=0、Claude child=0、非 idle DB session=0。未读取或输出 Secret/OAuth。
- 为实现版本化 release 与原子切换，Backend、Worker、MCP bridge 统一改走 `/opt/yanlan/staging-current`，提交 `6c68808`；聚焦部署模板 6/6 passed。部署过程中进一步修复 Worker 启动就绪检测（`8f69bb1`、`0142d5a`）和 Node 通过 symlink 启动时主入口误判（`7a30fa4`，Worker 配置与部署模板聚焦 10/10 passed）。全部为独立提交，未 amend。
- 本地每轮必要修复均执行 `npm run typecheck`、`npm run build`、`npm run build:scripts`，exit 0；`build:scripts` 明确验证 `dist/scripts/migrate.js` 与 `dist/scripts/verify-migrations.js`。最终归档 SHA-256 为 `65cd9f7ad871777c8914c3d447e0bc1f4b6be6b99a262adfed740817fc4a14f4`，远端校验一致；依赖 lock SHA-256 与旧 staging release 一致。
- 收口回归：修改范围 targeted ESLint exit 0；`npm test --prefix ui/tests` exit 0，Gate 5 为 9 checks、Gate 6/7.5 为 29 checks；显式 `SKIP_DB_TESTS=1` 的完整 Vitest exit 0，67 files passed / 42 skipped，633 passed / 494 skipped、0 failed。skipped 保持为 skipped，未冒充数据库通过。
- migration 使用版本化 release 中的标准稳定入口 `dist/scripts/migrate.js`，仅对上述 staging 数据库应用 0012；连续 journal 断言从 `dist/scripts/verify-migrations.js` 导入执行。第一次应用与第二次幂等重跑均 exit 0，最终 journal=13；两列、索引与 restrict FK 精确存在。完整 verifier CLI 因会创建额外数据库而超出本轮授权，未执行，不记为通过。
- 过程保留真实失败：首次部署脚本在停服前因保留计数表名写错而 exit 1，确认无 release/service/DB 变化后删除仅含三份配置副本的本任务 partial backup；随后三次新应用后置门禁分别暴露 Worker 启动排序、私有 Tool Runtime 401 被误判、symlink 主入口判断缺陷，均 exit 1 并自动恢复旧 release 与两个 staging 服务。0012 已成功向前应用后不做逆迁移。根因均修复并补回归，最终部署 exit 0。
- 最终 release 为 `/opt/yanlan/releases/gate75-staging-7a30fa4`，`/opt/yanlan/staging-current` 精确指向该目录，`DEPLOYED_COMMIT=7a30fa40a11b71155239678f891cae10a7b8eedf`。旧 release `/opt/yanlan/releases/gate7-r3-staging` 保留。migration 前备份位于 `/var/backups/yanlan/gate75-staging-20260909T085057Z-6c68808`，最终切换前的 post-0012 备份位于 `/var/backups/yanlan/gate75-staging-20260909T091933Z-7a30fa4`；均保留 dump SHA-256 文件。
- 终验：Backend/Worker health 与 ready 通过；Tool Runtime socket=`yanlan:yanlan 0660`，Worker socket=`claude:yanlan 0660`；端口 4400 owner 与 Backend MainPID 一致；active Generation=0、Worker active_runs=0、Claude child=0、非 idle DB session=0。零模型公开 smoke exit 0：`auth/status` 表示空账号待初始化，`/app/`、manifest、Service Worker、Gate 7.5 JS 四项通过；Agents/本人头像/sync bootstrap+changes/Provider/MCP 六个受保护端点无凭据均为 401。
- 受保护 API 的正向 DTO/sync smoke 未执行：当前 staging 无 user/device session，而消费 `AUTH_TOKEN` 会违反本轮“不得读取 Secret”，创建账号又会违反“不得改用户数据”。该项如实记为 skipped，留待用户真实登录阶段；未调用 Claude/Sonnet、OB、Quota、Provider 或任何外部模型/写操作。
- 当前 CC 上 80/443 listener=0，nginx/caddy/apache2/cloudflared 均 inactive；仅确认 staging 仍为环回入口，没有可供手机访问的 HTTPS staging 入口。未读取或修改 GOST 配置，未改 DNS、Cloudflare、证书、UFW、反向代理或 production 流量。下一步必须由用户确定精确 staging 子域名，并在反向代理目标、TLS 前置与本机 health/ready 复核后另行授权 DNS/证书操作；不得猜域名。
- Gate 7.5 继续为 `[~]`：代码、自动化、隔离 PostgreSQL、集成、staging migration 0012 与零模型预验收完成；真实账号桌面 + 实体手机登录、首助手、首次聊天、本人头像、跨设备同步、PWA 安装/离线、设备撤销与长期登录尚未执行。Gate 8 未开始。

### 独立 Cloudflare Tunnel 安全接入准备（2026-09-09）

- 从集成分支洁净 `34ff0a60482f11851e85d27c3baa34a94a649240` 开始，确认 staging-current 仍精确指向 `/opt/yanlan/releases/gate75-staging-7a30fa4`，Backend/Worker active+ready，应用仅监听 `127.0.0.1:4400`，80/443 无 listener。公开只读 DNS 查询显示 `yanlan-staging.maomao.im` 当时不存在记录；未查询或修改 Cloudflare 控制面，未触碰 `yanlan.maomao.im`、`brain.maomao.im` 或其他 hostname/ingress。
- CC VPS 原先未安装 cloudflared，也不存在其 unit、config 或 token-file。按 Cloudflare 官方签名 apt 仓库安装 `cloudflared 2026.8.3`；包来源为 `https://pkg.cloudflare.com/cloudflared`，key fingerprint=`CC94B39C77AE7342A68B89628A682D308D4E5E73`，二进制 SHA-256=`f29324fe934d1e100617484c78deef803c4dc2cd351d645bbde42e96b4fccc5e`。没有执行 login、tunnel create、route 或 run。
- 新增独立 `cloudflared-yanlan-cc-staging.service`：专用 `cloudflared-yanlan` nologin 用户，无 capabilities，metrics 仅 `127.0.0.1:20242`，启动前检查 token-file 非空和本机 `/readyz`；远程管理 Token 只允许从 `/etc/yanlan/cloudflared/yanlan-cc-staging.token` 读取，不进入 argv、Git、日志或报告。目录为 `root:cloudflared-yanlan 0750`，unit 为 `root:root 0644`，交互 helper 为 `root:root 0700`；Token 当前不存在，unit 为 disabled/inactive。首次用 `ExecStartPre` 验证时发现 `Restart=on-failure` 会在缺 Token 后进入重试，立即停止 exact unit；修复提交 `2cfb794` 改用 `ExecCondition`。修正版显式 start 被 condition 安静跳过，立即与 6 秒后均为 inactive，未产生 cloudflared 进程或 listener。
- staging HTTPS origin 配置已改为 `COOKIE_SECURE=true` 与 `MCP_OAUTH_REDIRECT_URI=https://yanlan-staging.maomao.im/api/v1/mcp-oauth/callback`；既有 drop-in 中的旧 loopback callback 也做了唯一精确替换。`MCP_OAUTH_ALLOWED_ORIGINS` 与 `MEMORY_RECALL_MCP_ORIGIN` 继续保持 `https://brain.maomao.im`，没有把 staging hostname误当成上游 MCP origin。模拟新 Host 的同源无会话 POST 到认证层返回 401，伪造跨源返回 403，证明 Origin/CSRF 门禁兼容；manifest、SW scope 与资源 URL 均为 `/app/` 同源相对路径，无需 hostname 特判。
- 变更前 staging unit 与 OAuth drop-in 的恢复副本位于 `/var/backups/yanlan/cloudflare-prep-20260909T1115Z-727af7b`（`root:root 0700`）。回滚限定为：停止并 disable **仅 exact** `cloudflared-yanlan-cc-staging.service`，从该目录恢复 staging unit/drop-in，daemon-reload 后只重启 staging Backend/Worker；若用户之后已创建 Public Hostname，则仅删除 `yanlan-staging.maomao.im` 对应 route，并保留/另行处理独立 tunnel，不得触碰任何其他 hostname 或旧 Fuxia tunnel。
- 本地验证：typecheck、build、build:scripts、targeted ESLint 均 exit 0；部署/PWA 聚焦 2 files / 13 tests passed、0 skipped/failed；`build:scripts` 再次确认两个标准 migration 入口。远端 systemd verify exit 0，最终 Backend/Worker active+ready、active Generation=0、Worker active_runs=0、Claude child=0、非 idle DB session=0；80/443/20242 无 listener，4400 仍唯一 loopback listener。所有本轮 `/tmp` helper/stage 已精确清理。
- 当前明确停在 Cloudflare 人工控制面与 Token 输入前：DNS/TLS/Public Hostname/tunnel connection 均**未完成**。用户需在 Cloudflare 创建独立 remotely-managed tunnel `yanlan-cc-staging`，只添加 `yanlan-staging.maomao.im -> http://127.0.0.1:4400`，再亲自 SSH 到 CC VPS 运行 `/usr/local/sbin/configure-yanlan-cc-staging-tunnel-token` 并隐藏粘贴 Token；Token 不得发送给 Codex。完成后仍需另轮验证 tunnel connected、公开 HTTPS health/ready、证书、Host 转发与真机闭环。
- Gate 7.5 仍为 `[~]`，Gate 6 真机/PWA/撤销/长期登录项仍未完成，Gate 8 未开始；本轮无模型请求、无 Generation、无用户数据写入、无 DB migration、无 production/DNS/UFW/GOST/证书/旧 tunnel 修改。

### 独立 Tunnel 人工接线与 HTTPS 验证（2026-09-10）

- 用户在 Cloudflare 创建独立 tunnel 并亲自通过隐藏 helper 写入 Token 后，连接器未出现。零 Secret 诊断确认 Token 文件为 `root:cloudflared-yanlan 0640` 且非空，但父目录 `/etc/yanlan` 为 `root:yanlan 0750`，专用 tunnel 用户无法穿越；systemd `ExecCondition` 因而返回 1，服务保持 inactive。没有读取、输出或复制 Token。
- 未把 `cloudflared-yanlan` 加入权限更广的 `yanlan` 组。修复提交 `d165058` 将 Token 目录隔离为 `/etc/cloudflared-yanlan`（`root:cloudflared-yanlan 0750`），同步更新 unit、helper 与测试；Token 以同文件系统原子 `mv` 迁移并保持 0640。typecheck、targeted ESLint、7/7 聚焦测试与 `git diff --check` 均 exit 0。
- 修复后 Token 条件与本机 `/readyz` 均通过，`cloudflared-yanlan-cc-staging.service` 为 enabled/active，4 条 QUIC tunnel connection 注册成功；远程配置精确为 `yanlan-staging.maomao.im -> http://127.0.0.1:4400` 加默认 404，不涉及其他 hostname。公开 DNS 已解析到 Cloudflare，`https://yanlan-staging.maomao.im/healthz` 与 `/readyz` 均 HTTP 200、TLS verify=0。
- 当前停在用户真实账号桌面与实体手机交互验收前。Gate 7.5 仍为 `[~]`，Gate 8 未开始；未执行模型调用、用户数据写入、数据库 migration、production 或旧 tunnel 变更。

### Claude Code 头像单次审批闭环返修与 staging 零模型终验（2026-09-11）

> 一致性复核：正确代码提交和部署标记均为 `97081a2a733dbcbe418fa3d44981147495c74a50`。staging 1874 个部署文件与本地构建的聚合 SHA-256 均为 `3001add95168c7ce52121b1762e977f1c146bef3e33de0f1ae87d4d1c60ddb91`，内容一致。

- 从洁净基线 `fe986121c5494acd763ef13a13025c3898b84a09` 开始，代码提交 `97081a2a733dbcbe418fa3d44981147495c74a50`。`list_avatar_gallery` 明确 `read_only_hint=true`，`set_my_avatar` 保持非只读；只为后者增加进程内、短 TTL、单次审批，绑定 user/generation/agent/call/tool/canonical argument hash/唯一头像资源。其他写工具继续 fail-closed；批准后只走既有 `UnifiedToolExecutor` 与 `AvatarService`。
- Generation SSE、认证同源 API 与真实 UI 完成 request → allow once/deny 闭环。deny、timeout、abort/terminal、断连、shutdown/restart、重放、重复决定和指纹冲突均 fail-closed；刷新仅恢复当前 Backend 内存中仍有效的审批。UI 展示助手及受认证私有头像预览，不提供永久授权，Blob URL 与私有缓存边界不变。
- 审批与结果审计仅含有限元数据和参数 hash。AI 头像 state/history/audit 同事务，成功 commit 后通知恰好一次；审计或写入失败完整回滚且不通知。
- 本地命令均 exit 0：typecheck、build、build:scripts、targeted ESLint、`node --check`；浏览器 42 checks passed；聚焦非 DB 44 passed / 10 skipped；完整非 DB 69 files passed / 42 skipped、644 passed / 496 skipped、0 failed。
- 一次性隔离库 `gate75_approval_20260911_7f3a9c2d_test` 在空 public schema 上用标准入口完成 migrations 0000–0012；schema 7/7、avatar route 23/23、avatar tools 17/17、tool lifecycle 6/6、Gate 6 sync 25/25，合计 78 passed / 0 skipped / 0 failed。一次 avatar 用例因 SSH 高延迟超过测试夹具 1 秒 executor timeout 失败，调整仅测试时限后 17/17；Gate 6 sync 前两轮因临时 listener 被执行环境回收分别为 13 passed/12 timeout 与 16 passed/9 connection-refused，改用精确归属的 detached tunnel 后完整 25/25。临时库删除前 active Generation=0、非 idle session=0，之后数据库、listener、代理与测试进程均精确清理；无 migration 0013。
- staging 从 `/opt/yanlan/releases/gate75-staging-9e74cab` 原子切换至 `/opt/yanlan/releases/gate75-staging-97081a2`，`DEPLOYED_COMMIT=97081a2a733dbcbe418fa3d44981147495c74a50`；归档 SHA-256=`0850a46a2f518eeea8c6e4e7036c5719db25a4ae3111b2d01114ad516051edcf`，备份/回滚点 `/var/backups/yanlan/gate75-approval-20260911-97081a2`。前两次切换因 Worker 启动顺序和把私有 Tool Runtime 的未认证 401 误判为 readiness 而自动回滚；第三次按 Backend ready → Worker 顺序成功，未改数据库。
- 终验时 Backend、Worker、独立 tunnel 均 active，本机与公开 HTTPS health/ready 均 200；Worker socket `claude:yanlan 0660`、Tool Runtime socket `yanlan:yanlan 0660`；active Generation、active CC run、Claude child、非 idle DB session 均为 0。公开无认证 approval/Generation 为 401、跨源 decision 为 403；部署声明为 list read-only=true、set read-only=false。部署版纯内存 fake Generation 完成审批后一次头像写入、一次通知，重放未重复；临时 smoke 文件已删除。
- 真实证据边界：OpenRouter 多模态已真实成功选择并更新头像；DeepSeek 单模态未选择头像。此前唯一获准 Claude Code/Sonnet invocation 因 `write-capable tool requires an approval flow` 被拒；本返修模型调用数严格为 0，故 Claude Code/Sonnet AI 自选头像仍未通过，未来复验须重新取得模型与次数授权。未调用 Provider、OB、Quota，未进入 Gate 8，未部署 production，未 push/tag/Release。

### Device-session guard 返修、staging 部署与 Phase A 复验（2026-09-12）

- 根因确认：全局鉴权仍允许 legacy Bearer，但该路径不会装配 device session；Fastify 的 `deviceSession` 缺省值为 `null`，旧 `requireSession` 只拒绝 `undefined`，导致会话专属路由把 `null` 当作 session 并在读取 `userId` 时返回 500。提交 `636d312cf52232b7f73b77607a3acb4641b5baa8` 将 `null|undefined` 统一规范化为无会话，并稳定返回 `401 session_invalid`；有效 device-session Cookie 行为与非会话 API 的 legacy Bearer 兼容不变。
- 自动化证据：typecheck、build、build:scripts 与 targeted ESLint 均 exit 0；session/auth/tool-approval 非 DB 聚焦为 13/13 passed。完整非 DB 为 69 files passed / 42 skipped、645 passed / 498 skipped、0 failed。一次性隔离库 `gate75_session_guard_20260911_b7c4e91f_test` 完成 migrations 0000–0012；真实 buildApp 聚焦用例为 1 passed / 25 filtered skipped，覆盖 Bearer-only 对 approval、sync bootstrap/changes、preferences 稳定 401，无凭据/失效 Cookie 与有效 device Cookie 语义。完整 Gate 6 文件曾得到 25 passed / 2 failed，两个失败均为 SSH 高延迟连接 timeout；随后本次相关聚焦用例独立 exit 0，未把通道失败冒充产品通过。临时库删除前 active Generation=0、非 idle session=0，删除后 remaining=0；数据库代理、listener、Vitest 与临时文件均已清理。
- staging 由 `/opt/yanlan/releases/gate75-staging-97081a2` 原子切换为 `/opt/yanlan/releases/gate75-staging-636d312`，部署标记精确为上述提交；旧 release 及 `/var/backups/yanlan/gate75-session-guard-20260911-636d312` 回滚记录保留，无 migration、数据库写入、production 或网络变更。首次部署脚本因把 Backend 入口误写成不存在的 `dist/src/index.js` 而在切换前 exit 1；只读确认 current 仍为旧 release 后，依据 systemd 的真实 `dist/server/index.js` / `dist/cc-worker/main.js` 入口修正检查并完成原子切换。切换后 Backend、Worker、独立 Tunnel 均 active，本机与公开 health/ready 均 HTTP 200。
- 用户授权的重新执行零模型 Phase A 只运行一次，exit 1，稳定停在 `worker_active_runs`：一次性 helper 在 root 的受限 PATH 中调用 `node` 得到 `command not found`。该失败发生在数据库、目标 Agent、冻结工具和 approval Bearer 探针之前；没有创建 Generation、没有模型/Provider/OB/Quota 调用，Sonnet invocation=0，既有唯一一次 Sonnet 授权未消费。按硬门禁未修正 helper 后重跑，也未通知用户进入 60 秒审批交互；Claude Code/Sonnet AI 自选头像子项继续保持未通过。
- 经原 Codex 复审明确授权后，仅修正一次性 helper 的运行环境：分别从 Backend/Worker 的 effective systemd `ExecStart` 解析 `path=`，要求两者一致、为绝对路径且文件可执行；实际路径为 `/opt/yanlan/runtime/node/bin/node`，版本 `v22.23.2`。所有 Node 语法、自检、Worker health JSON 与部署版运行时契约检查均使用该绝对路径，不修改 PATH、symlink、systemd、产品配置或网络。
- 修正后的零模型 Phase A 按新授权仅执行一次并 exit 0：三项服务 active，本机/公开 health+ready 4/4，active Generation=0、active CC run=0、Worker active_runs=0、Claude child=0、staging 非 idle DB=0；唯一目标为 external + claude-code + sonnet + tools=true，冻结工具恰为 `list_avatar_gallery`（只读）与 `set_my_avatar`（写），未授权 set 仍 fail-closed；Bearer-only approval API 返回 `401 session_invalid`；active 头像 4、有效 device session 2。Generation 创建数与 model invocation 均为 0，未发送页面消息、未进入审批交互，唯一一次 Sonnet 授权仍未消费。全部本地/远端 helper 已精确删除，现停在“用户手机已准备好”交互点。

- 用户随后在实体手机的正式 UI 中只发送一次限定请求并亲自点击“允许一次”，无重试；真实 model invocation=1。Generation 与 CC run 均 completed；`list_avatar_gallery`、`set_my_avatar` tool call 各 completed 1 次，approval-required=1，tool.started/tool.completed=2/2。审批 requested/approved/executed AuditLog 各 1，avatar_set audit/history/state 各 1，state 匹配获批且仍 active 的头像；用户确认手机头像已实际更新。同步通知复用 `AvatarService` 成功写后单次 bump 路径，并由既有隔离 DB 的恰好一次/失败零通知测试守护；生产 SSE 总线不持久化逐次计数，因此不虚构 live counter。收口时 active Generation、active CC run、Worker active_runs、Claude child 均为 0，三项服务 active，临时 SQL/helper 已删除。Claude Code/Sonnet AI 自选头像审批闭环子项通过；Gate 7.5 总项仍为 `[~]`，Gate 8 未开始。

### 真实桌面 + 实体手机跨设备最终闭环（2026-09-14）

- 开始前在集成 worktree 核验分支 `codex/v0.2-gate5-gate6-integration`、洁净 HEAD `2b414f63f862b3fd0b45600cd0f743d211134c0d`。本轮没有修改应用、数据库、服务、Tunnel、DNS 或 production，也没有创建 Generation 或调用任何模型。
- 唯一一次零模型只读 staging 前置 exit 0：`/opt/yanlan/staging-current` 指向 `/opt/yanlan/releases/gate75-staging-636d312`，部署标记为 `636d312cf52232b7f73b77607a3acb4641b5baa8`；Backend、Worker、独立 Tunnel 均 active，本机/公开 health 与 ready 均 HTTP 200，Worker `active_runs=0`、Claude 进程=0、active Generation=0、active CC run=0、非 idle staging DB session=0。
- 数据库只输出脱敏计数：目标精确为 `yanlan_gate7_staging_test`，账号=1、有效 device session=2 且只属于同一账号；唯一 external + claude-code + sonnet + tools 助手为 ready，其头像引用 active 资源；用户头像和助手头像引用 deleted 资源均为 0，sync watermark 存在。未输出用户、会话、消息、Cookie、Token、头像字节或其他私有标识。
- 用户在实体手机与桌面浏览器使用同一真实账号。此前手机已完成创建助手、配置、首次消息、本人头像、OpenRouter 多模态头像与 Claude Code/Sonnet 单次审批头像闭环；本轮桌面明确确认刚由手机更新的 Claude 助手头像一致。用户同时确认本人头像、助手/会话/既有消息、刷新与重新进入后的状态均跨设备一致。
- 用户确认 PWA 安装/启动、飞行模式离线外壳、联网恢复同步、设备撤销、同步冲突及错误恢复在此前和本轮均无异常。飞行模式下登录明确失败而非误入已认证数据，恢复网络后同步正常。API/SSE/认证头像私有缓存边界继续引用既有自动化；附件上传、附件历史及附件真机缓存边界未在本轮执行，留待 Gate 8。
- 一次性远端预检脚本已精确删除，本地临时文件也已删除；没有终止或清理无法明确归属的进程。Gate 7.5 任务书定义的真实账号“登录 → 创建助手 → 首次聊天 → 设置本人头像”桌面 + 实体手机闭环已经满足，Gate 7.5 总项可标为完成并停在原 Codex 总复审点。
- 长期登录必须继续经过真实时间，仍作为 Gate 6/Gate 8 独立观察项，不能把当前即时验收冒充长期证据。Gate 8 尚未开始；未测试附件真实上传/历史、未部署 production、未 push/tag/Release。

浏览器用例编写期间有两次真实失败（exit 1）：第一次断言了页面中不存在的 `scr-contacts` 容器，第二次在异步详情加载完成前读取标题；均只修正测试同步/断言目标，随后聚焦 29 checks 与完整 9+29 checks 均通过。首次沙箱内聚焦 Vitest 因 esbuild 子进程权限失败（exit 1），同一命令获准后 exit 0；未将环境失败计为产品测试失败或通过。

## 1. 范围与结论

> 本节是 2026-09-08 初始本地实现阶段的历史快照；当前总体结论以其上方按日期追加的 staging、审批与 2026-09-14 真机闭环记录为准。

- 工作树：`D:\yannan.worktrees\gate7-r3-real-validation`
- 分支：`codex/v0.2-gate7-r3-real-validation`
- Gate 7 基线：`e3405d2d856916c638a9c4c8698420253bf7f53d`（已验证为当前工作祖先）
- 本轮仅实现 Gate 7.5；未进入 Gate 8，未部署，未调用 Claude、OB、Quota 或真实 Provider，未读取任何 Secret。
- 本地代码、隔离 PostgreSQL、桌面 Edge 与 390×844 浏览器自动化均已通过。任务书 10.5 的“真实账号在桌面与手机完成闭环”仍未执行，因此 Gate 7.5 总完成项保持未勾选，等待原 Codex 复审及后续真实设备验收。

Gate 7 报告的过期标题先由独立提交 `e90ff228789b168234e5fa0be6d170f444e0520a` 修正；没有改写历史验收正文。

## 2. 实现契约

### 2.1 助手创建与编辑

继续复用 `POST /api/v1/agents`。最小请求为：

```json
{"slug":"my-assistant","name":"我的助手"}
```

完整首步请求可增加 `tagline`、`about`、`system_prompt`，返回 `configuration.state=pending` 和 `next_step=runtime`。创建事务同时写入 `ai_actor`、pending `agent_profile`、AuditLog 与持久幂等记录；提交后仅触发一次 `sync.updated`。同一个 `Idempotency-Key` 与相同请求重放原结果，与不同请求冲突时返回稳定 `409 conflict`。名称空白、slug 格式错误返回 `400 validation_error`，重复 slug 返回 `409 conflict`。

后续正式接口依次配置：

1. `PUT /api/v1/agents/:id/runtime`：选择后端返回的 Runtime、Provider connection 与模型，记忆默认 `off`；
2. `PUT /api/v1/agents/:id/mcp-links/:server_id`：仅展示并绑定后端标记为只读的 MCP；
3. `POST /api/v1/agents/:id/configuration/complete`：后端确认必要 Runtime 已成功落库后，受控写入 `configuration_state=ready`；普通 profile patch 不接受该业务状态；
4. `POST /api/v1/conversations`：仅新建助手或从 pending 首次完成配置时创建首个会话。

中途失败保留可识别的 pending 助手，重试沿用相同助手，并用按 agent ID 稳定的首会话幂等键避免重复创建。编辑复用同一向导和 `PATCH /api/v1/agents/:id`；已 ready 助手即使当前零会话，保存也只刷新原界面，不会创建或打开会话。前端没有替助手设置头像的入口。

### 2.2 用户本人头像

唯一持久化方案是在 `user_account` 增加 nullable `avatar_asset_id` 和 `avatar_updated_at`，字节继续只保存在既有 `avatar_asset`，不复制文件。migration 为 `0012_sharp_magus.sql`，FK 指向 `avatar_asset(id)` 并使用 `ON DELETE RESTRICT`。

正式接口：

- `GET /api/v1/me/avatar`：返回本人头像元数据或 `null`；
- `PUT /api/v1/me/avatar`：请求体只能是 `{"avatar_asset_id":"..."}`；
- `DELETE /api/v1/me/avatar`：幂等清空，成功为 204。

有效资源校验、引用更新与 AuditLog 在同一事务内；事务失败回滚且不发送同步通知。已被用户或助手引用的资源拒绝删除。头像字节仍从认证的 `/api/v1/avatar-assets/:id/content` 获取，响应 `Cache-Control: private, no-store`，API 不返回静态 URL、存储路径或 Secret。

`sync/bootstrap` 始终包含 `user_avatar`；`sync/changes` 按 `avatar_updated_at` 返回变更或显式 null 清空。新增字段对旧客户端是可忽略扩展。前端只创建短生命周期 Blob URL，并在替换、退出、会话失效或页面销毁时撤销；Service Worker、Cache Storage 与 localStorage 均不保存私有头像字节。

## 3. 测试证据

| 命令/范围 | 结果 |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `npm run build` | 首次沙箱写 `dist` 被拒绝（exit 2，环境失败）；获准后原命令 exit 0 |
| `npm run build:scripts` | exit 0 |
| Gate 7.5 修改源文件与测试 targeted ESLint | exit 0；另一次把三个含既有 legacy unused-catch 的整文件纳入时 exit 1（10 个既有 lint 项），未将其冒充本轮代码失败 |
| `node --check`：`ui/gate75.js`、`ui/app.js`、`ui/sw.js`、浏览器测试 | exit 0 |
| 助手创建幂等 + 基础资料编辑 DB 聚焦 | exit 0，2 passed / 23 skipped |
| 本人头像完整旧套件 | exit 0，18/18 passed；新增并发/回滚聚焦另为 1 passed / 18 skipped |
| Gate 6/7.5 account/sync DB 套件 | exit 0，25/25 passed |
| `npm test --prefix ui/tests` | exit 0：Gate 5 为 9 checks；Gate 6/7.5 为 29 checks（桌面与 390×844） |
| `SKIP_DB_TESTS=1 npx vitest run` | exit 0，65 files passed / 42 skipped；624 passed / 483 skipped |
| `git diff --check` | exit 0 |

隔离数据库名为 `gate75_20260907_c0d3_test`。执行前确认名称包含 `_test`、不等于业务/staging/production 库且 public relation 为 0；只在该库应用 migration 0000–0012。迁移后 journal 为 13 条，未向任何业务库应用 migration。收口前确认 active Generation=0、非 idle session=0；首次普通 drop 被 3 个遗留 idle 测试连接拒绝且未删除，随后仅对该已核验测试库使用 PostgreSQL `DROP DATABASE ... WITH (FORCE)`，最终 `remaining=0`，本机 127.0.0.1:5433 专用 listener 也已精确停止。

一次较早的 `agent-runtime-config` 全文件运行得到 20 passed / 4 failed：其中 3 个旧断言未包含新 pending 状态，修正后相关 3 项独立通过；另 1 项为 SSH-stdio 通道超过既有生命周期时间，随后同项独立通过。报告保留这段真实过程，不把通道性能问题写成代码通过或失败。

## 4. 已知限制与未执行项

> 本节同样只描述 2026-09-08 初始本地阶段；其中 staging、真实模型与真实设备未执行等限制已被上方后续阶段证据逐项更新，附件真机链路与长期登录仍按最新记录保留未执行。

- 未进行 staging/production 部署、真实 Provider/模型消息、真实手机或跨物理设备 smoke。
- 浏览器首次使用链路使用正式 UI 代码与受控 fake API；它验证状态机、请求结构、防重复、错误恢复、Blob/PWA 边界，但不是外部上游验收。
- migration `0012` 只应用到一次性 `_test` 库，未应用到 staging/production。
- 未 push、tag、Release，未修改 Cloudflare/DNS/GOST/UFW，也未进入 Gate 8。

因此本轮停在 Gate 7.5 本地复审点；只有真实账号在桌面与手机完成“登录 → 创建助手 → 首次聊天 → 设置本人头像”后，才勾选 Gate 7.5 总完成项。
