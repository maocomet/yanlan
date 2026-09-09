# 檐岚 Yanlan v0.2 · Gate 5 / Gate 6 合并报告

## 1. 集成范围

- 集成分支：`codex/v0.2-gate5-gate6-integration`
- 独立 worktree：`D:\yannan.worktrees\v0.2-gate5-gate6`
- Gate 5 来源：`codex/gate5-richtext`，验收 commit `948a8f43ecae31d4dc10c2c80dec280a35c3d1ac`
- Gate 6 来源：`codex/gate6-test-infra`，验收 HEAD `8649f1700e321449ea32dffdba151e92b0c2597c`
- 两个来源的 merge-base：`68f2eda7833604123a22100bb382914a4be95f56`
- Gate 6 祖先核验：`8649f17` 包含生产提交 `810b0bc`、`d46b803`、`ce4d10f`、`4f7408b`，以及两次测试基础设施提交 `55760dd`、`8649f17`。
- 合并前祖先关系：`948a8f` 不是 `8649f17` 的祖先，`8649f17` 也不是 `948a8f` 的祖先，符合两条独立开发线的描述。

主工作区 `D:\yannan` 在集成前已有用户未提交及未跟踪内容。本轮未在主工作区执行合并，未暂存、提交、清理或覆盖这些内容。

## 2. 合并策略与冲突处理

集成分支从 `8649f1700e321449ea32dffdba151e92b0c2597c` 创建，使用：

```text
git merge --no-ff --no-commit codex/gate5-richtext
```

保留 Gate 5 和 Gate 6 的来源提交历史；没有 squash、rebase 或 amend。Git 自动合并没有产生文本冲突，因此没有使用全局 ours/theirs。

逐项语义检查结果：

- `reports/v0.2开发/檐岚-v0.2-开发任务书.md`：保留 Gate 5 全部已完成状态；补记 Gate 6 已完成的单用户账号、长期设备会话、同步/偏好后端协议、API Cache-Control 与测试基础设施。可选配对码、Provider/附件 UI、共享偏好前端迁移、PWA manifest / Service Worker、安装和真机验收继续保持未完成；Gate 7 与部署项未勾选。
- `reports/v0.2开发`：Gate 5 与 Gate 6 原始验收报告均原样保留；未改写或删除既有真实测试结果。
- `ui/v6.html`、`ui/richtext.js`、`ui/tests`、本地 vendor 与锁文件：完整保留 Gate 5 已验收的安全富文本实现和固定依赖；锁文件通过 `npm ci` 验证可重复安装。
- `src/server`、`tests`、`migrations/0007`–`0010`：完整保留 Gate 6 分支内容；Gate 5 合并没有覆盖后端、测试或 migration，也没有新增合并范围外的生产功能。

## 3. 提交图

```text
*   41de7f3  merge(v0.2): integrate Gate 5 richtext and Gate 6 backend
|\
| * 948a8f4 feat(gate5): 安全富文本与本地公式渲染
* | 8649f17 test(gate6): guard teardown resources and pending lifecycles
* | 55760dd test(gate6): harden DB tunnel and lifecycle cleanup
* | 4f7408b feat(gate6): address third review findings
|/
* 68f2eda merge: integrate Gate 4b multimodal attachment support
```

非快进 merge commit 为 `41de7f38a30294a7d96fdcdb253bee04ab96c657`。提交后已以 `merge-base --is-ancestor` 验证两个来源 commit 均为该 merge commit 的祖先。

## 4. 本轮验证结果

所有命令均在独立集成 worktree 执行。

| 命令 | Exit code | 结果 | 外部计时 |
|---|---:|---|---:|
| `npm run typecheck` | 0 | TypeScript 类型检查通过 | 4.169s |
| `npm run build` | 0 | 后端构建通过 | 5.892s |
| `npm run build:scripts` | 0 | 脚本构建通过 | 5.576s |
| `npm ci --prefix ui/tests` | 0 | 按锁文件安装 1 个 package；audit 0 vulnerability | 3.660s |
| `npm test --prefix ui/tests` | 0 | 9/9 browser checks 通过 | 5.312s |
| `node --check ui/richtext.js` | 0 | 语法检查通过 | 两项合计 0.126s |
| `node --check ui/tests/gate5.browser.test.mjs` | 0 | 语法检查通过 | 两项合计 0.126s |
| `$env:SKIP_DB_TESTS='1'; npx vitest run` | 0 | 43 files 通过、40 files 跳过；421 tests 通过、466 tests 跳过 | 107.117s（Vitest 105.45s） |

### 无隧道 fail-fast（预期失败）

先以本机 TCP 探测确认 `127.0.0.1:5433` 不可连接，未创建 SSH 隧道。随后运行：

```powershell
Remove-Item Env:DATABASE_URL -ErrorAction SilentlyContinue
Remove-Item Env:TEST_DATABASE_URL -ErrorAction SilentlyContinue
$env:TEST_DB_SSH_HOST='fuxia-vps'
npx vitest run tests/gate6-account-sync.e2e.test.ts tests/generation-lifecycle.test.ts
```

- 真实 exit code：`1`（预期失败，不计为测试通过）
- 结果：2 个 suite 均在收集阶段快速报告“SSH 数据库隧道未就绪：127.0.0.1:5433 不可连接”，0 tests 执行。
- 耗时：6.705s（Vitest 5.25s）。
- 未出现 `undefined` resource、`t.pool` 或其他 teardown TypeError。
- 输出未包含数据库连接串、密码、远程环境文件正文或任何 Secret。

## 5. 未运行项目与来源证据

本轮不存在已经建立且安全可用的显式测试数据库隧道。遵守边界要求，本轮未自行连接 VPS、未读取远程 Secret、未创建隧道，因此没有复跑真实数据库测试。

Gate 6 来源分支的已验收报告 `Gate6-单用户账号-设备会话-同步-偏好-后端.md` 记录：

- `tests/gate6-account-sync.e2e.test.ts`：24/24，exit 0，外部计时 101.409s（Vitest 99.92s）。
- `tests/generation-lifecycle.test.ts`：16/16，exit 0，外部计时 196.276s（Vitest 194.75s）。

本轮只引用上述来源证据，不将其表述为本轮复跑结果。

## 6. 已知限制与安全声明

- Gate 6 前端、共享偏好前端迁移及 PWA/SW 仍未完成；未进入 Gate 7。
- 未部署、未推送、未创建 Release 或 tag。
- 未修改 Cloudflare、VPS、生产数据库或生产环境。
- 未读取、索取、记录或输出 Secret、OAuth、API Key、代理凭据或数据库密码。
- 未修改或清理主工作区用户现有改动，未删除任何现有 worktree。

## 7. Gate 7 + Gate 7.5 集成收口（2026-09-09）

- 目标仍为独立 worktree `D:\yannan.worktrees\v0.2-gate5-gate6` 与分支 `codex/v0.2-gate5-gate6-integration`；未修改 `D:\yannan` 主工作区或其他 worktree。
- 集成前 target HEAD=`f17a58a70f75e5b80a8fe3295a1d47b1cc8a8a34`，authoritative source 为分支 `codex/v0.2-gate75-r1-p1-fixes`、HEAD=`d289794e19195763299659f6a683e8daab689ebd`。两边均洁净，merge-base 为旧 target HEAD，且旧 target 是 source 祖先。
- 使用 `git merge --ff-only d289794e19195763299659f6a683e8daab689ebd` 完成纯 fast-forward；无冲突、无 merge commit、无 squash/rebase/amend，也未使用 ours/theirs。旧 target 与 source HEAD 均成为集成 HEAD 的祖先。
- 内容审计确认 source 完整包含既有 Gate 5/6、已完成 Gate 7 及 Gate 7.5 R1：UI/PWA、Worker、MCP OAuth/OB、ops/deploy 样例、migration 0007–0012、测试与报告均存在；`target..source` 的 tracked deletion 为 0。
- 集成 worktree 实跑：`npm run typecheck`、`npm run build`、`npm run build:scripts`、五个相关前端/浏览器脚本 `node --check` 均 exit 0；`npm test --prefix ui/tests` exit 0，Gate 5 为 9 checks、Gate 6/7.5 为 29 checks；Gate 7/7.5 聚焦 Vitest exit 0，12 files / 115 tests passed、0 skipped/failed；完整非 DB Vitest exit 0，67 files passed / 42 skipped、631 passed / 494 skipped、0 failed。
- 本次为无冲突 fast-forward，未做数据库相关集成调整，因此不重复连接 VPS。数据库证据引用 source 已完成并收口的一次性隔离 PostgreSQL 终验：schema 7、Agent/Runtime 31、Avatar 22、Gate 6 sync 25、Conversation 20、Generation 25，合计 130 passed、0 skipped；临时库、隧道与进程均已清理。该来源证据不冒充本轮复跑。
- Gate 7 保持完成。Gate 7.5 的代码、本地浏览器与隔离数据库子项保持完成，但 Gate 7.5 总项仍未完成，等待真实账号桌面 + 实体手机跨设备闭环；本轮未开始真实跨设备验收，也未进入 Gate 8。
- 未部署、迁移 staging/production、push、tag/Release，未修改 Cloudflare/DNS/GOST/UFW，未访问 Secret/OAuth 或真实模型。

## 8. Gate 7.5 staging + 桌面/实体手机验收清单（staging 已执行，真机待执行）

> 2026-09-09 已按单独授权完成 CC VPS staging 部署、migration 0012 与零模型公开面预验收；下列 `[x]` 仅代表本轮真实完成的 staging 项。DNS、证书、真实账号/实体手机与真实模型仍未执行；DNS 与真实模型继续需要各自独立明确授权。本清单不是 Gate 8，也不得顺带开始 Gate 8。

### 8.1 部署前门禁、备份与回滚点

- [x] 已核验获准部署的 commit、分支、Git 洁净和构建来源；已记录 staging Backend/UI/Worker、systemd、仅环回 `127.0.0.1:4400`、health/ready 基线。当前无 80/443 listener，常见反向代理服务均 inactive，因此 TLS/手机 HTTPS 入口仍停在独立授权点；记录未包含 Secret、OAuth token、cookie 或数据库连接串。
- [x] 已在 migration 前保留旧 release、unit/MCP 配置与 staging 数据库自包含备份，并在最终切换前另留 post-0012 备份；两份 dump 均有 SHA-256 文件，恢复仍须重新核验 staging 身份。
- [x] 已从洁净构建目录使用相同 lockfile 执行标准 build/build:scripts，确认稳定入口 `dist/scripts/migrate.js`、`dist/scripts/verify-migrations.js`；版本化部署包远端 SHA-256 与本地一致，未包含 `.env` 或 Secret。
- [x] 已保留旧 release `/opt/yanlan/releases/gate7-r3-staging` 和应用/数据库回滚点；三次启动后置门禁失败均自动回切旧应用且服务恢复，数据库只保留向前的已成功 0012，不做破坏性逆迁移。
- [x] staging 最终通过 `/opt/yanlan/staging-current` 原子切换到版本化 release `gate75-staging-7a30fa4`；Backend/Worker active，UI/PWA 静态资源与 `/healthz`、`/readyz` 通过。未触碰 production current 或正式流量。

### 8.2 staging 数据库 migration 0012 门禁

- [x] 已由受控 staging unit 配置与只读 `current_database()` 双重确认唯一目标 `yanlan_gate7_staging_test`；名称严格以 `_test` 结尾，且明确不是 production/shared 数据库。
- [x] migration 前 journal=12（0000–0011）、0012 列/索引/FK 均不存在，active Generation=0、Worker active_runs=0、Claude child=0、非 idle DB session=0；随后备份。只从稳定标准产物 `dist/scripts/migrate.js` 执行，未调用 checkout 名路径。
- [x] 已只应用 0012；journal=13 且连续 0000–0012，`avatar_asset_id`/`avatar_updated_at` 两列、restrict FK 与索引均各自精确通过；重复运行标准 migrate 入口保持 journal=13。完整 verifier CLI 会额外创建数据库，超出本轮“只操作明确 staging DB”的授权，故只从标准 `dist/scripts/verify-migrations.js` 导入执行零 DB 副作用的 journal 断言。
- [x] migration 后 Backend/Worker health/ready、active Generation=0、Worker active_runs=0、Claude child=0、非 idle DB session=0；既有 `ai_actor|conversation|message|user_account|avatar_asset` 计数保持 `12|44|43|0|0`。

### 8.3 桌面真实账号首次使用闭环

- [ ] 在桌面真实浏览器登录 staging 的同一测试账号，记录时间、浏览器版本和脱敏账号标识；确认长期设备会话创建成功，页面无 Secret、堆栈或跨环境资源。
- [ ] 从空账号状态创建首个助手，依次完成名称/slug、persona/system prompt、Runtime、Provider/模型、记忆模式和可选只读 MCP 配置；验证中途失败刷新后仍显示“待配置”，重试不重复创建助手或会话。
- [ ] 完成配置后确认状态从 pending 收敛为 ready，再创建/打开唯一默认会话并发送首条聊天消息；记录会话/消息同步证据。若需要真实模型响应，必须先单独向用户申请“允许的请求次数”和“允许的具体模型”，未获双重明确授权时只验证到请求前，不发送模型请求。
- [ ] 从认证头像图库选择或上传本人头像并保存，验证刷新后仍显示；确认本人头像接口为认证字节响应、`private, no-store`，页面不暴露静态 URL、存储路径或 Secret。

### 8.4 实体手机跨设备同步

- [ ] 使用一台实体手机登录同一 staging 账号；记录手机型号、OS、浏览器/PWA 版本、网络类型与脱敏设备 ID。不得以桌面移动视口、模拟器或同一浏览器标签页冒充实体手机。
- [ ] 验证桌面创建的助手及 ready 状态、会话、首条消息和本人头像在手机经 bootstrap/changes/SSE 收敛；再从手机产生一项允许的非模型变更，确认桌面收到且无重复或丢失。
- [ ] 分别测试刷新、完全关闭后重新打开、短时断网后恢复；pending/ready、消息和头像必须保持一致，失败有稳定错误提示且可重试，不能静默进入不可用聊天。

### 8.5 PWA、离线外壳与私有缓存边界

- [ ] 在实体手机检查 manifest 名称、图标、start_url、scope、display 与安装提示，完成 PWA 安装并从系统入口启动；确认 standalone UI、登录态和安全区域布局。
- [ ] 检查 Service Worker 注册、版本更新与 app-shell 缓存；断网后只允许离线外壳和本地非私密资源可用，写操作明确禁用或报离线，不伪造成功。
- [ ] 在 Cache Storage、Service Worker cache 和浏览器持久存储中检查：`/api/`、SSE、认证附件/音频、用户私有头像字节与认证响应不得缓存；退出或设备撤销后内存 Blob URL 与私有 DOM 必须清理。

### 8.6 设备撤销、冲突、错误恢复与长期登录

- [ ] 从桌面撤销手机设备会话，确认手机下一次 API/SSE 请求经过有限刷新后回到登录页且不循环；桌面当前设备保持可用。随后重新登录手机，验证 bootstrap 完整恢复助手、会话、消息和头像。
- [ ] 制造可控的双设备偏好版本冲突，确认 `If-Match`/同步冲突保留本地提示、显式重试后收敛；测试一次能力加载失败、头像加载失败和同步 reset，均不得提交陈旧选项、重复助手/会话或缓存私有字节。
- [ ] 长期登录必须记录真实经过时间：起始时间、结束时间、期间系统睡眠/网络变化、session refresh 与最终同步结果。不得在同一现场短时测试中勾选或声称“长期登录通过”；达到事先约定的真实时长后才能补证据。

### 8.7 DNS/子域名独立授权门禁

- [ ] 本轮不修改 Cloudflare/DNS。只有 staging Backend/UI 的反向代理目标、监听端口、TLS 和本机 `/healthz`、`/readyz` 全部确认后，才向用户提交拟新增/切换的确切子域名、记录类型、目标和影响范围并请求明确授权。
- [ ] 获授权前记录旧 DNS 值、旧 TTL、代理状态、证书与回滚目标，准备验证和回滚步骤；没有旧值或目标环境存在歧义时停止。任何获准变更都只能指向 staging，不得触碰、代理、切换或影响 production 流量。
- [ ] DNS 变更必须作为独立操作与证据记录，不与部署、migration、真实模型或 Gate 8 捆绑执行；完成后验证解析、TLS、staging health/ready，并保留按旧值/TTL 回滚的能力。

完成上述真实桌面 + 实体手机闭环并取得全部必要证据后，才可将 Gate 7.5 总项从 `[~]` 改为 `[x]`；Gate 6 的真机、长期登录和部署状态也只能按各自真实证据更新。Gate 8 仍需后续单独授权开始。
