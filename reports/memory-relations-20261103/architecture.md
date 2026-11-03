# 阶段4架构与边界

基线：PR #12 `da662e025f7b4016d458d20e10aa5c983c26a0ac`。只读核对时PR #10→#11→#12仍未合并；新分支 `codex/yanlan-memory-relations-v2` 直接继承完整基线，不从旧dev覆盖。新PR以 #12 分支为base；后续合入顺序须保留上游依赖。

已完整阅读主任务书、UI任务书、PR #10三项补充及PR #12复审，采用仓库Yanlan UI Skill。本阶段不包含体检/待办/梦境。所有资料为虚构，所有库为隔离库，不调用真实Provider、不读取生产记忆或修改正式服务。

## 最小变更

| 现状 | 本阶段适配 |
| --- | --- |
| ManagedMemory 8记忆+9社交工具，独立Schema/CAS/append_epoch/完整历史 | 保留17个名称与用途，增3个记忆关系工具；关联新建复用memory_create可选related_to |
| 无正式关系记录；不存在取代状态 | 一张memory_relation_v2，同伙伴双端复合FK；managed_memory新增默认active的lifecycle_state |
| 普通聊天与CC MCP Bridge共用原注册器 | 仍通过相同Registry/Tool Runtime及冻结声明，不新增Session管理或聊天结构 |
| 自动维护依赖持久maintenance_task_id转湖泊草稿 | 新操作同样经stageNativeWrite→MemoryReviewService；所有来源在审核时重新CAS，用户观点需本人确认 |
| 每条正常记忆独立召回/向量任务 | 关系不自动展开；被取代来源不参与新召回/索引；原冻结历史和当前Session已送达内容不被改写 |
| 星点grid，湖泊3×4抖动 | 共用确定性散点几何；四锚点保留原位，普通星最多12/屏，关系线只画实际授权端点，湖泊只改皮肤和布局 |

## 操作语义

- `memory_link`：same_topic无方向（ID规范排序），continues/revises/split_from从from指向to。核对双端当前version，移除另验relation_version；移除只标removed_at，保留来源、时间、原因与审计。
- `memory_create.related_to`：新建与旧记忆的关系原子成功/回滚；旧来源不修改。模型通过此入口不能绕过memory_link禁用状态。普通旧create不受影响。
- `memory_split`：2–8份用户/AI指定的语义片段，不机械切字。新条目继承原分类，显式retain_sources决定原记录是否保留为有效。四张重要资料禁止结构性取代，只可通过既有编辑工具修改原文或显式link。
- `memory_merge`：2–8条同分类来源，禁止把AI观点/用户观点/事实混合改写；新结果为显式完整正文，retain_sources同上。源正文、有效追加、旧版本与历史永久保留，不自动永久删除。
- 850为Unicode正文+有效追加的软参考；没有新增硬写入上限/自动拆分后台任务。保留现有20000 UTF-16长度验证，长追加原样保存依然合法。
- 所有来源按ID加锁，版本不符拒绝。最外层agent锁串行关系写入，原有记忆CAS继续保护同时编辑。operation_key及请求hash在现有memory_mutation_v03记录并唯一约束；相同请求重试返回原结果，不重复创建，重用key换请求拒绝。
- 工具结果只返回新ID/标题/版本和关系ID，不一次回传全部历史正文。memory_get新增最多20条邻居标题/ID/关系元数据，无正文自动展开，不增加新的外部检索调用。
- 审核中的拆分/合并不是原地改写观点：旧观点原文不变，以新条目和来源关系追溯；真正原地观点变化继续使用原memory_change_opinion及其理由/修订历史规则。普通聊天USER_OPINIONS直接写入的既有授权不变，后台提案仍要求用户确认。

## 取代与召回/回退

lifecycle_state='superseded'仅改变当前有效集合；不改read_policy、不清append_epoch、不删除正文/追加/历史。不追溯篡改已冻结Generation、Epoch或原生Session。关键词、ALWAYS读取、向量投影/查询/回填显式排除它；索引失效触发器使旧派生向量stale并取消旧队列，新条目仅在原索引同意有效时排队。历史页仍能读取/恢复被取代来源，恢复产生新版本并重建有效追加epoch。

迁移0039是兼容增量结构，但**旧二进制不理解取代语义，不能直接回退到da662e0然后宣称安全**。兼容降级需保留本轮lifecycle过滤/恢复/DTO代码，只关闭新增模型工具（memory_link/split/merge及create.related_to入口）和关联编辑UI；不drop新增列/表、不重置状态、更不恢复旧生产备份覆盖新数据。此阶段没有部署或实际开启生产功能。正式发布前另准备/批准兼容降级产物与空闲切换计划。

## UI决策

复用paper/ink、原memory-card、湖泊modal、memory-search和固定四卡。区域标题/搜索/新增/原历史入口保留；普通星点独立420px画布，按agent+zone+ID+版本种子生成，有限24候选避碰。固定视口、同一数据和页反复打开坐标不变；增删仅可能影响该页有限避碰/分页成员，不全局随机洗牌。列表替代视图和搜索可定位后页记录；API原管理列表仍最多500条（本阶段未重写分页协议）。关系总列表最多500，单条memory_get邻居最多20，关系不会批量注入上下文。

极淡SVG线pointer-events:none；选择高亮直连关系；跨域邻居在详情可跳转。触摸命中48px，键盘/可见焦点/Esc/关闭回焦点沿用原面板。湖泊移除椭圆轮廓，保留四色/形状、来源、预览、编辑、刷新基准、确认、CAS、approve/reject接口。关联提案用标题/正文/原因表单，不要求用户编辑JSON。

## 安全注意

新关系表只存私人元数据，非公开静态资源。路由沿用主账号会话校验与no-store；外伙伴ID不可作读写端点；底层复合FK再约束同伙伴。拆分、合并、链接和关联创建的后台能力只来自持久Generation授权，模型参数不能自称维护任务。编辑提案不得换实体、操作或来源ID，手工填写新版本也不能绕过已冻结基准。

新表权限独立通过ops/memory-relations/grant-application.sql显式授权运行角色；迁移不向PUBLIC授权，不碰旧触发器激活状态。数据库/迁移/恢复/权限/模拟API及CC Bridge和手机视口验证结果见最终验收报告。
