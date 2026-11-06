# 智能记忆 v2：五阶段整合验收

2026-11-06。本轮只交付独立验收分支及Draft PR，**不合并、不部署、不修改生产数据库/服务，不调用真实付费模型，不外发私人记忆**。

依据：[PR #15完整任务书](https://github.com/maocomet/yanlan/blob/e39efcfc98936e336173f2b9485a0dabbda920f5/docs/tasks/yanlan-smart-memory-v2-integration-20261106.md)、主任务书、UI任务书、三项复审补充与阶段1–5报告。UI依仓库Yanlan UI Skill验收，没有重新设计页面。

## 结论分层

| 判定 | 本轮结论 |
| --- | --- |
| 五阶段设计/代码复审 | 用户已指定PR #14最终复审版本为基线；GitHub PR仍OPEN，不能把复审通过等同合并/上线批准 |
| 累计隔离集成 | 结果、命令及边界见[矩阵](matrix.md)，没有借旧PR绿灯；当前HEAD专项CI在本PR Checks中核对 |
| 生产发布准备 | **禁止直接发布 / 需补验**：CC的SSH别名缺失；补查本机三个服务元数据均active，但入口映射、前端工作目录与公开资源版本差异、生产schema/角色/扩展/备份空间/真实备份与兼容产物尚未核实；真实模型与真机未验收 |
| 生产上线 | **未执行**；仍需用户另外批准 |

## 依赖与可信基线

| PR | head SHA | base | 最新查询状态 / 继承 |
| --- | --- | --- | --- |
| #10 架构 | b67fceae141358ef02a6e17a6976c551baad6d82 | dev | OPEN / 候选祖先 |
| #11 向量与shadow | 1fe8f8c24132b0ec753b4f3ab2c06a779a438bc2 | #10分支 | OPEN / 候选祖先 |
| #12 混合召回 | da662e025f7b4016d458d20e10aa5c983c26a0ac | #11分支 | OPEN / 候选祖先 |
| #13 关联与星空 | 215d8a4da97140095dc09e82d375f1357423f6ef | #12分支 | OPEN / 候选祖先 |
| #14 体检与待办隐私补丁 | 687ac31790b1344c6735e001848671f0c57ad9ce | #13分支 | OPEN / 本轮业务代码基线 |
| #15 验收任务书 | e39efcfc98936e336173f2b9485a0dabbda920f5 | #14分支 | Draft / 只有任务书，未混入业务代码 |

候选分支 `codex/yanlan-memory-v2-integration-20261106` 从#14拉出，验收PR base也选#14分支，便于只审本轮集成证据与夹具修正。开工 `dev=a383eb90c04e9c4286444cdd675a8be01ed5f742`；`dev...687ac31=0/25`，没有dev独有提交被丢失。完整SHA/Checks元数据见[evidence/dependencies.json](evidence/dependencies.json)。不合并#10–#15或修改任何原分支。

并行 `codex/yanlan-perf-phase1` 有独有 `82e4747`、`cd6a7f3`、`dd091b7`，涉及聊天分页/绘制批处理/伙伴加载及文档共9文件；与#14最终待办隐私补丁分叉。本轮**不擅自混入未整合性能分支**。未来正式候选必须再核对其审批/生产状态，不能把本分支说成已包含全部并行工作。

本轮业务 `src/`、`drizzle/`、UI实现、Android/Kotlin及依赖锁均未改变。`3533874`增加累计验收，`42ab5b3`修正CI与旧浏览器夹具，`3670de5`固定恢复客户端与隔离PG16的主版本一致；最终文档提交和当前HEAD由PR Commits/Checks精确追踪，最终HEAD必须跑自己的专项流水线，不能拿这两个早期SHA的绿灯替代。

## 实际修改范围

- `tests/memory-v2-integration.db.test.ts`：同一虚构伙伴的真实PG索引→受限角色午夜执行→待办→拆分取代→索引失效→原生待办工具隐藏旧正文→显式过期→固定卡clear旧追加隔离。断言体检没有正式记忆写入/聊天Generation/Claude绑定及隐式外发。
- `tests/memory-v2-integration-restore.mjs`：从0036累计升级、同一跨阶段数据集dump/restore、逐表哈希/FK/四卡/版本/有效追加/历史/关系/待办/审计核对、兼容功能off后CAS新写及再升级。
- `tests/memory-v2-integration-suites.json`及安全runner：明确列出memory/chat两组累计回归，只接受显式loopback测试库，拒绝生产配置/SSH凭据fallback；CI所有测试retry=0。
- 旧vector/relation迁移及浏览器夹具显式UTF8（template0），不继承宿主默认SQL_ASCII；没有新增SQL迁移。
- `ui/diary/browser.test.mjs`只改测试：补现有`memory-relations`空结果夹具，精确选择“记录与历史”，匹配新的明确恢复按钮文字；不改界面或放松CAS。
- `.github/workflows/memory-v2-integration.yml`：新候选专用memory/chat/recovery+UI/Android Debug检查；无部署、生产Secrets、Preview Environment、正式签名、APK分发或产物清理。
- 本目录：完整矩阵、最小证据、手机尺寸截图、上线草案和兼容回退闸门。

## 问题及修复记录

新增夹具调试时出现过：对普通记忆调用clear（当前只允许重要资料）、使用URL策略拒绝的`.invalid`、误以为保存配置自动回填索引、把列表元数据当作详情读取。均按现有真实合同修正测试：固定卡模拟**已有**旧追加、显式回填、mock官方协议输入、详情按需读取。没有为测试放宽业务规则。

旧全聊天浏览器测试此前未随关联功能更新，缺接口夹具并产生两个summary选择歧义，现已按当前UI/API修正。首轮新CI失败于浅克隆缺溯源tag、假定PG16客户端固定目录、Android action默认旧tools包。已改完整历史、runner客户端路径和现有项目同款platform-tools设置；第二轮恢复还暴露了宿主新pg_dump生成PG16不支持的transaction_timeout：改为使用同款PG16容器客户端读写临时虚构dump，保留原错误检查、不删恢复语句制造绿灯。失败记录保留在Actions，不隐藏或用它当通过证据。

## 风险与交付边界

1. 本机PG16.15/pgvector0.6.0，Node24.21.0、Linux x64、4逻辑核共享环境；CI使用PG16/pgvector0.8.2。两者都需以当前HEAD结果核对，不拿本机扩展可用性推断生产。
2. 真实Embedding相关性/费用/隐私策略、真实Inspector质量、真实Claude CLI压缩与订阅、低端手机/屏幕阅读器、Android真机和FCM投递均未验证。模拟上游正确不代表这些已通过。
3. 500/2000/5000轮本机各12样本预检p95约453/314/501ms，含EXPLAIN；是mock Embedding下的本地预取，不是完整生成时延或生产SLA。历史指纹仍O(n)，共享负载下不可与旧报告直接作性能改善对比。
4. 恢复验证为同机不同隔离库；生产真实备份/权限/回退产物仍是硬关口。数据恢复用no-owner/no-privileges，实际生产角色必须另外验证。
5. 没有生成新的正式签名/Preview包，没有升级手机；本机调试包记录687ac31业务基线，最终HEAD在CI重新构建并核对身份/哈希；调试包不代表可覆盖Preview，既有签名和渠道保持不变。

接下来交小喵复审本Draft PR及[发布前清单](predeploy.md)，先补只读生产证据与明确批准，再考虑生产备份、迁移、关闭默认外发的灰度准备。本轮到PR为止。
