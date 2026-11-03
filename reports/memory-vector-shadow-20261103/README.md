# 智能记忆 v2：阶段2交付（Embedding / 可选pgvector / shadow）

状态：独立开发分支交付，**未合并、未部署、未操作生产库、未启用active自动向量召回**。

## 本轮复审状态

PR #11 Review `5751131501` 的两项高优先级问题和模型选择UI问题已修复，逐项证据及当前验证见 [review-fixes.md](review-fixes.md)。下方初次交付的53项/15项结果为历史记录；复审版本为58项专项与22项真实浏览器检查，以当前HEAD的CI为最终准据。

## 基线与范围

基线 `b67fceae141358ef02a6e17a6976c551baad6d82`，即 PR #10 最新复审/UI文档，完整继承 `dev@a383eb9`。独立分支 `codex/yanlan-memory-vector-shadow-v2`。原PR #9/#10及旧分支保留。本PR叠在 #10 文档分支之上，避免强行合并未获确认的文档PR；待 #10 获批合入dev后可正常改目标，不重写历史。

已完整阅读并遵循：
- [主任务书](../../docs/tasks/yanlan-smart-memory-v2-20261102.md)
- [UI任务书](../../docs/tasks/yanlan-smart-memory-v2-ui-20261103.md)
- [三项复审](../smart-memory-v2-20261103/review-followup.md)
- 仓库 `yanlan-ui-design` Skill及布局/交互/验收参考。

### 分段提交

- `f7a8265`：后端、0037、Embedding/投影/失效队列/有界执行/授权/影子对照及DB/单元测试。
- `8648ccb`：共用UI、真实浏览器验收。PWA与Android资源来源仍相同；没有构建/签名APK。
- 后续验证/CI/文档提交以本PR最新SHA为准，不拿旧分支CI充当当前代码通过。

## 实现内容

### 后端

`src/memory-retrieval/{embedding,projection,service,worker,routes}.ts`：

- 实际OpenAI-compatible `POST /embeddings`协议，独立功能模型引用，复用连接仓储与加密Key；不复用聊天模型目录宣称Embedding支持。本期明确仅启用兼容连接适配，其余预置连接标为尚未适配；整理员从真实缓存聊天目录选择，仅保存配置。
- 显式能力校验只发送固定虚构文本、每分钟至多一次；保存模型/配置不调用外部接口、不回填。校验有费用提示和明确确认。自定义地址复用公网HTTPS、DNS绑定、禁止重定向的既有SSRF边界。
- 严格校验响应格式、单个index=0向量、非零有限float32值、维度（≤16000）、响应≤512KB；没有可靠用量则null，不编造。超时4秒，不转发原始上游错误正文，不自动重试付费请求。
- 每伙伴 `index/query/inspector` 三项独立、版本化同意，绑定对应连接/模型fingerprint；shadow队列还冻结入队时配置修订，旧任务不得借后续重新授权改用另一配置；改变模型/地址/Key版本或撤销后重新验证授权。shadow同样受控；第三项保存不代表夜间任务启用。
- 索引投影包含当前正文、标题、关键词及当前append_epoch有效追加，尊重旧clear审计边界；不包含历史修订/清空前追加。由数据库触发器在原写入事务中失效索引与排队，兼容旧应用写入。
- 显式按20项分页回填，带cursor，重复就绪版本不再请求；持久租约、每agent并发1、UTC每日请求/估算输入配额、真实usage独立记录；服务重启后未知出站不盲目重发。
- 可选pgvector精确cosine查询，按agent/fingerprint/dimension/当前version/append_epoch/投影hash验证；无扩展、未建派生表或应用权限不足时安全降级。没有HNSW、没有全库文本副本。
- 普通Generation**完成后**异步shadow，另有持久补偿扫描；不改真正模型输入。排除retry、唤醒、共读和维护；query至多Trigger+4条近期有效消息、2000 Unicode字符，并核对原消息/冻结来源，排除记忆包装、工具/附件及隐藏事件。
- 保存关键词/向量/融合数量、重合数量、耗时、可靠输入usage和状态，不向日志/公开DTO输出query、正文或向量。shadow的RRF、`.35`cosine阈值仅作初始实验，**不是已验证的真实召回质量**。

### 数据与API

新增迁移 `0037_memory_vector_shadow.sql`，六张核心表：功能模型、伙伴检索设置、索引元数据、失效队列、用量/并发租约、影子运行记录。核心迁移完全不依赖扩展。`schema/index.ts`与迁移校验器同步到38项、80张核心表。

可选派生值表由 `ops/memory-vector/provision.sql` 明确执行：先独立安装/批准pgvector再provision；**应用不自动安装扩展或提权**。0037先创建并禁用触发器；`grant-application.sql`在同一事务中完成应用角色授权、派生索引失效和触发器激活，激活前向量能力不可用，避免“迁移管理员可用而应用42501”。角色权限不满足则vector_available=false。

所有管理接口有现有设备登录与单主账号归属验证、agent有效性验证，私密响应 `private, no-store`：

- GET `/api/v1/function-models/memory`；PUT `/.../memory/:purpose`（embedding/inspector，CAS）；POST `/.../memory/verify`（明确确认）。
- GET/PUT `/api/v1/agents/:agentId/memory-retrieval`（CAS、独立授权、off/shadow、限额）。
- POST `/.../memory-retrieval/reindex`（cursor）；DELETE `/.../memory-retrieval/index`（须先off，只清派生资料）。

不新增模型工具或修改原17记忆/社交工具，不修改原ALWAYS/RECALL模板、去重和Session协调器。`server/app.ts`仅接线管理、独立worker和不阻塞聊天完成的入队钩子。

### UI与视觉复用

复用既有paper-fold/choice手风琴、原输入框、primary按钮、PencilSwitch、paper/ink变量。信息优先级：选择模型→验证能力→伙伴授权及shadow状态；高级限额折叠。没有新增图标/字体库。

- 设置→功能模型：保留工具搜索/STT，新增「记忆Embedding模型」「记忆整理员模型」。
- 伙伴→记忆：原星空/天空/海洋/湖泊保留，新增「记忆设置」；可设置off/shadow、三种独立外发同意、限额、查看就绪/失败状态、分页建索引和仅清理向量。
- 保存冲突/失败会读取并恢复服务器确认值；新表单隔离旧全局开关自动保存事件，未提交时明确“尚未保存”；无向量库、未配置、未验证、撤销、离线均准确反馈。
- active混合召回、待办、关系、夜间任务、湖泊换皮尚未实现，不提前放假开关。三种同意明确目的/对象/可撤销和费用限制。

## 验证结果与真实性

以下是本地隔离环境结果；CI以PR检查链接为准。

| 检查 | 真实结果 |
| --- | --- |
| TypeScript、Lint、build、build:scripts | 通过 |
| 新单元专项 | 6通过（协议/非法响应/隐私错误/取消/边界/RRF） |
| 新真实数据库专项 | 11通过（同意/CAS/触发器/向量/并发/租约/回填/影子/角色权限） |
| 既有记忆完整性 | 18通过，固定卡/clear/append_epoch/用户观点/历史保护保留 |
| 既有recall去重、Session coordinator | 11+5通过 |
| 既有Claude原生去重、唤醒去重数据库闭环 | 各1通过；mock Worker，不是实际Claude订阅运行 |
| 38项迁移/重复执行/历史升级 | 空库、0010、v0.1、0012升级和哨兵保留通过；无pgvector的核心迁移路径通过 |
| pgvector | 真实隔离PG16 + pgvector0.6.0，独立临时运行目录，精确查询真实SQL；CI使用pgvector PG16服务，不安装到宿主/生产 |
| 有效应用角色 | 独立非superuser角色实际连接读写新状态；缺INSERT权限判定不可用，CREATE EXTENSION被拒 |
| 实际恢复与兼容回退 | 虚构库pg_dump→另一隔离库pg_restore，记忆指纹一致；off后原CAS写入、再升级保留新version；未还原任何生产备份 |
| 真浏览器 | 15项通过：真实API/鉴权/数据库、独立授权、CAS恢复、离线、360/390/430/1024无溢出 |
| 真实Provider/私人记忆外发/真机/Android APK | **没有执行**；所有Embedding均mock，未使用生产数据或密钥 |

首次CI因浅克隆缺少v0.1来源Tag而失败，已改为fetch-depth:0，不删来源校验。早期验证发现过测试fixture的master-key编码错误及浏览器入口选择器与真实页面不符，均已修正；没有通过删断言掩盖失败。截图中的内容都是虚构，模型名为fictional-embedding。

## 已知限制与后续风险

1. 影子是在Generation完成后评估，不是阶段3的事务前预取/事务内重验，也**不会向模型注入向量结果**；阶段3仍需单独评审实施。
2. 本期Embedding投影单条防滥用限额8192估算Token；并非宣称模型窗口。更长文本明确失败，不静默截断/假称已完整向量化；未来分块策略应另审。
3. 自动重试采取更保守的0次；网络/出站未知任务保留failed/uncertain供人工确认，避免重复付费；未出站queued任务可恢复。每日额度是估算Token/请求数，不承诺精确货币上限。
4. 多实例每agent由用量行/并发租约限流；已发送第三方的内容无法撤回；配置在新请求发送前及写回前重验。当前不跨进程瞬时中断已发送请求。
5. 不自动批量回填既有私人记忆；须显式选择模型、验证、对应伙伴授权并按批建立。模型选择变化需重新授权，不能偷换供应商。
6. 索引权限DDL与实际生产角色**本轮未核查/修改**，上线前仍需独立批准、生产空闲检查、备份/实际恢复、权限和兼容回退演练。
7. 复审的活跃待办≤10/日新增≤10、>850软阈值日常关联、星点/湖泊改版属于阶段4–5，本阶段没有实现或宣称已完成。
8. Android共用修改后的真实静态资源代码，但本轮未构建新APK、未改签名、未真机验收；当前已安装APK不会自动更新成本分支UI。

## 可复现验收

```sh
npm ci
npm run typecheck && npm run lint && npm run build && npm run build:scripts
# TEST_DATABASE_URL必须指向全新虚构测试库，先应用标准迁移；详情见ops文档。
npm test -- tests/memory-vector.unit.test.ts tests/memory-vector.db.test.ts
node tests/browser/memory-vector.browser.mjs
node reports/memory-vector-shadow-20261103/restore-rehearsal.mjs
```

在隔离验收页：选择兼容连接和虚构Embedding模型→确认一次mock校验→伙伴记忆设置仅允许索引（query保持关闭）→保存不产生调用→按批建索引→单独允许query后完成虚构普通聊天→查看shadow记录→确认真实生成快照/Session未变→撤销同意后无新调用。off后清理向量，正式记忆/历史仍在。没有生产预览网址或新公网入口；本PR审阅与本地隔离演示为本轮渠道。

## 回退与审批门槛

详见 [运维与回退](../../ops/memory-vector/README.md)。保留新表/授权/失效触发器，关闭worker与shadow；不删除正式数据，不用旧DB覆盖新聊天。原生产前后端、Worker、代理、Cloudflare、Xray及Android签名保持不变。下一阶段与任何合并/生产迁移/启用/部署均等用户再次确认。

虚构资料真实浏览器截图：[功能模型](screenshots/models-390.png) · [记忆设置](screenshots/settings-390.png)。截图不能代替手机实测或真实Provider验收。
