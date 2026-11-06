# 智能记忆 v2 阶段5交付报告

施工日期：2026-11-03～04；仅独立开发分支，未合并、未部署、未访问正式数据库、未调用真实模型。前序基线 PR #13 `215d8a4da97140095dc09e82d375f1357423f6ef`；链路 #10→#11→#12→#13→本阶段。没有从落后dev覆盖代码。

## 已实现

- 午夜记忆体检：伙伴独立IANA时区，默认关闭；30秒后端轮询，按当地00:00后领取唯一每日任务，停机只补最近日期。久远>14天最多5条；正文+当前有效append超过850 Unicode字符最多5条；相同来源合并多类型。最久未成功检查优先，日期种子打散同优先级。
- 疑似矛盾/重复：有界关键词、真实关系及已有就绪向量候选（20种子、最多40局部边、至多2配对），复用阶段2索引、内容哈希、当前版本/append epoch校验；不为体检发送Embedding请求。可选向量SQL在savepoint内，格式/权限失败不会使外层只读快照中断。
- 整理员：复用既有功能模型与inspector独立外发授权，普通API独立Runtime、tools=[]，不创建Conversation/Generation/Claude Session/Fork。原文是低信任数据；只接收中立问题+真实配对/版本/连续摘录的闭合JSON，拒绝处理建议字段、假ID/摘录及明确输出耗尽。片段截断明确记partial，不冒充全量检查，也不将其标为已全文复核。
- 持久待办：当日新增≤10、pending+deferred≤10，同伙伴事务锁与唯一索引共同约束；已解决同版本问题不重复建单，同活跃问题刷新审计。积压满暂停，保留游标；语义结果保存后可恢复，不重新付费；跨日保留partial并公平重选。未知外发不重试，明确未外发失败最多3次退避。
- 三工具：`list_memory_todos`、`get_memory_todo`、`resolve_memory_todo`，接真实Registry、工具箱、普通API、Claude P MCP Bridge和已有定时唤醒。默认不注入待办、不提醒AI、不产生新后台聊天。逐伙伴授权、当前来源版本、CAS、幂等和历史审计均保留。
- 处理语义：kept=保留原样，deferred=暂缓仍占积压，handled必须有对应真实受权内容/有效追加/生命周期变更审计；标题/关键词等元数据变化不能假完成；expired须依据已经失效。所有处理只改待办，不直接写正式记忆。
- UI：伙伴→记忆保留原四域，新增待办入口；记忆设置追加纸页体检折叠，时区键入、高级检查/费用配额、真实执行器状态、最近运行记录及整理员配置入口。稳定ID星点、类型/状态手风琴、列表替代、版本/证据/来源跳转、触屏/键盘/焦点/Android返回/减少动画均可操作。
- Web/Android共用新资源；新私有接口不进入Android响应缓存；锁定/账号切换清理待办弹层及临时状态。未构建APK、未触发Android CI、未修改签名。

## 文件与数据

新增模块 `src/memory-checkup/{types,sources,inspector,service,worker,tools,routes}.ts`，最小接入 `src/server/{app,start}.ts`、config、MemoryRetrieval功能状态。新增 `drizzle/0040_memory_checkup_todos.sql` 及对应Drizzle schema/journal/迁移验证基准（0000–0040，86表）。

五张表：`memory_check_config_v2`、`memory_check_run_v2`、`memory_check_item_v2`、`memory_todo_v2`、`memory_todo_event_v2`。原正式记忆、历史、关联、湖泊、聊天、Epoch及Session结构不改；不在旧表增加触发器。事件只INSERT，不删历史。

UI主文件 `ui/diary/memory-checks.js`、memory.css，接入live/resources/serve及既有共享页面注册；`ui/memory-scene.js`仅新增按明确ID打开现有卡片。Android仅资源清单、缓存排除与锁定清理适配。

## 测试与证据

运行环境：Node 24、PostgreSQL 16 UTF8隔离库、真实pgvector、虚构账号/记忆、模拟Provider/Worker。正式进程/网络配置/凭据没有改动。

- TypeScript、ESLint、后端构建、脚本构建：通过。
- 本阶段数据库/Runtime专项：最终结果见本PR同HEAD CI。包含午夜/DST、Unicode与append epoch、配额并发、去重/CAS、真实低权角色拒绝写正式表（包括列级授权）、租约/重启、同意撤销、三次有限重试、片段覆盖、真实向量候选及坏维度savepoint回退。
- API与Claude P真实业务编排+mock上游：普通聊天和已有唤醒均完成三工具调用；持久化真实tool_call，正式记忆版本不变，Claude new→resume，不新建内部会话。
- 原有相关回归：75项（memory-integrity 18、relations 17、vector 16、CC去重1、工具声明2、普通去重20、layout1）通过；hybrid 15项另批通过，覆盖API/Claude五轮、Epoch、部分片段去重、500/2000/5000轮预检。
- 真实浏览器：新增待办22项、原四域/关联/湖泊38项通过，360/390/430/1024布局及截图。修复实际触屏问题：全局button:active覆盖星点定位transform，按下移位导致点击落空；现已局部覆盖。
- Android本地缓存策略4项通过；不是APK构建或真机验收。
- 迁移：标准空库、旧0010/v0.1/0012升级及重复执行通过；新增脚本实际0039→0040、旧角色兼容、pg_dump/pg_restore、关闭执行后新CAS写入及再次升级通过。恢复库只含虚构资料。

一次合并运行本地回归命令在hybrid 15项通过后被运行环境终止（exit143），没有当作整套通过；随后拆成必要批次完成，CI另对当前提交完整重跑。不使用前序PR旧绿灯。

截图见 `screenshots/`，交互记录 `browser-checks.json`。本阶段无真实付费调用；模拟测试不是实际模型输出质量、真实Claude订阅或手机实机通过。

## 安全与已知限制

1. 本PR不授权上线。执行器另需独立低权reader/worker数据库连接；没有配置时不运行，UI明确提示。必须UTF8，避免SQL_ASCII把中文/emoji按字节计算。新角色授权方案见 `ops/memory-checkup/`，防止只给迁移管理员授权再次造成42501。
2. 本地客观检查不是事实错误判断；语义候选是有界启发式，不能保证找出所有冲突。超长内容只检查已标记片段，不宣称全文；不自动分段、多轮付费或扩建工作流。
3. JSON/摘录/关键词规则能拒绝明确建议和无效引用，无法数学保证模型所有自然语言都绝不含隐含建议；数据库权限与无工具Runtime保证其不能真正修改记忆。
4. 待办处理不判断修改是否“正确”，仅验证对应来源变化与审计。对矛盾结论仍由AI/用户按原权限决定；保留原样是合法结果。
5. 暂缓不会自动视为完成，仍占积压；不会到期主动提醒AI。离线时该私有页面显示错误，不承诺将完整证据永久缓存。屏幕阅读器、真实Android软键盘/生命周期、真实Provider输出质量尚需人工验收。
6. 普通工具声明增加三项可能按现有配置哈希规则造成一次正常Claude配置旋转；待办内容变化本身不注入提示词、不旋转Session。正常聊天和已有定时唤醒已mock回归，真实订阅未调用。

## 迁移及回退

只有将来经明确批准：先备份并隔离恢复，再管理员增量迁移，显式授予真实应用角色新表权限及专用角色最小权限，配置连接，最后逐伙伴授权/开启。不得把普通业务owner连接充当体检reader/worker。

回退采用兼容关闭：停执行器与新外发、保留五表/全部新待办和事件，继续用保留阶段4 superseded、append epoch、CAS保护的代码读取；不删除迁移表列、不恢复旧备份覆盖新增真实资料。当前未做生产迁移，不存在本轮生产回滚操作。详细可执行准备见ops说明，手机步骤见 `acceptance.md`。

## 2026-11-06 Review补修

Review `5765361865` 指出的失效来源正文/旧证据旁路已按同一PR修复，详情见 [review-followup.md](review-followup.md)。新增详情DTO过滤、失效来源处理状态门禁及显式用户历史入口；无数据库迁移、生产部署或付费调用。本次HEAD测试和截图记录见补修报告及PR当前CI，原111项/60项为首轮基线记录。
