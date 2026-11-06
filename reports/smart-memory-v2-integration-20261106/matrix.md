# 累计验收矩阵与复现

状态说明：PASS=本轮实际执行；FAIL=尚未闭环；未验证=没有证据；不适用=本轮边界外。真实数据库是隔离UTF8 PG，不是真实用户资料；所有Runtime/Embedding/Inspector/FCM上游均模拟。

## 环境与同一候选

业务基线 `687ac31790b1344c6735e001848671f0c57ad9ce`；集成夹具和CI补丁见本PR Commits。`src/`/迁移SQL/UI实现/Android业务代码无变化，最终HEAD专项CI必须重新通过。不能把之前阶段报告当成本轮执行结果。

本机：Node24.21.0，PG16.15、UTF8、pgvector0.6.0，Linux x64/4逻辑核（共享资源）；独立精确测试库名与URL均显式设置，memory/chat分库；服务/浏览器脚本只创建自己的本机临时兄弟库，结束清理。CI：PG16/pgvector0.8.2独立容器、虚构账号；不读取Production Environment。

## 结果

| 范围 | 真实执行及证据 | 状态 / 边界 |
| --- | --- | --- |
| 类型/Lint/build/build:scripts | 当前业务源码完整检查；脚本溯源/发布布局验证 | PASS；无跳过类型错误 |
| 阶段1规则 | 17原记忆/社交声明、现有提示词与新增工具权限；固定卡/USER_OPINIONS/CAS/epoch历史专项 | PASS，普通聊天观点既有直接写语义不改；湖泊审批语义另测 |
| 阶段2索引 | memory-vector.unit/db共22项：协议/向量维度/NaN、SSRF配置、401/429/超时、配额/同意撤回、回调CAS、缺扩展、影子不注入、权限 | PASS，mock Embedding；真实质量未测 |
| 阶段3混合召回 | memory-hybrid.db15、recall-dedup20、cc/wakeup去重各1；API/Claude各五轮，>4 ALWAYS、≤4 RECALL/~4000预算、片段续读/版本/Epoch、800ms失败fallback、幂等retry/编辑、new/resume/fork/compact边界 | PASS；真实CLI/网络未测，不把native未知压缩当作实际保留 |
| 阶段4关联 | memory-relations.db17 + integrity18；日常关联/拆并、失败回滚、同/跨伙伴并发CAS、审核转换、索引失效、历史只读/显式恢复 | PASS；不得恢复未审核提案或已删除当前事实 |
| 阶段5体检 | checkup19：IANA/DST/午夜/重启/租约/多worker、配额与积压均≤10、去重/满额续接、有限重试/unknown外发不重试、低权两连接列级拒写、只读tools=[] | PASS；mock Inspector，不创建聊天/Session/湖泊提案、不注入待办 |
| 最后隐私补丁 | todo-privacy6 + todo-runtime2：删除/取代/版本/hash变化均不返旧正文/依据/自由文本，用户明确历史入口；API和Claude实际PrivateToolRuntime/Bridge＋既有唤醒工具闭环、401/no-store | PASS；普通工具授权不变 |
| 新跨阶段串联 | memory-v2-integration.db1：同一伙伴索引、实际受限午夜worker、拆分取代及待办读取/过期、固定卡清空、无隐式外发 | PASS；无真实模型 |
| 累计聊天/API/Claude核心组 | manifest chat组，覆盖Generation/停止/重试/SSE/历史、上下文预算、工具因果、附件、自动轮换、唤醒、Worker协议/Bridge及mock通知 | PASS，29文件310项；evidence/chat-tests.json。新CI仍须匹配当前HEAD，不等于真实订阅验收 |
| 迁移 | verify-migrations：0000–0040共41项、86核心表、空库/重复、v0.1/0010/0012升级、哨兵保留 | PASS；不自动安装vector |
| 权限与恢复 | vector/relation/checkup三个迁移脚本＋新累计restore，真实pg_dump/pg_restore | PASS；详见rollback和restore.json；生产实际角色未知 |
| 真实前端/API/PG | 模型/授权25、关系38、待办37；360/390/430/1024、触摸/键盘/焦点/Esc、稳定点、搜索/密集列表、海洋、湖泊审批、CAS/断网、失效正文屏蔽 | PASS；Chromium触控模拟，非手机/屏幕阅读器 |
| 原聊天与设置前端 | diary/browser、resource-navigation，cache/diagnostics-hooks/preferences | PASS，聊天174检查、资源导航、Web单元3项；evidence/web-tests.json。mock HTTP，不使用真实聊天 |
| Android本地包 | 510资源、本地离线启动/已缓存聊天草稿/恢复、SSE握手/失败、私有待办缓存排除、锁定清UI、通知设置/路由/前台抑制mock | PASS；原生桥mock，不证明真机网络/推送 |
| Android Debug | Java21/SDK36，DevelopmentDebug unit/assemble/lint；JVM16、Node8、Python6，官方apksigner/aapt/SHA | PASS；21项Lint warning、0 error，详见android-debug.json；不是Preview签名或升级测试；JSON为本机687ac31业务基线调试包，最终HEAD CI另构建并在日志验证自己的SHA/签名，不把两份文件哈希混用 |
| 生产只读 | 公开health200/资源SHA、本机3个运行单元元数据及workspace可用空间；CC连接别名缺失 | 部分通过，**入口映射/前端版本差异/DB/角色/备份容量与恢复未验证，阻断发布** |
| 真实模型/外发/手机 | 未调用、未读取真实私人数据 | 未验证，等待独立授权及真机人工验收 |

首组记忆124项全部通过，新增串联1项另通过，加原提示模板2项，共127个不同用例；长聊天单独重测1项不重复计数，`-t`导致另外14项未选中不算skip功能（这些14项在完整组已全部通过）。各文件实际计数见memory-tests.json；CI安全runner统一retry=0，本机首次124组使用仓库默认重试配置但无失败断言，不作为重试为0的证明。

## 关键证据路径

- `evidence/dependencies.json`：PR状态/SHA/祖先关系；只作依赖元数据，不冒充本次CI。
- `evidence/{memory-tests,chat-tests,web-tests}.json`：紧凑实际结果，不提交巨量日志。
- `evidence/{browser-relations,browser-checkup}.json`：真实浏览器检查名称。
- `evidence/performance.json`：每档12样本的分位/EXPLAIN ANALYZE BUFFERS。500/2000/5000轮分别为1000/4000/10000条消息；没有真实上游延迟/费用。
- `evidence/restore.json`：逐表行数与虚构数据哈希、恢复/降级/再升级检查。
- `evidence/android-debug.json`：调试包身份/签名/文件哈希、测试、限制。
- `screenshots/`：四卡、天空三尺寸与桌面、海洋、湖泊、关联/历史、设置、待办/失效详情。均本轮生成、人工目视检查，非复制阶段旧截图。

## 复现命令（只能使用新建的隔离虚构库）

先设置精确`TEST_DATABASE_NAME=yanlan_memory_integration_test`及loopback `TEST_DATABASE_URL`；不要用生产凭据或只改生产连接串里的库名。需要迁移/建兄弟库和临时角色的权限只在本机隔离实例使用。

```sh
npm ci
npm run typecheck && npm run lint && npm run build && npm run build:scripts
DATABASE_URL="$TEST_DATABASE_URL" node dist/scripts/migrate.js
HYBRID_PERF_REPORT=/tmp/performance.json node scripts/test-memory-v2-integration.mjs memory
node scripts/test-memory-v2-integration.mjs chat
DATABASE_URL="$TEST_DATABASE_URL" node dist/scripts/verify-migrations.js
node tests/memory-vector-migration.mjs
node tests/memory-relations-migration.mjs
node tests/memory-checkup-migration.mjs
INTEGRATION_RESTORE_REPORT=/tmp/restore.json node tests/memory-v2-integration-restore.mjs
node tests/browser/memory-vector.browser.mjs
node tests/browser/memory-relations.browser.mjs
node tests/browser/memory-checkup.browser.mjs
node ui/diary/browser.test.mjs
node ui/diary/resource-navigation.test.mjs
node --test ui/diary/cache.test.mjs ui/diary/diagnostics-hooks.test.mjs ui/diary/preferences.test.mjs
npm ci --prefix apps/android-client
npm run sync --prefix apps/android-client
npm test --prefix apps/android-client
# Java21/SDK36；只允许developmentDebug，不使用Preview Environment/正式签名
cd apps/android-client/android
./gradlew :app:testDevelopmentDebugUnitTest :app:assembleDevelopmentDebug :app:lintDevelopmentDebug --no-daemon --max-workers=2
```

浏览器需已有Chromium及系统库；本机使用/tmp隔离浏览器库，未安装/修改VPS全局服务。PG_BIN须指向真实可用客户端（本机16，CI使用同款PG16容器客户端）；完整Git历史/tag用于现有v0.1 fixture溯源，不能删掉溯源断言制造通过。

## 未验证而非假绿

实际生产迁移/角色/vector安装、真实一致性备份恢复、实际发布/回退产物切换；不同物理机灾备；真实Embedding/Inspector/Claude质量与费用；Android实体设备返回/软键盘/系统权限/离线数据库升级/真实FCM；低端手机性能、屏幕阅读器及所有主题/字体缩放组合。详见acceptance与predeploy，这些不是默认允许上线的例外。
