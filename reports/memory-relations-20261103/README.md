# 智能记忆 v2 · 阶段4验收报告

本阶段已实现关联记忆、原子拆分/合并、稳定星空/天空及湖泊视觉适配。**仅开发/隔离验收，未合并、未部署、未迁移生产库、未调用真实付费模型或外发私人记忆。** 不包含午夜体检、待办或梦境。

## 基线与实现

以通过复审的PR #12 `da662e025f7b4016d458d20e10aa5c983c26a0ac`建立独立分支 `codex/yanlan-memory-relations-v2`。核对dev完全在基线祖先中，无dev独有提交；本PR接续 #10→#11→#12，base为 #12 的功能分支，未机械覆盖/合并旧dev。

详细决定见[架构与权限说明](architecture.md)。主要改动：

- 新增 `memory_link` / `memory_split` / `memory_merge`；保留原17个工具名称与用途，每份Schema独立、additionalProperties:false。`memory_create`可通过related_to在一次事务内新建关联。850字符仅软参考，不强制拆分、不改普通追加上限。
- 关联含同主题、后续发展、认知修正、拆分来源及可选组/顺序。来源版本、原因、工具/用户来源、时间持久化；同伙伴双端FK。memory_get返回有界邻居元数据，不带着整个关联组自动召回。
- 拆分/合并显式决定来源继续有效或标记superseded；原文、有效追加、修订与审计完整保留，旧来源从新关键词/向量召回排除。四张固定资料不可结构性取代，仍用原工具编辑正文；可显式关联。
- 后台写入继续凭持久maintenance_task_id接入原MemoryReviewService：先草稿→任务成功后可见→用户逐条审核后正式应用。审批重验全部来源，提案编辑不能换实体/操作/来源ID，手填版本不能越过冻结基准；USER_OPINIONS仍需本人确认。普通聊天的既有直接写入语义不变。
- 星空四卡保留原位置，普通星与天空按伙伴/区域/ID/布局版本确定性散布、有限避碰、每屏12点、可访问列表与搜索。只连接真实授权关系；跨域邻居可从详情进入。触摸48px、键盘/焦点/Esc、减少动画和视口变化重排支持。
- 湖泊复用纸张/星点/轻微水波，去掉椭圆轮廓；筛选改成现有纸页手风琴。原四色/形状、来源、原文/建议、编辑、基准刷新、用户观点确认、批准/拒绝与失败保留全部继续工作。海洋人物与事件未替换。
- Spark在记忆交互面上临时避让，退出恢复，不改其开关。关联表单网络失败重试保留同一operation_key，防已提交但回执丢失后重复创建。
- 新共用几何脚本已加入真实前端资源清单与Android本地打包映射；没有更换两套界面或触发APK构建。

## 文件与数据结构

| 文件 | 作用 |
| --- | --- |
| src/managed-memory/relations.ts | 同伙伴关系、来源锁/CAS、原子新建/拆分/合并、去重与审计 |
| src/managed-memory/{service,declarations,routes}.ts | 原生工具与管理API、邻居元数据、有效状态/历史恢复 |
| src/rotation/{native-review,review,social-review}.ts | 维护写入审核转换；所有来源版本与用户观点保护 |
| src/memory-retrieval/{projection,hybrid,service}.ts | 仅补生命周期过滤；不改RRF、片段去重、预检、查询授权或Session管理 |
| drizzle/0039_memory_relations.sql、schema、迁移校验脚本 | 新关系表/状态、约束与索引、失效函数的状态条件 |
| ops/memory-relations、原vector授权脚本 | 新表最小权限与后续兼容降级准备 |
| ui/memory-{scene,layout}.js、diary/{memory.css,rotation.js,rotation.css} | 真实星图、关联管理/详情、湖泊视觉与交互 |
| diary/serve.mjs、Android bundle-assets、v6.html | 资源依赖映射（不构建/发布APK） |
| 专项DB/Provider/CC Bridge/浏览器测试与独立CI | 虚构数据闭环、权限、迁移/恢复和截图 |

新增管理读取 `GET /api/v1/agents/:agentId/memory-relations`；写入沿用 `POST .../memories/:action`。需现有会话、主账号归属、活跃伙伴及no-store。模型仍走统一Registry与MCP Bridge，不直连文件系统或新增原生Claude权限。

0039新增一张 `memory_relation_v2` 及默认active的 `managed_memory.lifecycle_state`，其余版本/CAS/append_epoch/Generation/Epoch数据不重写。完整字段、约束、显式应用角色授权和安全降级见[运维说明](../../ops/memory-relations/README.md)。不向PUBLIC授予读取权；不能回退到不识别取代状态的旧后端。兼容安全后端可配阶段3静态前端并关闭三种新工具/关联创建，所有新数据保留；正式回退构建产物仍待未来发布授权后冻结演练。

## 测试结果

本机初次相关组合：8文件107项全部通过、retry=0；另有布局测试1项（4档宽度×30组种子、反向输入顺序与像素命中距离）。其后新增邻居版本断言等最末提交由专属CI再跑，**最终SHA与CI结果以本PR说明为准，不使用 #12旧绿灯**。

- TypeScript、Lint、build、build:scripts通过。
- 新增14项真实PG测试：直接关联创建、>850 Unicode追加保留、整组原子回滚、来源完整历史/恢复、并发CAS、固定卡保护、观点归属/理由、跨伙伴拒绝、关系对称/软解除、提案编辑/审批冲突、普通工具Registry、实际非owner角色读写、索引失效/同意受控队列。
- 普通API实际维护工具闭环：memory_split只入草稿，任务完成发布待审，用户批准才创建新记忆/关系；原34项自动轮换回归通过。
- Claude模拟Worker经真实PrivateToolRuntime/MCP Bridge调用memory_link，正式固定资料和关系不变，落一份独立待审核提案；new/fork/rebuild、主Session绑定不污染和后续resume，3模式均通过。不宣称真实Claude订阅验收。
- 普通API与Claude各五轮混合召回、版本/片段去重、Epoch、编辑/重试、权限、超时降级和长聊天预检继续通过；本阶段不改主聊天结构。
- `verify-migrations`：40项迁移、81表及关键约束，空库/重复、v0.1、0010/0012升级与哨兵保留通过。
- 真实pre0039→0039→重复migrate→虚构数据pg_dump→另一库pg_restore；来源、追加、关系、operation_key幂等恢复、兼容读、降级期间新写入、再升级保留通过。
- 原向量权限演练6项通过，包括GRANT前旧写入、失败激活回滚、并发等待原子激活、重入及兼容写入；新关系表另实测非owner应用角色获最小授权后真实创建关系。
- [浏览器28项检查](browser-checks.json)通过：真实登录/API/PG、100+条分屏、稳定坐标/固定锚点、真实线、触摸/键盘/回焦点、关联新建/拆分/合并、已提交丢回执后的幂等重试、跨页搜索、海洋、湖泊编辑/批准/拒绝/CAS、401与0外发。原四固定卡编辑/三次正文历史与普通追加浏览器回归另通过。

调试中曾发现并修复：旧社交查询误用lifecycle列、审核实体校验、避碰混用百分比/像素、悬浮Spark遮挡；旧测试的17工具/单个summary选择器和新资产依赖已按真实新合同更新。没有删除功能或以跳过用例制造成功。浏览器缺运行库时使用/tmp隔离浏览器及已有库，不修改系统或VPS配置。

## 截图与手机验收

截图使用Chromium移动触控视口，**不是Android真机验收**：

- [星空四卡390px](screenshots/stars-390.png)
- [天空360px](screenshots/sky-360.png)、[390px](screenshots/sky-390.png)、[430px](screenshots/sky-430.png)、[1024px](screenshots/sky-1024.png)
- [关联详情390px](screenshots/relation-detail-390.png)
- [海洋390px](screenshots/sea-390.png)
- [湖泊审核390px](screenshots/lake-390.png)

未来获准在隔离环境手机验收时：

1. 进入伙伴记忆星空/天空，刷新、来回进入与切页；四卡位置不变、相同视口星点不洗牌。列表可替代点星，搜索能找到后页记录。
2. 打开虚构记忆→关联记忆，新建关联/建立关系；只为真实关系画淡线，选中高亮；详情显示类型、标题、原因与日期，可进入跨域邻居。
3. 将虚构记忆拆分成两份或合并同分类两条，选择保留来源或转为历史；历史入口仍能查看和恢复原文/追加，不能覆盖并发新版本。固定卡只可原文编辑/显式关联。
4. 在模拟后台维护中产生结构提案；未审核不进入正式召回。湖泊编辑、刷新基准、通过、拒绝；故意用隔离并发改动制造CAS冲突，星点应保留，用户观点必须本人确认。
5. 手机横竖屏、字体放大、减少动画、键盘及返回/Esc检查；未经真实Provider授权不要发送私人记忆测试。

## 限制与待审批

- 只完成阶段4；体检/待办/梦境未实现，不提前放假入口。
- 关系查询不主动扩展召回；单条模型get最多20邻居元数据，管理关系最多500；原管理记忆列表最多500，暂不重写大型图谱分页API。
- 小规模有界伪随机避碰，不是无限点全局布局；新增/删除可能影响当前页的少量避碰和分批成员，刷新相同数据稳定，不保证所有数据变更下每一颗绝对像素永远不动。
- 固定资料不支持结构性替代；普通观点原地修正继续原工具。跨分类合并拒绝，避免事实/观点/用户归属混合。
- 已冻结历史/原生Session中的旧参考不追溯抹除；superseded只影响后续当前读取/召回，历史保持真实。
- 真实Embedding质量、真实Claude/API付费模型、Android真机/屏幕阅读器和生产负载尚未验收；不把mock或截图称为真实模型成功。
- 没有生产部署、生产备份/迁移、服务重启或回退产物切换，也不更换Claude版本/代理/签名。后续均需用户明确批准。
