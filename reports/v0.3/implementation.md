# Yanlan v0.3 中文开发与验收报告

日期：2026-10-16。最终部署提交：`136b634`。状态：**七项功能已实现并交付 CC 隔离验收版；真实模型与人工验收待完成；正式域名尚未切换，US2 原服务仍保留。**

## 先从这里验收

访问 **https://delete-kodak-pubs-shine.trycloudflare.com/app/**，手机和电脑均可打开。使用 **CC 现有 Yanlan 的账号与云端密码**登录；新域名首次访问时，按界面提示设置本地手势锁。

这是独立验收环境，初始没有助手、聊天或记忆。登录校验信息通过服务器内部管道保留，没有读取、展示或提交密码正文。原 CC staging、US2 和 RikkaHub Claude P 均不作为本次测试库。

这是临时 HTTPS 地址：隧道进程重启后地址可能变化，不能作为长期正式域名。正式切换仍须一次最终确认。

## 1. 代码基线与参考仓库

| 对象 | 已核实事实 | 证据 |
|---|---|---|
| `maocomet/yanlan` 的 `dev` | `dce2192247928336ec0629bafe8c4f7315f58b60`，是 v0.1 基线 | GitHub 分支列表、`git ls-remote --heads origin` |
| `backup/yanlan-v0.2-local-20261004` | `5a2210962f590d15a030d3db49e4678196e7fbea`；包含 dev，领先 170 个提交 | Git 提交图、`git rev-list --count dce2192..5a22109` |
| CC 原 staging | 部署 `636d312cf52232b7f73b77607a3acb4641b5baa8`；上述 backup 包含它并领先 20 个提交 | release 路径、部署文件核对、提交图 |
| 本轮开发分支 | `codex/yanlan-v0.3`，从完整 backup 建立，没有重置、覆盖或合并原分支 | 本地 Git 历史、worktree 列表 |
| 既有本地成果 | 未找到可接管的既有 Yanlan Git checkout；对部署目录作只读核对后另建 checkout，没有覆盖原文件 | 准备阶段限定目录扫描、部署路径检查 |
| RikkaHub 参考仓库 | 仅参考 `maocomet/rikkahub-claudep`，main 为 `e8b69c1d079a15c4add3b4999bc40fb783e2eb37` | GitHub API |
| 记忆开发分支 | `codex/memory-social-v3` 为 `b298783`，main 包含它并领先 3 个提交；另核对 `codex/memory-v2`、Claude P 开发分支元数据 | GitHub branches/compare API |
| 许可证 | 主仓库 SPDX 为 `AGPL-3.0`；本轮按行为设计独立实现 PostgreSQL 服务，没有直接复制 Android 记忆源码 | GitHub license API；Yanlan 新增实现 |

第一轮的独立报告文件未在本工作区找到，因此准备阶段以会话已有审计结论为起点，重新核对了实际仓库和部署元数据。没有仅凭默认分支或包版本号判断完整程度。旧部署的源文件核对不能证明全部编译产物都与 Git 完全一致，因此保留原 release 和备份，没有直接覆盖。

RikkaHub 记忆设计参考：`MemoryEntity.kt`、`SocialPersonEntity.kt`、`SocialEventEntity.kt`、`MemoryDAO.kt`、`MemoryTools.kt`。它们位于该仓库 `app/src/main/java/me/rerere/rikkahub/` 下的 `data/db` 和 `data/ai/tools`。主仓库参考分支没有任何修改。没有读取手机数据库、迁入真实记忆或编写记忆 Skill。

## 2. 最终架构和部署位置

选择 **CC 单机承载 Yanlan**：CC 为 4 CPU、约 8 GiB 内存，复核时约 5.6 GiB 可用、根盘约 78 GiB 可用；US2 为 2 CPU、约 2 GiB 内存，已有约 436 MiB swap 使用。将后端、PostgreSQL、附件与 Worker 放在 CC，可减少跨机器连接和维护依赖。

证据：两机的 `getconf`、`free -m`、`df -Pm /`，以及已部署服务的 systemd 元数据。这是当前采样，不是长期负载或网络稳定性的测量结论。

| 新组件 | 服务/位置 | 用途、隔离与状态 |
|---|---|---|
| 前端与后端 | `yanlan-v03-preview.service`；`127.0.0.1:4503` | 同源 `/app/`、API、SSE；用户 `yanlan-v03`；已启动并验证重启 |
| 应用 release | `/opt/yanlan-v03/current` → `releases/136b63411bea611c9f3c3536a25a3ab4f2ad6c57` | 不可变 release，保留上一版 `568e543` 及更早 `a430ecc`；后续备份脚本单独部署在 `ops/` |
| PostgreSQL | CC 既有 PostgreSQL 16 集群；库 `yanlan_v03_preview_test` | 独立角色 `yanlan-v03`，peer 认证，无 superuser/建库/建角色权限；不使用原 staging 库测试 |
| 附件和头像 | `/var/lib/yanlan-v03/attachments`、`avatars` | 独立目录，已验证上传、读取、未登录拒绝及文件重启持久化 |
| Claude Code Worker | `yanlan-v03-worker-preview.service`；`/run/yanlan-v03/cc-worker.sock` | 独立用户 `yanlan-v03-cc`，CLI `2.1.236`，独立 HOME/config/workspace；本地 ready 通过 |
| Tool Runtime / MCP Bridge | 后端 `/run/yanlan-v03/tool-runtime.sock`；会话内 stdio Bridge | 不新增公网工具端口；仅活动 Generation 的工具可用，执行时重新核对助手权限 |
| HTTPS 入口 | `yanlan-v03-preview-tunnel.service` | 独立隧道用户，临时 Quick Tunnel；未更改原 DNS 或隧道 |
| 每日备份 | `yanlan-v03-backup.timer` → `yanlan-v03-backup.service` → `yanlan-v03-database-backup.service` | UTC 04:25 起、随机延迟最多 10 分钟；PG 导出和 root 私有归档分离，两个受限单元实际运行成功 |

Backend 的内存上限为 512 MiB，Worker 为 1536 MiB。Worker 仅允许本地网络路径，复用已有 `127.0.0.1:7890` 代理；没有修改代理、Xray、防火墙或路由。没有复用 RikkaHub Claude P 的 Gateway 或 Worker。已核对新服务的 systemd 自启配置并做服务重启测试；没有重启整台 VPS，因此不能声称完成了整机冷启动实测。

新库已撤销 PUBLIC 的连接/临时对象权限。元数据验证新角色不能 SELECT 原 staging 的账号/消息表，也不能在原 schema 创建对象；没有修改原库授权。

Worker OAuth 已在服务器内安全转存到新环境专属 root 0600 文件，不再依赖旧 staging 的凭证文件。新服务之间的认证令牌独立生成，仅由 systemd 加载；没有写入 Git、报告或普通日志。

## 3. 保留的原服务和项目区分

| 原服务 | 项目、位置 | 本轮结果 |
|---|---|---|
| US2 `yanlan.service` | Yanlan v0.1，`/opt/yanlan/current`，PID `511855` | 仍运行；没有提前停用或替换 |
| CC `yanlan-gate7-staging.service` | 原 Yanlan staging，`127.0.0.1:4400`，PID `387114` | 仍运行，PID 未变 |
| CC `yanlan-cc-worker-gate7-staging.service` | 原 Yanlan 独立 Worker，PID `387153` | 仍运行，PID 未变 |
| CC `claude-p-gateway.service` | **RikkaHub Claude P**，`127.0.0.1:4600`，PID `881334` | 未改动，PID 未变 |
| CC `claude-p-worker.service` | **RikkaHub Claude P**，独立 `cp-claude` 用户及 `/run/claude-p-worker/worker.sock`，PID `836404` | 未改动，PID 未变 |
| GOST、Xray、其他交互 Claude | 共享网络或其他工作进程 | 未启停、修改或清理 |
| 旧 OB / 其他项目服务 | 不属于本轮清理范围 | 未删数据、未停服务；新记忆默认不调用 OB |

RikkaHub 部署的 Gateway 热修目录与 Worker 实际工作目录存在差异；代码核对也发现部署版相对参考仓库有热修。它们没有被当成 Yanlan 的 Worker，也没有被覆盖。

本轮创建的自动化数据库和浏览器只用于虚构资料测试。所有检查结束后，已停止本轮独立 `/tmp/yanlan-v03-pgdata` 临时数据库集群；CC 验收版依赖的正式系统 PostgreSQL 集群继续运行。原服务和所有权不明的进程没有清理。恢复验证库、备份和前一 release 保留用于核对与回滚；它们不是新的模型运行进程。

## 4. 七项功能的交付状态

| 任务 | 代码和行为 | 已验证范围 / 待验收 |
|---|---|---|
| 1. 星空 UI | 星空配色、空间层次、星光、开屏动画；统一聊天、侧栏、设置、向导与管理工作台；手机优先、桌面侧栏、PWA；支持系统/手动减少动效 | 手机和桌面浏览器、正常开屏、减少动效、中文字体、Markdown/LaTeX/代码、长内容与自动滚动通过；审美和真实手机手感待你验收 |
| 2. 可见思考 | 独立 `reasoning.delta` 与 `message.reasoning`，流式、折叠、持久化、历史加载；采集公开 reasoning/thinking 字段，忽略签名等不透明内容 | 模拟 Provider/CLI 事件和真实数据库链路通过；没有真实模型请求，不能声称当前 Claude 账号一定输出 thinking；没有内容时明确显示未提供 |
| 3. 新记忆 | 新空白 PostgreSQL 结构、固定资料、ALWAYS/RECALL/MANUAL、普通记忆、社交人物/事件、观点修订、查询/创建/更新/追加/删除工具；助手隔离和冻结召回快照 | 虚构资料和真实 CC 验收实例的管理接口通过；模型自动读写通过工具/Bridge 测试验证，尚未经真实模型调用 |
| 4. 兼容 API | 自定义名称、公开 HTTPS Base URL、服务器加密 Key、发现/手动模型、参数、能力；复用原工具循环、取消、usage/error；非流接口适配同一事件循环 | 模拟标准接口与真实 HTTP/DB 链路通过；工作台实际点击模型发现、手动模型和测试聊天渲染通过；具体真实供应商聊天待你验证 |
| 5. MCP Header | 多组编辑、重新加载、删除、留空保留原值、连接测试；整个值映射服务器加密；普通查询仅返回名称及已配置状态 | 验证后端请求携带 Header，存储无明文、查询不回显；初始化/发现/调用接入同一解析器；非法、重复、保留字段及认证冲突拒绝 |
| 6. Claude P 模型 | 明确区分 Sonnet 4.5 / 4.6，分别传 `claude-sonnet-4-5-20250929` / `claude-sonnet-4-6`；不做偷偷映射 | CLI 离线版本和 Worker 本地就绪通过；两个模型都诚实标为**未验证**，实际账号可用性未验证 |
| 7. 助手管理 | 独立名称、系统提示词、连接/模型、参数、记忆、MCP Server 和逐工具权限；可编辑备用头像表情、查看当前图片，保留原助手选图/确认流程；共享资源与助手授权分开 | 多助手配置互不影响、越权读取拒绝、记忆工具实时撤权、Claude Bridge 写入边界通过；界面与实际使用待人工验收 |

### 新记忆的具体规则

- 固定资料为助手资料、用户资料、纪念日三个稳定槽位；非空内容始终读取。槽位不可删除，可明确清空，保留变更审计。
- 约定、亲密关系、日常、助手观点、用户观点分别分类。RECALL 按当前触发消息中的关键词匹配；MANUAL 不自动注入。
- 社交人物区分“助手认识的人”和“用户认识的人”。姓名/别名或事件关键词可触发人物与事件召回；删除人物后其事件退出召回。
- 追加由服务器记录时间；观点变更必须提供原因，正文、标题和召回规则在事务中校验更新。界面显示最近三次修订，数据库保留全部修订。
- 写入、追加、清空和软删除保留变更前状态。工具不接受外部指定助手归属，以当前活动 Generation 的助手为准。
- 新记忆、旧 OB、关闭三种模式互斥，避免双重注入。旧 OB 的实现和数据没有删除；向导明确标出旧参数，新记忆在工作台管理。
- 召回有上下文预算：RECALL 最多 5 项、4000 字符；整体最多 12000 字符、每项最多 4000 字符，截断记录在快照。管理列表的 500 条显示上限不影响较早固定资料和匹配记忆的召回。
- 提供 17 个 `memory_*` / `social_*` 工具，可供未来你提供的 Skill 使用；没有 Skill 内容迁移或手机导入程序。

### 重要代码位置

`src/managed-memory/`、`src/runtime/openai-compatible/`、`src/network/public-fetch.ts`、`src/mcp/custom-headers.ts`、`src/routes/v03-models.ts`、`src/chat/lifecycle.ts`、`src/cc-worker/`、`src/external/adapter.ts`、`src/server/app.ts`。

前端：`ui/constellation.css`、`ui/constellation.js`、`ui/manage.js`、`ui/v6.html`、`ui/gate75.js`、`ui/sw.js`。PWA shell 版本为 `0.3.2`。

## 5. 数据库、附件、备份与恢复

新增迁移：`0014` 公开思考字段、`0015` 新记忆/助手设置及审计、`0016` 兼容 Provider 枚举、`0017` 加密 MCP 请求头。当前共 18 个 migration 记录、41 张 public 表。历史迁移没有改写；新版快照与新增约束名称对齐。

原 CC staging 的 13 个 migration hash 已按部署 SQL 字节核对。部署文件的 CRLF 与仓库标准化内容会导致 hash 不同，没有因此重写历史迁移或拿新 SQL 强行覆盖原数据库。

备份证据：

1. 原 CC Yanlan staging：`/var/backups/yanlan/v03-preparation-20261016-r2`。数据库在 `yanlan_v03_restore_20261016_test` 独立恢复成功，附件/头像归档可读。原库、原文件保留。同目录另有 `yanlan-private-recovery.tar.gz` 和独立 receipt，包含旧 Yanlan 专属凭证配置、两个服务单元与 Worker 会话状态，归档可读校验通过；未输出任何正文。这是在线归档，不声称 Worker 状态为原子快照。
2. CC 新验收版：`/var/backups/yanlan-v03/20261016T065434Z` 完成数据库恢复与归档解压校验；虚构文件探针核对字节一致，原探针随后清理。`20261016T073126Z` 又验证了最终备份接线的恢复路径。
3. 新每日备份两个 systemd 单元已实际执行成功，保持 `NoNewPrivileges=yes`。最初的权限接线失败已修复，未放宽原项目权限。没有把“timer 已启用”当作备份成功。
4. US2 原 Yanlan 的数据库确认为 `chat_backend`，PostgreSQL 为 **17.11**，旧结构为 23 表、4 个 migration；复核时聊天和消息数均为 0。CC 为 PostgreSQL 16。US2 备份必须用 PG17 原生恢复验证，**未声称可直接恢复到 CC PG16**；备份位于 `/var/backups/yanlan/us2-pre-v03-20261016T074111Z`，在 US2 新建的独立 PG17 测试库恢复通过（23 表、4 migrations），随后只删除本脚本创建的该测试库。私有文件归档在 CC 解压验证通过，原 US2 服务未改变。

备份目录和包含凭证的归档均为 root 私有，不通过应用公开下载，不进入 Git。原始与新环境的失败/部分备份未被覆盖，只有成功 receipt 的备份才计为已验证。

恢复路径：先在对应 PostgreSQL 主版本的独立库执行 `pg_restore --no-owner --no-privileges --exit-on-error`，核对 schema 和数据，再将私有文件恢复到新目录、恢复所属用户和专属凭证配置，验证后才接正式入口。不得直接恢复覆盖正在运行的原库。

附件保留原限制，单文件默认 20 MiB。新实例已验证鉴权读取、原始字节、未登录拒绝、文件持久化和目录隔离；未新增总磁盘配额。当前备份在 CC 本机，**不是异地灾备，也不是数据库与文件的原子快照**；正式切换时需刷新备份并控制写入窗口。

## 6. 测试结果与事实边界

| 检查 | 实际结果 |
|---|---|
| TypeScript 构建、脚本构建、ESLint | 通过；仅排除第三方压缩产物的 lint，未削弱输入/权限校验 |
| 完整后端回归 | 115 个文件、1200 项：最后全量跑时 1199 通过、1 个旧端到端准备步骤失败；补上真实配置完成步骤后，对应文件 4/4 重跑通过 |
| 新记忆/HTTP/Bridge 补充 | 21/21 通过；之后对最终记忆搜索改动再跑 12/12 通过，包括超过 500 条后的旧记忆召回、观点事务校验及社交可选字段 |
| Migration 验证 | 空库、重复执行、0010 升级、v0.1 升级、0012 升级全部通过，最终到 0017；哨兵数据保留 |
| 中文/富文本浏览器回归 | 9 项通过，包括三个本地中文字体、公式、代码、XSS 边界、自动滚动和手机长内容布局 |
| 账号/附件/同步/PWA 浏览器回归 | 34 项通过，包括密码/恢复码瞬态、同步、附件、会话失效、有限重试、离线限制、API 不缓存和更新不丢草稿 |
| v0.3 实际前端流程 | 手机/桌面、减少动效、提供商发现/手动模型、创建助手、新记忆、遮蔽 Header、模拟 SSE 思考/Markdown 聊天通过，无页面错误；头像表情持久化及会话失效时清除工作台私有内容通过 |
| CC 新实例 | 18 项实际环境检查通过：独立库/迁移、短期测试会话、双助手记忆隔离、附件读写与未登录拒绝、Worker ready、模型未验证状态及文件权限；重启后重复通过，最终 release `136b634` 部署后再次 18/18 通过 |
| 公网 HTTPS | 登录页 200、未登录私有 API 401；部署 JS/CSS/SW 与源文件 hash 一致；正常开屏自动结束、36 个轻量星点及登录页无页面错误 |
| 真实收费模型 | **0 次**；未验证真实 Provider 聊天、Sonnet 账号可用性或实际 Claude thinking 输出 |
| 人工验收/正式切换 | 待你验收和确认；没有把自动化结果算作生产已验收 |

全量失败还暴露并修复了旧模拟端点未注入测试策略、旧 schema 数量断言、测试环境变量串扰、缺失配置完成步骤以及 External Runtime 工具调用遗漏助手身份。保留正式地址校验，并用测试专属本地策略接线；没有删除重要校验。最终没有为凑一条“全绿”记录再重复所有全量测试，上表按实际运行分别记载。

主要命令（所有数据库测试均明确指向隔离库）：

```sh
npm run build
npm run build:scripts
npm run lint
TEST_DATABASE_NAME=yanlan_v03_test TEST_DATABASE_URL='postgresql:///yanlan_v03_test?host=/tmp/yanlan-v03-pg' npm test -- --retry=0
TEST_DATABASE_NAME=yanlan_v03_test TEST_DATABASE_URL='postgresql:///yanlan_v03_test?host=/tmp/yanlan-v03-pg' npx vitest run tests/gate9-e2e.test.ts --retry=0
TEST_DATABASE_NAME=yanlan_v03_test TEST_DATABASE_URL='postgresql:///yanlan_v03_test?host=/tmp/yanlan-v03-pg' npx vitest run tests/v03-memory.test.ts tests/v03-integration.test.ts tests/mcp-bridge-service.test.ts --retry=0
DATABASE_URL='postgresql:///yanlan_v03_test?host=/tmp/yanlan-v03-pg' npm run verify:migrations
node ui/tests/gate5.browser.test.mjs
node ui/tests/gate6.browser.test.mjs
node tests/browser/v03.browser.mjs
```

浏览器使用任务独立的 Chromium、临时解包的系统库和中文字体，没有为测试全局安装或升级系统包。详细环境和部署操作见 `ops/v03/`；其中真实实例验证只创建并清理自己的虚构助手、记忆、附件和短期会话，不调用模型。

最终新验收库核对：助手、记忆、测试会话、消息均为 0；虚构记忆没有遗留到正式环境。截图中的对话、模型和记忆来自隔离测试和虚构上游，不代表真实模型已经验证。

## 7. 提交记录

| 提交 | 内容 |
|---|---|
| `61662e6` | 审计基线和部署边界 |
| `6fd741b` | Schema、公开思考事件及持久化 |
| `c9e5088` | 独立新记忆、社交、观点和工具 |
| `a5aa6f9` | 通用兼容 Provider 与公网 DNS 传输 |
| `2f53db3` | 加密 MCP 多请求头及实际发送 |
| `e26fe16` | 助手权限、模型目录、API/Claude Bridge 接线 |
| `20d4ec8` | 非流兼容接口复用工具循环 |
| `faff659` | OAuth 撤销并发错误与 Header 接线 |
| `a12219a` | 星空 UI、开屏和独立工作台 |
| `8aafb6b` | 集成测试、旧 fixture 修复和校验 |
| `a430ecc` | 首次隔离部署和旧环境备份 |
| `515d1f7` | 旧记忆召回、观点元数据、社交字段边界 |
| `2ef0b75` | 中文字体、模型发现、PWA、中文管理界面 |
| `568e543` | 专属凭证、实际环境验证与前一应用 release |
| `3bbad62` | 受限数据库导出与 root 私有归档分离 |
| `ead17ae` | 助手头像持久化、退出登录清除私有工作台、PWA shell 0.3.2 |
| `136b634` | 最终应用 release、v0.3.0/BUILD_ID 标识、US2 原生及 CC 私有恢复备份 |

报告和截图提交见 Git 分支历史。应用 release 以 `136b63411bea611c9f3c3536a25a3ab4f2ad6c57` 为准，`/meta` 返回版本 `0.3.0` 和该 BUILD_ID；原分支未合并。

## 8. 如何逐项验收

1. 打开验收地址，观察开屏；登录后切换“减少动态效果”，在手机横竖屏、电脑上浏览。
2. 创建助手，选择独立 Claude Code 连接；Sonnet 两个选项都应显示未验证和不同实际 ID。没有可用真实凭证时，不将连接状态当成聊天可用性。
3. 点击“✧ 管理”打开星空工作台，选择助手，设置提示词、模型参数、记忆模式和工具授权。再建第二位助手，确认修改第一位不会改变第二位。
4. 在第一位助手启用“檐岚新记忆”，在记忆页填写固定资料、新建 ALWAYS/RECALL、追加内容、带原因修订观点；在人物页管理人物和事件。切到第二位助手应看不到第一位的记忆。
5. 在“API 提供商”填写你自己的公开 HTTPS 地址和 Key，发现模型或手动添加模型。仅选择供应商实际支持的工具、图片和流式能力。Key 保存后不得回显；不支持流式的服务可关闭流式回复。
6. 在“MCP 连接”添加 HTTP 连接及多组 Header，保存后值应为空白遮蔽状态；测试连接、发现工具，再在助手页授权对应 Server 和工具。
7. 若你愿意自行使用真实模型发送消息，查看文字流、工具调用、折叠思考、刷新后的历史、取消与会话恢复。模型没有公开思考时，不能期待或补造内容。

已提供截图：`screenshots/phone-splash.png`、`phone-chat.png`、`phone-memory.png`、`phone-mcp.png`、`desktop-assistant.png`、`preview-login-phone.png`。

## 9. 已知限制和重要风险

- 真实模型请求未获费用授权，所以真实 Provider/Claude 会话、工具执行、配额、账号授权有效性与可见 thinking 均待真实使用验证。CLI 本地 ready 不能证明这些事实。
- 通用兼容提供商只允许公网 HTTPS 域名和默认端口，不支持内网、IP 字面量、URL 内凭证或自动跨域重定向。不同供应商的扩展字段和专有工具推理协议不保证完全兼容。
- 管理查询最多返回 500 条记忆、200 条社交结果；查询先过滤再限量，召回不使用该管理页截断。未实现分页 UI、大规模检索或语义向量召回。
- 备份目前仅在 CC 本机，未配置异地副本或自动删除保留策略；需关注磁盘。线上数据库与文件备份不是原子快照，最终切换时要刷新备份并控制写入窗口。
- US2 PostgreSQL 17 与 CC PostgreSQL 16 不同；本轮没有强行降级旧库。CC 新版使用空白结构，旧数据及部署保留；若最终需要导入旧库数据，要单独验证跨版本路径。
- Cloudflare 正式域名路由没有管理面验证：US2 本地只发现名为 `token` 的文件，未读取正文，也没有把临时 Quick Tunnel 当作正式入口。最终需要确认正式域名及可操作的 Cloudflare 路由路径。
- 第一台新 Worker 启动曾因新目录组遍历权限失败，已修复为目录 0750、凭证仍 root 0600。备份启动身份问题也已用独立受限导出单元修复。原服务权限未调整。
- 手机真机、桌面长期使用体验仍待人工验收；后续日夜轮转、Ears、自主语音回复和 Claude P 原生图片/附件输入均未开发。

## 10. 最终切换与回滚方案（未执行）

建议验收通过后一次确认：**正式 Yanlan 使用 CC，正式数据从新的空白库开始；验收库与原数据/备份保留隔离；正式入口验证成功后停用 US2 的 Yanlan 服务。** 不将虚构验收记忆搬进正式库，也不删除旧 OB。

执行前刷新两台旧 Yanlan 和新环境备份。建立空白正式库、专属配置和数据目录，复用已验收的应用代码，验证账号、附件、权限、重启和 Worker 本地依赖，再将原正式域名通过稳定的 CC Named Tunnel/既有受控入口指向正式后端。具体域名和 Cloudflare 管理路由须在最终确认时明确；不建议将正式 DNS 指向本报告的临时地址。

域名切换后先验证登录、消息和附件，再停用/禁止自启 **已确认属于 Yanlan 的 US2 服务**。所有权不明或共享隧道不得连带停止。原部署与备份保留用于回滚，后续删除另行确认。

回滚时，将正式入口恢复到原 US2 Yanlan，必要时启动原 `yanlan.service`；不覆写原库。新版正式库单独保留，避免丢失切换后新增数据。仅更新 CC 验收代码时，可将 `/opt/yanlan-v03/current` 原子切回保留的上一 release，并将后端 unit 的 BUILD_ID 同步到目标 release，再重启仅 `yanlan-v03-preview` / `yanlan-v03-worker-preview`；本轮迁移为加法，不能用旧代码盲写未来新增业务数据。

## 参考接口文档

标准兼容字段与工具循环参考 [OpenAI Chat Completions](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create)。`reasoning_content` 等第三方扩展按实际返回处理，不冒充所有 OpenAI 兼容服务的标准字段。

CLI 的可观察输出与模型选择参考 [Claude Code CLI](https://code.claude.com/docs/en/cli-reference)、[模型配置](https://code.claude.com/docs/en/model-config)；HTTP MCP 传输参考 [MCP transport specification](https://modelcontextprotocol.io/specification/2025-03-26/basic/transports)。所有支持结论仍以本报告标注的验证层级为准。
