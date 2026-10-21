# 记忆完整性与聊天「回忆」开发报告

日期：2026-10-21。开发分支：`codex/yanlan-memory-integrity-recall`。

本轮代码可供评审，但**没有部署生产、运行生产迁移或进行真实手机验收**。测试只使用虚构资料、隔离 PostgreSQL 和模拟模型事件；没有读取真实聊天、记忆或调用收费模型。没有修改参考仓库、Worker、Claude P Session、VPS 服务、Cloudflare 或 Android 签名，也没有触发 APK 工作流。

## 1. 基线与只读核对

开始时实际开发分支为 `codex/yanlan-upload-mcp-chat-delete-fix`，HEAD `519db14266ace63e7764065800c539d985c0a7af`。它包含运行代码 `ef97d9f8808eb7555ee69e576bc17ddc1785cbcb`，之后的提交为部署记录。核对了远端 26 个分支；没有以落后的 dev 替换当前代码。已有上传优化分支 `8618db` 为当前基线祖先，左右提交差为 `15/0`。原有两份未跟踪域名报告未修改、未加入本轮提交。

只读部署元数据确认：当前后端、纸页前端运行目录均对应 `ef97d9f`；后端健康接口的 build 也一致。本轮仅核对运行目录、状态、构建号，没有读取服务凭据或生产数据库内容。为避免公开敏感拓扑，此报告不列服务器路径和端口。

参考 `maocomet/rikkahub-claudep` 的 main 为 `e8b69c1d079a15c4add3b4999bc40fb783e2eb37`，通过 `git show main:…` 阅读 MemoryTools.kt / SocialTools.kt，不切换、不修改其工作分支。既有许可证说明与 AGPL 文本继续保留。ALWAYS/RECALL 的渲染模板不变；`prompts.ts` 只扩充快照类型元数据，原模板测试继续通过。

## 2. 六阶段提交与实现

| 阶段 | 提交 | 结果 |
|---|---|---|
| 独立工具声明 | `73c1116` | 保留 8+9 个名称，每工具独立闭合 Schema，运行时同样验证；ULID、类型、枚举、长度、必填项与权限一致 |
| 搜索与清空 | `f93d51e` | 默认20、上限50的摘要搜索；追加 epoch 隔离；当前内容与历史分离 |
| 版本与观点 | `152d21b` | 行锁及原子版本校验、完整历史、分页恢复、用户观点独立确认 |
| 固定资料 | `c60a265` | 四张卡片稳定身份与 ALWAYS 语义；更新、追加、清空一致；防误删和重复创建 |
| 回忆接口 | `158b627` | 私有、鉴权、归属校验的 Generation 冻结快照详情；公开快照继续脱敏 |
| 聊天与管理 UI、兼容回归 | `b9fb71c` | 互斥回忆/思考面板、历史/恢复/待确认观点入口；旧清空兼容、人物事件版本保护、迁移回放及浏览器测试 |

### 工具与搜索

独立声明在 `src/managed-memory/declarations.ts`，17 个名称保持：

- memory_search、memory_get、memory_create、memory_update、memory_append、memory_delete、memory_clear、memory_change_opinion。
- social_person_search/get/create/update/delete、social_event_create/update/delete/search。

所有声明包含 `additionalProperties:false`。修改/删除参数要求最近读取的 `expected_version`；get 和搜索返回相应版本。描述仅说明参数、用途和真实限制，没有新增情感或记忆行为 Skill。Provider 声明测试实际走 OpenRouterRuntime，但 fetch 被注入本地假实现，不访问模型。

memory_search 返回 ID、标题、分类、短摘要（最多180字符）、更新时间等字段，不返回整段正文、追加或全部历史。人物/事件搜索亦有界；人物详情默认只带分页事件摘要，指定 event_id 才取完整事件。管理页面完整列表/详情接口保留，不用工具摘要替代管理数据。

### 清空、并发与历史

清空将有效正文置空、推进 append_epoch，旧追加完整留存，只是不再参与当前读取和自动召回。默认 memory_get 的最近修订也经过 epoch 隔离，避免通过最近历史把清空前内容再次带入日常上下文。再次写入/追加正常生效。

每次修改在事务中锁定记录，并以 expected_version 对比及 UPDATE CAS 更新。旧版本写入拒绝，不静默覆盖。所有新增审计保留完整 before/after、操作类型、时间、已知来源、原因和恢复来源。历史不再按最近三次删除；日常 get 仍仅返回当前内容与最近三条相关修订。更早版本由明确历史请求按需读取。

恢复是一个新修改，有自己的版本检查、追加 epoch 和审计。可以恢复修改前/后状态，也能从管理页找到软删除普通记忆的历史并恢复；不会抹除恢复目标之后的记录。人物与事件的更新/删除也增加版本校验与审计，避免旧管理页面覆盖新资料。

### 观点与四张卡片

memory_change_opinion 仅允许 AI_OPINIONS / USER_OPINIONS，不限制主题。fact_update、correction、change、withdrawal 明确区分并保存具体原因；撤回同时隔离旧追加。AI_OPINIONS 不新增逐次审批。

工具对 USER_OPINIONS 的写入先形成持久化提案，不改变当前观点。登录用户在「待确认观点」查看旧内容、新内容与原因后，点击确认才由服务器以真实用户身份应用；模型填写「用户已同意」无效。提案保留原版本，确认时再次检查；过期/冲突拒绝，重复确认不重复执行。用户也可以明确不采纳。本机制只保护用户观点，不恢复全局工具审批。

AI_PROFILE、USER_PROFILE、ANNIVERSARIES 继续使用原固定槽；INTIMACY 继续使用原特殊标记，不搬数据或批量合并。四者都能读、改正文、追加、清空，都不能经 memory_delete 删除或经 create 重复建卡。稳定分类/ALWAYS 语义由服务端执行。已有标记但历史上 read_policy 不一致时，读取采用有效 ALWAYS 规则，同时审计保留原存储值；不在读取时偷偷更新数据库。

## 3. 接口与隐私

新增私有回忆详情：

`GET /api/v1/conversations/:conversation_id/generations/:generation_id/memory-snapshot`

要求有效设备会话、当前实例所有者身份，校验会话未删除且 Generation 的会话/助手关联一致。现有实例数据库为单账号架构，本轮没有将其改造为多租户，也没有削弱账号唯一约束。跨会话、跨助手、无效账号及未登录请求均测试拒绝。

只读取 Generation 已冻结的 runtime/system prompt，不查询当前记忆、不重新召回。返回 ALWAYS/RECALL 分组、可用的历史标题/分类/匹配关键词及冻结正文。截断时只展示实际保存的注入片段，不能把未提供给模型的完整尾部拿来显示。未启用、空、旧格式不兼容、无历史快照分别返回准确状态。

`src/routes/generation.ts` 公开快照继续只返回 ID、哈希、截断标记及 `[redacted]`，不会公开记忆正文或新增私有元数据。

详情及管理响应设置 `private, no-store`。回忆仅在点击后加载，不在进入会话时批量读取；前端只保存在短期内存，有容量限制，退出登录/清理账号时清空并终止请求，不写 localStorage/诊断记录。旧 Android 原生 GET 桥有不遵守 no-store 的缓存风险，因此本轮主动阻止该桥读取回忆并提示用网页版；没有修改或构建 APK。

管理 API 保持现有前缀 `/api/v1/agents/:agentId`，新增：

- `/memories/:id/history`、`/history/:historyId`：分页摘要与单个完整版本。
- `/memories/:id/append-history`：有效/归档追加历史。
- `/memories/:id/restore`：带 expected_version、history_id、side 的显式恢复。
- `/memory-proposals`、`/:id/confirm`、`/:id/reject`：独立用户观点确认。
- `/memories?include_deleted=true`：管理端按需查找软删除条目。

## 4. UI 与截图

实际连接版加载 `ui/diary/recall-panels.js`，不是仅修改静态样稿。回忆紧靠每条模型头像，与「它在想…」共用同一个展开区域；最多开一个面板，原位置连续高度过渡，轻柔淡入并遵循减少动画偏好。Generation 建立前后状态转移、会话隔离、键盘焦点及 aria-expanded 都有覆盖。

生成时默认打开思考面板，只有真实公开 reasoning 才展示文本。切到回忆后流式思考仍累积，但不会抢回面板；完成、停止、错误、重连沿用原流程。普通 API / Claude P 用各自 Generation 关联，不读取隐藏推理，不改变 CLI 会话协议。

以下为 Chromium 390×844 实际连接版截图，数据来自明确虚构的 HTTP fixtures，**不是私人资料或真实模型调用/手机验收**：

- [聊天回忆面板](screenshots/recall-phone.png)
- [完整版本历史](screenshots/history-phone.png)
- [用户观点独立确认](screenshots/user-opinion-confirmation-phone.png)

## 5. 自动化结果

本地：typecheck、lint、build 均通过。

- 七个记忆相关 Vitest 文件首轮40项通过；随后新增完整版本元数据恢复测试，完整性文件14项通过。其余覆盖快照/鉴权、迁移、原记忆集成和声明/模板。
- 工具、桥接和运行时相关单元测试：51项通过。
- 连接版浏览器回归：156项检查通过，浏览器 errors 为空。覆盖原聊天、附件、MCP、伙伴等已有路径以及本轮互斥面板、流式持续接收、懒加载、刷新、断网重试、登出清理、版本分页/恢复和用户确认。
- 上传代理/诊断 Node 测试：11项通过；资源导航浏览器检查通过。

本轮 GitHub 工作流为独立的 `memory-integrity.yml`，只使用临时 PostgreSQL16、虚构身份和模拟上游，不部署、不访问生产、不触发 Android。运行地址：

[最终代码回归 CI](https://github.com/maocomet/yanlan/actions/runs/39539220559)。前一次运行被后续元数据恢复修正所替代，不能把取消状态当作测试失败或成功。

最终结果：**success**，验证代码提交 `0f2f68b7ebc82f251690d9a8a19732d18367b735`。数据库/接口组118项、单元/运行时组130项全部通过；Node测试11项通过；连接版浏览器156项检查通过、errors为空，诊断浏览器和资源导航也通过。合计248项 Vitest 测试，包含原附件、会话、MCP OAuth 和最后一轮编辑回归。类型检查、Lint、构建与临时数据库迁移均通过。没有生产或真机验证。

可复跑的主要命令（TEST_DATABASE_URL 必须指向全新隔离库，禁止照搬生产连接）：

```sh
npm run typecheck
npm run lint
npm run build
npx vitest run tests/memory-integrity.db.test.ts tests/memory-snapshot.db.test.ts tests/memory-migrations.db.test.ts tests/v03-memory.test.ts tests/v03-integration.test.ts tests/memory-declarations.test.ts tests/memory-prompts.test.ts --maxWorkers=1
node ui/diary/browser.test.mjs
```

CI 文件包含迁移隔离库、其余回归及浏览器依赖安装的完整顺序。

## 6. 数据迁移与回滚要求

**本轮没有运行生产迁移**。新增迁移均为兼容增列/索引，无用户内容删除：

| 文件 | 作用 |
|---|---|
| 0020_memory_append_epochs.sql | 记忆和追加 epoch，默认为0；有效追加索引 |
| 0021_memory_versions.sql | 记忆 version 默认1，历史分页索引 |
| 0022_legacy_memory_clear_index.sql | 旧 clear 审计按记忆和时间查询索引 |
| 0023_social_versions.sql | 人物/事件 version 默认1 |

隔离迁移测试用已有旧格式虚构行，连续执行两次新 SQL，验证正文/追加保留且默认值正确。新增审计格式复用 memory_mutation_v03/memory_revision_v03，不另建私人内容副本服务。

将来部署前必须另行批准：在安全位置做完整数据库备份，记录现有构建与迁移表；恢复到另一隔离库验证；维护窗口内应用加法迁移，再切换匹配的前后端，执行虚构账号验收。备份不得提交 Git 或打印私人内容。本报告不是生产执行授权。

回滚不能简单换回旧 reader：旧代码不认识 epoch/version，可能重新召回清空前追加。因此保留新增列、索引和所有历史，优先使用保留 epoch/version 语义的兼容回滚代码，暂停新写入后排查；不能在已使用新字段后直接 DROP 列，不能自动用旧备份覆盖新用户资料。前端故障可先回退前端并关闭新入口，但旧记忆写入客户端没有 expected_version 时应继续拒绝不安全写入。

## 7. 限制与人工验收

- 旧系统此前如果已删除早期修订，无法凭空恢复。原有未删除历史继续保留；旧观点修订能通过唯一时间关联展示数据库真实旧/新/原因，但缺少完整追加快照的旧版本仅可查看，不伪造「完整恢复」。
- 对 epoch 引入前已有 clear 审计，以当时服务器时间屏蔽旧追加；时间歧义或没有审计的历史无法完全重建，不能宣称所有旧历史都可恢复。
- 未检查真实四张卡片数据。已带保留标记的历史重复卡片受到保护，不自动合并/删除；丢失标记的普通 INTIMACY 不能随意认作固定卡片。
- 旧 Generation 冻结的工具声明没有 expected_version；继续执行旧写工具会被安全拒绝，需要新 Generation 获取最新声明。没有自动修改历史快照。
- 人物/事件有修改审计与并发保护，但本轮完整历史浏览/恢复界面以 managed memory 为对象，未新增社交历史专用页面。
- 历史外接记忆/未知格式回忆显示不兼容，不读取当前内容补写。旧 APK 私有回忆功能暂不可用，网页版可用。
- 普通 API 和 Claude P 的 UI/Generation 关联通过模拟事件与真实隔离数据库验证；没有运行收费模型、真实 Claude CLI、断真实网络或真实手机测试，不能称为生产验证。

用户验收需在批准后的独立环境使用空白账号/虚构资料，不直接把当前生产当测试库：

1. 四卡分别写入、追加、清空，再次写入；确认旧追加只在历史里，默认读取/召回不含旧文；尝试误删/重复建卡应拒绝。
2. 两个页面读同一版本，先保存一处再保存另一处，后者应冲突。制造超过三次虚构修改，翻页查看并恢复指定 before/after，后续历史仍在。
3. AI观点四类变更正常；工具修改用户观点只出提案，用户确认后才生效；模型声称同意无效；提案过期/旧版本不能覆盖新编辑。
4. 生成一轮后再修改记忆，点击旧回复「回忆」仍显示旧冻结内容；ALWAYS/RECALL、未启用、空、截断及旧格式状态正确。
5. 思考/回忆连续切换、触摸/键盘操作；流式中选择回忆后不被抢回；收起仍持续积累真实思考；刷新后按正确 Generation 懒加载。
6. 断网读取失败可重试且不重复发送聊天；登出后不留私人 DOM/存储；不同会话、助手、回复不能串台。检查减少动画、长文本、手机滚动与布局。
7. 回归附件、MCP、停止、重新生成、会话恢复；真实模型验收若会产生费用，需要另行授权。

后续修正提交 `0f2f68b`：恢复普通记忆时同步恢复当时分类、空间、类型和元数据，并保留新的恢复审计。

当前正式版本保持 `ef97d9f`。本轮到独立分支评审交付为止，等待用户验收后再决定预览部署、生产迁移和上线。

## 8. 修改文件索引

| 文件组 | 主要职责 |
|---|---|
| `src/managed-memory/declarations.ts` | 17份 Provider 工具声明、参数验证 |
| `src/managed-memory/service.ts` | 搜索、有效追加、版本/历史、观点、四卡、社交读写与冻结召回 |
| `src/managed-memory/routes.ts` | 管理权限、历史/恢复/提案接口 |
| `src/managed-memory/snapshot-route.ts` | 冻结回忆私有详情与归属验证 |
| `src/managed-memory/prompts.ts`、`src/memory-recall/types.ts` | 私有冻结元数据类型；模板文字不变 |
| `src/routes/generation.ts`、`src/server/app.ts` | 公开脱敏与私有路由注册 |
| `src/db/schema/index.ts`、`drizzle/0020…0023`、`drizzle/meta/_journal.json` | 最小加法迁移与 ORM 对齐 |
| `ui/diary/recall-panels.js`、`live.js`、`live.css`、`serve.mjs`、`prototypes/diary-v1/app.js` | 实际连接版懒加载回忆、同一区域动画、原流式渲染挂接 |
| `ui/memory-scene.js`、`ui/manage.js`、`ui/diary/memory.css` | 版本绑定、历史/追加/恢复/观点确认与四卡入口 |
| `tests/memory-declarations.test.ts`、`memory-integrity.db.test.ts`、`memory-migrations.db.test.ts`、`memory-snapshot.db.test.ts` | 新增的声明、隔离数据库和接口回归 |
| `tests/v03-memory.test.ts`、`ui/diary/browser.test.mjs` | 既有调用方版本适配与连接版 UI 回归扩展 |
| `.github/workflows/memory-integrity.yml` | 无生产权限的分支专项 CI |

## 9. 下一步批准范围

本轮不请求立即上线。先审阅分支、报告及截图；之后如需手机可操作预览，应单独部署与生产数据隔离的新前后端/空白测试库，再按第7节验收。预览通过后，生产迁移与部署另行提交一次备份、恢复验证、切换及兼容回滚计划，获得明确批准后执行。
