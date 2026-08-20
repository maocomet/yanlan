# 檐岚 Yanlan Backend v0.1 · 发布门禁预案（`v0.1-backend` tag / release + 连续真实运行 2~3 天）

> 本文件是第九关阶段 9.2 的施工产出：**预案 + 验收方案 + 门禁清单**，不是执行记录。
> 两项人工门禁项——**① `v0.1-backend` tag / release；② 连续真实运行至少 2~3 天**——均为**人工执行项**（9-5）：
> 施工阶段（本阶段）**不自行** `git tag` / `push` / GitHub release / 生产部署 / 长期运行。
> 人工执行本预案后，将结果回填到 `reports/第九关报告/第九关-9.2-发布门禁-完成报告.md`，由人工确认 **NINTH GATE = PASS**。
>
> 依据：`reports/第九关报告/第九关开发任务顺序书.md` §5 阶段 9.2 + §0.2 硬约束（9-5 / 9-6 / 9-7 / 9-9 / 9-10）+ §16 已确认决策（§12 ④ / §13 ⑤⑥）。
> 本文件不含任何真实 Key / 口令 / 连接串（9-7）；真实值一律由人工在 VPS 执行时从 `/etc/yanlan.env` / SecretStore 读取。

---

## 1. 总览

| 门禁项 | 归属 | 施工阶段动作 | 人工执行条件 |
|---|---|---|---|
| A · `v0.1-backend` tag / release | §13 ⑤ | 只产出预案（§3） | 门禁清单（§2 / §6）全部确认 |
| B · 连续真实运行 2~3 天 | §12 ④ / §13 ⑥ | 只产出验收方案（§4） | 部署目标人工确认（§4.1）+ 门禁清单 |

**硬约束提醒（违反即返工）**：不执行 `git tag` / `push` / GitHub release / 生产部署 / 连续运行（9-5）；不新增生产功能 / 不改架构 / 不新增 migration / 不新增依赖（9-10 / 9-6）；文档 / release notes 不含任何真实 Key（9-7）；连续运行验收只用 API 测试客户端（9-9）；**不进入 v0.2**。

---

## 2. 门禁 A 前置确认清单（tag / release 前逐项确认）

执行 `git tag` 与 GitHub release **之前**，人工确认以下全部成立：

- [ ] **dev 全绿**：`npm run test` 全量 67 文件 / 655 条全过；`npm run typecheck` / `npm run build` / `npm run lint` 均 exit 0（Node 22.23.2，VPS 已证，9.0 / 9.1 回填）。
- [ ] **working tree clean**：`git status --short` 无未提交变更（本预案与 9.2 完成报告由人工 review 通过并提交后，`dev` 应处于 clean）。
- [ ] **分支与基线**：当前在 `dev` 分支；`dev` 已包含 9.0 / 9.1 全部提交（HEAD = 9.1 提交 `cc9aa9c` 或其后仅文档提交）。
- [ ] **VPS 生产部署准备**：`/opt/yanlan/runtime/node`、`/etc/yanlan.env`（0600）、`/etc/systemd/system/yanlan.service` 就绪（`ops/README.md` §VPS 首次装配）；`systemctl is-active yanlan.service` 为 active（若先做门禁 B 再做 release，则此时已有连续运行部署；顺序由人工决定）。
- [ ] **人工批准**：明确批准创建 `v0.1-backend` tag 并 push 到 `origin`，且同意 GitHub release 正文 = §3.3 release notes。
- [ ] **Secret 复核**：release notes 与 tag message 不含真实 Key / 口令 / 连接串（9-7）。

---

## 3. 门禁 A · `v0.1-backend` tag / release 预案

### 3.1 tag 信息

| 项 | 值 |
|---|---|
| tag 名 | `v0.1-backend` |
| tag 类型 | annotated（`-a`，含 message） |
| 分支 | `dev` |
| 目标 commit | `dev` HEAD（应为 9.1 完成后的提交 `cc9aa9c` 或其后仅文档提交） |
| tag message | 一句话版本说明（见 §3.2 示例） |

### 3.2 git 流程（人工执行，**不自行 push**）

```bash
# 1. 核对基线
git checkout dev
git fetch origin
git status --short            # 必须 clean
git rev-parse --short HEAD    # 应 = cc9aa9c 或其后仅文档提交

# 2. 打 tag（annotated）
git tag -a v0.1-backend -m "檐岚 Backend v0.1：四路线端到端 + 发布前检查全绿（gate 4.0~9.1）"

# 3. 核对 tag
git show v0.1-backend --stat   # 确认指向 dev HEAD

# 4. push tag 到 origin（人工批准后）
git push origin v0.1-backend

# 5. GitHub release
#    - tag: v0.1-backend
#    - title: v0.1-backend（Backend v0.1 发布）
#    - body: §3.3 release notes（全文粘贴）
#    - 类型：非 pre-release（人工确认后）
```

> **门禁标注**：步骤 1–3 可在人工批准后本地执行核对；步骤 4（push）与步骤 5（GitHub release）必须由人工执行——**施工阶段绝不执行**。

### 3.3 release notes 结构（GitHub release body）

#### 版本范围

- **gate 4.0 ~ gate 9.1**：提交范围 `2a7baf6`（4.0 项目骨架）→ `cc9aa9c`（9.1 发布前检查），含 4.0 起始提交共 **115 个提交**（另含仓库首个归档基线 `15f1078`，总 116 个提交）；无 pre-release。
- 里程碑：第五关 Chat Core 主链路 PASS → 第六关工具路线 PASS → 第七关头像与 External PASS → 第八关安全/稳定/运维 PASS → 第九关端到端集成测试 + 发布前检查全绿。

#### 能力清单

**聊天路线（第五关 + 9.0 E2E）**
- 创建 AI 联系人 / 会话；连续写入用户消息（含 `messages:batch` 原子写、seq 连续）
- 限时编辑 + revision（`message_revision` / `revision_seq` 递增 / 超窗 409）
- Generation：创建即快照、会话内 single-active、显式 / 自动 Trigger、`Idempotency-Key` 重放先于并发
- SSE 实时流式：9 业务事件 + `ping`，`seq` / `Last-Event-ID` / `after_seq` 重放（DB 为事件真源，三终态 CAS 裁决）
- usage（input/output/reasoning/cache/cost）落库；`cost` 缺值 `null` 不伪造
- 服务重启后完整读取会话（revision / assistant 回复 / usage / SSE 可重放）
- 单代 multi-bubble；**同一会话连续 ≥2 次 Generation 累计 ≥2 条 assistant 消息**（9.0 多轮 E2E，含第 2 代上下文结构断言）

**工具路线（第六关 + 9.0 E2E）**
- Tavily `web_search`（Secret 经 SecretStore 加密落库）→ 结果写 `tool_call` → 同代回灌继续
- MCP Server 读（`generic_query`）+ 写（`echo_write`，fake / 测试 MCP）→ 结果回灌同一 Generation
- 工具失败工具级错误：`search_error` / `mcp_error` 不终结 Generation，Message 零丢失（6-5）

**头像路线（第七关 + 9.0 E2E）**
- 头像图库上传（正式 MIME 魔数 / 白名单 / 尺寸校验）/ 列表 / 软删 / 当前头像 / content 读取
- `list_avatar_gallery` / `set_my_avatar` 内部工具（身份边界 `ctx.agentId`；`changed_by='ai'` 落库）
- 用户普通设置 API 不可替 AI 直接换头像（7-3）

**External Runtime 路线（第四关 + 第七关 + 9.0 E2E）**
- Mock External Runtime 全链路：Streaming / Usage / Status 正常映射
- 下线 fail-closed：`external_runtime_error` / `provider_unconfigured` 明确错误信封（含 `user_message` / `technical_details` / `request_id`）
- 主项目零 `claude-p` / `stream-json` 代码（不依赖 Claude Bridge）

**安全 / 稳定 / 运维（第八关 + 第四关）**
- 8-1 正式 MIME / 尺寸校验；8-2 内存滑动窗口 rate limit（`RATE_LIMIT_*`）
- 8-3 Agent 工具集即权限边界 + `ctx.agentId` 贯通；8-4 `database_error` 实际映射 + 信封完整性
- 8-5 磁盘 / DB 只读检查（`[diskcheck]`，fail-open，不进 readyz）；8-6 客户端断开生成继续落库（硬编码 continue）
- 8-7 故障注入全模拟；8-8 零 Redis / 分布式 / 完整 ACL / OAuth
- systemd 部署 / 原子发布 / 失败自动回滚（`ops/deploy.sh`）；每日备份（`yanlan-backup` timer）/ 恢复演练（`restore.sh` 仅 `chat_backend_restore_test`）

**发布前检查（第九关 9.1）全绿**
- Migration 0000~0003 空库可全量执行（23 表 + 10 关键索引 + 14 CHECK 约束）+ 幂等重跑；旧库 0000~0002 → 0003 升级成功 + 旧数据保留（`scripts/verify-migrations.ts`）
- 仓库 Key 扫描 0 命中（工作树 + git 全历史 + reports + journald + `.env.example`）
- README 启动方式 / 环境变量（`.env.example` 清单基准）；`docs/api.md` / `docs/events.md` / `docs/troubleshooting.md`；备份恢复说明（`ops/README.md`）

#### 验证记录

| 验证项 | 结果 |
|---|---|
| VPS 全量测试 | **67 文件 / 655 条全过**（Node 22.23.2）；`typecheck` / `build` / `lint` exit 0 |
| 端到端集成测试（9.0） | `gate9-e2e` 4 用例全过：聊天（多轮 2+ assistant）/ 工具（web_search + MCP 读 + 写 + 失败恢复）/ 头像 / External |
| 真实 Provider 短链（9.0，最小成本） | OpenRouter（`deepseek/deepseek-chat`）2 代，**cost 0.0001781 + 0.0002617 USD 如实**；GLM（`glm-4-flash`，免费）2 代，**cost `null` 不伪造**；均含编辑 + revision / 2+ assistant / 真实 Streaming / Usage / **重启后完整读取** |
| Migration 验证（9.1） | 空库全量执行 + 幂等重跑 + 旧库升级 + 数据保留（`verify:migrations` PASS） |
| Secret 扫描 | 工作树 + git 全历史 **0 命中**（仅 tests fake fixtures 与报告模式文本） |
| 发布前检查 | README / API / Event / 故障排查文档齐备（9.1） |

#### 已知限制（v0.1 明确不做 / 推迟，见顺序书 §11）

- 正式 UI / Android 客户端 / OpenAPI 3.1 契约文档（OpenAPI 后置；本文档用 Markdown）
- 完整 ACL / per-agent 权限矩阵 / OAuth / 多租户（v0.1 单用户自用）
- 真实小克 Bridge 正式接入（独立项目）；馥夏经 MCP 接入（后续独立联调）
- 图片处理（缩放 / 裁剪 / CDN / 对象存储 / 渐进式加载）
- RAG / 自动摘要 / memory ranking / vector / context branch / 多 active Generation
- Redis / 分布式 rate limit / 多进程（单进程内存滑动窗口足够，8-8）
- 真实计费 / quota 限额 / 磁盘自动清理；真实业务 MCP 绑定（本关 MCP 全 fake）

### 3.4 预期影响 / 回滚

- **预期影响**：push annotated tag 到 `origin` 后，`refs/tags/v0.1-backend` 在远端可见（只读标识，不触发部署 / CI / 其他项目）；GitHub release 发布一条公告 + 附 release notes，不改变任何代码 / 运行服务。
- **回滚**：若发现 tag 指向错误 commit——本地 `git tag -d v0.1-backend` + 远端 `git push origin :refs/tags/v0.1-backend`，并在 GitHub 删除该 release（人工执行，需确认无下游引用后操作）。若 release notes 有误，直接在 GitHub 编辑正文即可（不影响 tag）。

---

## 4. 门禁 B · 连续真实运行至少 2~3 天验收方案

### 4.1 部署目标（§12 ④ 已确认候选：VPS 生产，**须人工最终确认**）

- **候选（推荐）**：VPS 生产 —— `chat_backend` 正式库 + `/etc/yanlan.env`（0600）+ systemd `yanlan.service` 已 active。**此方案生产库会真实写入聊天数据**（冒烟 / 真实使用），**须人工确认接受**。
- **退级方案**：若人工不接受生产库写入，退到 `chat_backend_test` 测试库 + 临时 env（`AUTH_TOKEN` / `SECRET_MASTER_KEY` / `DATABASE_URL` 指向测试库）运行；此时「最接近真实」的验证价值下降，但流程 / 监控 / 记录模板不变。
- 无论哪种目标，部署都走既有 `ops/README.md` + `ops/deploy.sh`（原子发布 + healthz / readyz 门禁 + 失败自动回滚），**不新增部署脚本 / 不改 systemd / 不碰既有服务**（9-10）。

### 4.2 部署与预置步骤（人工执行）

```bash
# 1. 本地构建 + 打包（产物仅运行所需）
npm run build && npm run build:scripts
tar -czf yanlan-release.tgz \
    --exclude='.git' --exclude='.env*' --exclude='node_modules' \
    --exclude='src' --exclude='tests' --exclude='reports' \
    dist scripts drizzle package.json package-lock.json

# 2. 上传到 VPS 后（root）原子发布
ops/deploy.sh /path/to/yanlan-release.tgz   # 自动 healthz/readyz 门禁 + 失败回滚

# 3. 确认服务
systemctl is-active yanlan.service           # -> active
journalctl -u yanlan.service -n 50 --no-pager

# 4. 预置「冒烟 Agent」（一次性）：创建一个 Agent + OpenRouter provider_connection（真实 Key 经 SecretStore 加密落库）+ runtime 绑定
#    记下 agent_id 作为 SMOKE_AGENT_ID（后续每日冒烟复用；不写真实 Key 到任何文件）
```

- **数据库 migration**：首次 / 升级后执行 `npm run db:migrate`（幂等；空库可全量，见 README）。
- **安全**：真实 `AUTH_TOKEN` / `SECRET_MASTER_KEY` / Provider Key 只存在于 `/etc/yanlan.env` 与 SecretStore（加密落库），**不进入脚本 / 日志 / 报告**（9-7）。

### 4.3 监控

| 监控项 | 命令 / 方式 | 频率 |
|---|---|---|
| 服务状态 | `systemctl status yanlan --no-pager` / `systemctl is-active yanlan.service` | 每日 + 异常时 |
| 日志 | `journalctl -u yanlan.service --since <昨天> --no-pager`（结构化 JSON；关注 `request_id` / `generation_id` / `[diskcheck]` 告警） | 每日 |
| 健康检查 | `curl -fsS http://127.0.0.1:4000/healthz`（`status:ok` + uptime） | 每日 ≥1 次 |
| 就绪检查 | `curl -fsS http://127.0.0.1:4000/readyz`（200；配置缺失 / DB 不可达 → 503） | 每日 ≥1 次 |
| 每日 API 冒烟 | §4.4 脚本（创建会话 → 发消息 → 生成 → 读回；写入运行日志） | 每日 1 次 |
| 备份 / 磁盘巡检 | `systemctl list-timers --all \| grep yanlan`；`journalctl -u yanlan-backup.service -n 30`；`journalctl -u yanlan-diskcheck.service -n 30` | 每日（timer 自动触发） |

> 公网冒烟可加：`curl -fsS https://yanlan.maomao.im/healthz` / `/readyz`（Cloudflare Tunnel 已接入，4.10）。

### 4.4 每日 API 冒烟脚本（人工运行时保存为 `ops/smoke-daily.sh`；9-9，只用 API）

```bash
#!/usr/bin/env bash
# yanlan 连续运行每日 API 冒烟（9.2 门禁 B · 每日一次）
# 用法：
#   SMOKE_AGENT_ID=<agent_id> [SMOKE_BASE=http://127.0.0.1:4000] \
#   [SMOKE_LOG=/var/log/yanlan/smoke-daily.log] [SMOKE_MAX_WAIT_S=180] \
#   sudo -u root ./smoke-daily.sh          # AUTH_TOKEN 从 /etc/yanlan.env 读取
# 安全：脚本不含真实 Key；Provider Key 已在部署时经 SecretStore 加密落库。
set -euo pipefail

SMOKE_BASE="${SMOKE_BASE:-http://127.0.0.1:4000}"
SMOKE_AGENT_ID="${SMOKE_AGENT_ID:?需要 SMOKE_AGENT_ID（部署时预置的冒烟 Agent）}"
SMOKE_LOG="${SMOKE_LOG:-/var/log/yanlan/smoke-daily.log}"
SMOKE_MAX_WAIT_S="${SMOKE_MAX_WAIT_S:-180}"
AUTH_TOKEN="${AUTH_TOKEN:-$(sed -n 's/^AUTH_TOKEN=//p' /etc/yanlan.env | head -n1)}"
[ -n "$AUTH_TOKEN" ] || { echo "AUTH_TOKEN 缺失（/etc/yanlan.env）"; exit 1; }
AUTH="Authorization: Bearer $AUTH_TOKEN"

ts()  { date -u +"%Y-%m-%dT%H:%M:%SZ"; }
log() { printf '[%s] %s\n' "$(ts)" "$*" | tee -a "$SMOKE_LOG"; }
die() { log "FAIL: $*"; exit 1; }

log "=== yanlan 每日冒烟开始 ==="
curl -fsS "$SMOKE_BASE/healthz" >/dev/null || die "healthz 非 200"
curl -fsS "$SMOKE_BASE/readyz"  >/dev/null || die "readyz 非 200（关键配置缺失 / DB 不可达）"

CONV_JSON=$(curl -fsS -X POST "$SMOKE_BASE/api/v1/conversations" \
  -H "$AUTH" -H 'Content-Type: application/json' \
  -d "{\"agent_id\":\"$SMOKE_AGENT_ID\",\"title\":\"smoke-$(ts)\"}")
CONV_ID=$(printf '%s' "$CONV_JSON" | jq -r '.conversation.id')
[ -n "$CONV_ID" ] && [ "$CONV_ID" != "null" ] || die "创建会话失败: $CONV_JSON"
log "conversation=$CONV_ID"

curl -fsS -X POST "$SMOKE_BASE/api/v1/conversations/$CONV_ID/messages" \
  -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"content":"冒烟测试：请简短回复 ok。"}' >/dev/null || die "发消息失败"

GEN_JSON=$(curl -fsS -X POST "$SMOKE_BASE/api/v1/conversations/$CONV_ID/generations" \
  -H "$AUTH" -H 'Content-Type: application/json' -d '{}')
GEN_ID=$(printf '%s' "$GEN_JSON" | jq -r '.generation.generation_id')
[ -n "$GEN_ID" ] && [ "$GEN_ID" != "null" ] || die "创建 Generation 失败: $GEN_JSON"
log "generation=$GEN_ID（轮询终态）"

STATUS=pending; G=""
for _ in $(seq 1 "$SMOKE_MAX_WAIT_S"); do
  G=$(curl -fsS "$SMOKE_BASE/api/v1/generations/$GEN_ID" -H "$AUTH")
  STATUS=$(printf '%s' "$G" | jq -r '.generation.status')
  case "$STATUS" in
    completed) break ;;
    aborted|failed) log "终态异常: $STATUS"; printf '%s\n' "$G" | tee -a "$SMOKE_LOG"; exit 1 ;;
    *) sleep 1 ;;
  esac
done
[ "$STATUS" = "completed" ] || die "生成超时（${SMOKE_MAX_WAIT_S}s 未 completed，status=$STATUS）"

READ_JSON=$(curl -fsS "$SMOKE_BASE/api/v1/conversations/$CONV_ID" -H "$AUTH")
ASST=$(printf '%s' "$READ_JSON" | jq '[.recent_messages[] | select(.author_kind=="assistant")] | length')
[ "$ASST" -ge 1 ] || die "读回无 assistant 消息: $READ_JSON"
USAGE=$(printf '%s' "$G" | jq -r '.generation.usage | "input=\(.input_tokens) output=\(.output_tokens) total=\(.total_tokens)"')
log "PASS: conversation=$CONV_ID generation=$GEN_ID assistant_msgs=$ASST usage=$USAGE"
```

> 冒烟断言：创建会话 → 发消息 → 生成（真实 Provider）→ 终态 `completed` → 读回 ≥1 条 assistant 消息。任何失败记录 `request_id` 并填入 §4.5 阻塞 Bug 记录表。

### 4.5 阻塞 Bug 记录模板

| 字段 | 内容 |
|---|---|
| 编号 | `BUG-<日期>-<序号>` |
| 现象 | 一句话描述（如：生成卡 pending 不终态 / 重启后数据丢失 / readyz 503 持续） |
| 日志 request_id | journald / 错误信封中的 `request_id`（多个用 `;` 分隔；无则填「无」） |
| 相关 id | `generation_id` / `conversation_id` / `message_id`（可选） |
| 复现步骤 | 1) … 2) … 3) … |
| 影响 | 是否静默数据丢失 / 是否阻塞冒烟 / 是否阻塞真实使用 |
| 处理 | 诊断结论 + 修复动作（改代码 / 改配置 / 重启 / 回滚 / 恢复） |
| 是否修复 | 是 / 否 / 需人工决策（若需改架构 → 标【需要 Codex / 人工决策】并暂停） |

### 4.6 验收标准（2~3 天结束判定）

- [ ] **连续运行 ≥2~3 天**（建议至少 72 小时；含跨天 journald 无异常重启循环）。
- [ ] **无静默数据丢失**：逐日读回确认会话消息 / assistant 回复 / usage 完整；备份 dump 可正常 `pg_restore --list`（备份 timer 每日产出）。
- [ ] **阻塞 Bug 已修复**：运行期间发现的所有阻塞 Bug 均已在修复后复核通过（记录表中「是否修复 = 是」）；未修复项须有人工明确决策（接受 / 推迟）。
- [ ] **记录完整**：运行日志（冒烟输出 + journald 关键片段）+ §4.5 阻塞 Bug 记录表 + §5.1 连续运行记录表完整。

---

## 5. 门禁清单总表（人工执行步骤汇总）

| 步骤 | 动作 | 预期影响 | 回滚 | 执行前检查 |
|---|---|---|---|---|
| A-1 | 确认门禁 A 前置清单（§2） | 无 | — | dev 全绿 / clean / 部署准备 / 人工批准 |
| A-2 | `git checkout dev && git tag -a v0.1-backend -m ...` | 本地新增 annotated tag | `git tag -d v0.1-backend` | working tree clean；HEAD 正确 |
| A-3 | `git push origin v0.1-backend` | 远端新增 tag（只读标识，不触发部署） | `git push origin :refs/tags/v0.1-backend` | A-2 已核对 |
| A-4 | GitHub release（body = §3.3 notes） | 发布一条公告 | GitHub 删除该 release（或编辑正文） | release notes 无真实 Key |
| B-1 | 人工确认部署目标（§4.1） | 生产库或测试库承担真实数据 | 见 B-2 回滚 | 明确接受生产库真实写入（§12 ④） |
| B-2 | 构建打包 + `ops/deploy.sh` 发布 + migration | 服务升级到 v0.1 | `ops/deploy.sh` 失败自动回滚；手动切回 previous（ops/README） | healthz / readyz 门禁 |
| B-3 | 预置冒烟 Agent（SMOKE_AGENT_ID） | 新增一个 Agent + 真实 Provider 连接 | 删除该 Agent（软删 / 保留均可） | Secret 经 SecretStore 落库 |
| B-4 | 每日监控 + 冒烟 + 记录（§4.3 / §4.4 / §4.6） | 连续运行记录与阻塞 Bug 表 | — | 每日检查点 |
| B-5 | 2~3 天结束验收（§4.6） | 判定连续运行 PASS / FAIL | 延期继续运行 | 验收 checklist 全过 |

### 5.1 连续运行记录表模板

| 日期 | 天数 | healthz | readyz | 冒烟结果 | journald 异常 | 阻塞 Bug 编号 | 备注 |
|---|---|---|---|---|---|---|---|
| （例）2026-08-21 | D1 | 200 | 200 | PASS（gen xxx） | 无 | 无 | — |
|  |  |  |  |  |  |  |  |

---

## 6. 验收 checklist（9.2 人工执行完成后回填）

- [ ] **门禁 A**：`v0.1-backend` tag 已创建并 push；GitHub release 已发布，正文 = §3.3（版本范围 / 能力清单 / 验证记录 / 已知限制）；release notes 无真实 Key。
- [ ] **门禁 B**：部署目标经人工确认；连续运行 ≥2~3 天；每日监控 / 冒烟 / 记录完整；无静默数据丢失；阻塞 Bug 已修复。
- [ ] **回归**：5 / 6 / 7 / 8 / 9.0 / 9.1 全量测试全绿（67 文件 / 655 条）；Secret 扫描 0 命中；未提前进入 v0.2（正式 UI / OpenAPI / ACL / OAuth / 小克 / 馥夏 / 真实计费 / RAG 零实现）。
- [ ] **报告回填**：`reports/第九关报告/第九关-9.2-发布门禁-完成报告.md` §7 / §13 回填人工执行结果；人工确认 **NINTH GATE = PASS**。
