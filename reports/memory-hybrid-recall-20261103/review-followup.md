# PR #12 复审补充：片段送达与长聊天预检

本轮依据 Review `5755145977`、行内批注 `4456960578` / `4456960583`，以已审查的 `cea5601681eb2c6b09cd48360f7ef28c14cf804b` 为基线。仍提交同一个 PR，不合并、不部署、不调用真实付费模型，不读取真实用户记忆。本轮不开发阶段4，不修改UI、Android、Session规划或记忆审核。

## 1. 部分送达：根因、修复与边界

原 `selectRecall` 正确保存部分正文的实际hash，但覆盖判断拿下一轮全文hash与它比较，导致相同前缀再注入。

最小修复：

- `FrozenMemoryItem.fragment` 保存候选完整投影hash及 Unicode code point `[start,end)`；`contentHash` 仍是实际送达片段的hash，**不是**把片段标成全文。provenance同时标明范围，范围包装也计入4000预算。
- `deliveredRecallEntries` 仍要求 completed Generation、完整规范条目确实在最终 `renderedReference` 中出现。只得到范围元数据而正文被最终预算裁掉，不算送达。
- 下一轮只采纳当前有效历史或已验证原生Session的证据：同ID/版本、原始投影与实际片段hash均验证后，合并覆盖区间，选择最早未送达区间；预算可再次截短它。断续区间的缺口仍可读，全部覆盖才整条去重。
- 真正fit挤掉历史来源时，单调移除该来源证据、重新选片段，防止因最初fit保留它就永久跳过；循环不反复振荡。
- 原生Session证据索引把片段范围也计入键，内容相同但位置不同的重复文本不会互相覆盖记录。复用原 new/resume/fork/replay/compaction/Epoch 逻辑。
- 旧快照正文还在时，可从已保存的实际正文长度和hash验证其旧前缀。若旧原生replay只剩hash且没有范围/长度，则不臆造全文覆盖，允许保守重新提供；新生成记录具备完整范围。
- 版本改变、来源未进入新Epoch、原生压缩证据失效或实际历史被裁剪，均允许重新召回。没有永久seen-ID表，不改变记忆正文和版本历史。

自动验证包括：API历史与native evidence两种三轮推进、Unicode不拆代理对、4000/小预算、不同版本、Epoch/压缩证据移除、真实fit来源被挤掉、旧部分快照兼容、非前缀缺口、伪hash拒绝、分片完整覆盖后去重；另有真实PG JSON快照 → HistoryBuilder → ContextAssembler → 下一片段的完整回放测试。

人工复审：在mock环境建立一条长RECALL，用小的测试预算先提供前缀；第二、三轮核对私有冻结范围连续而不重叠。移出来源的Epoch后允许从首片段重新提供。不要只凭标题再次出现认定重复：标题相同但范围不同是未送达内容。

## 2. 500 / 2000 / 5000轮预检性能

真实本机隔离PG16＋pgvector 0.6.0，Unix socket，全部虚构资料。每档独立Conversation含对应数量的 Generation、2倍用户/助手消息、完整input/output links和有效版本选择；每档12次正常active预检，Embedding HTTP为mock，没有真正网络/模型费用。测试调用实际 `HybridRecallService.prepare()`，包括来源构造、两次历史证据读取、授权/模型检查与模拟查询；**不是**完整聊天生成或生产网络延迟压测。

初测发现全历史JSONB数组聚合随长度增长；5000轮单次指纹p50约52ms。保持相同全部行、字段、顺序及精确失效语义，改用有序JSON标量记录拼接后摘要，避免建立整份JSONB数组。JSON字符串内部换行被转义，记录分隔符不会与字段内容混淆。仍是O(n)，并未宣称常量时间、流式增量hash或生产SLA；没有新增版本表、失效触发器或缓存。

| 真实轮次 / 消息数 | 指纹p50改前→改后 | 完整预检p50改前→改后 | 改后预检p95 / 最大 |
| --- | --- | --- | --- |
| 500 / 1000 | 6.38 → 5.76ms | 127.67 → 110.32ms | 176.62 / 381.98ms |
| 2000 / 4000 | 20.34 → 14.68ms | 129.41 → 122.96ms | 167.52 / 173.09ms |
| 5000 / 10000 | 52.19 → 31.72ms | 222.41 → 144.50ms | 290.72 / 308.62ms |

12次是小样本，p95为明确记录的经验分位数；前后共享开发CPU、缓存状态有差异，尾延迟并非每档都改善。所有样本实际完成预检，没有因800ms截止线进入关键词降级。该800ms仍约束真实外部服务，慢网络/更大历史仍可能降级，不能拿本机mock延迟担保生产。

[完整脱敏数值与EXPLAIN ANALYZE/BUFFERS/JSON](preflight-performance.json)保留前后执行计划。查询复用已有conversation/created_at、message/sequence、generation与selection主键及link索引；planner按数据量选择顺序或索引/bitmap扫描。不为这次结果盲目加索引/数据库迁移。性能测试同时修改最早一轮Generation状态、最早的版本选择，确保旧预检不被采用；另测正文相同但修订版本改变、Epoch改变的拒绝，保留既有编辑重生成与五轮API/Claude测试。

复现（只能指向隔离虚构库）：

```sh
# 先依仓库流程迁移隔离库、provision vector；显式设置两个TEST_DATABASE变量。
HYBRID_PERF_REPORT=/tmp/yanlan-hybrid-performance.json npm test -- \
  tests/memory-hybrid.db.test.ts --retry 0 -t 'long-chat preflight'
```

`HYBRID_PERF_REPORT`只在操作者明确设置时写本机文件，内容仅虚构性能指标/SQL计划，不是诊断日志或自动外发。

## 3. 验证与交付

- TypeScript、Lint、build通过；`git diff --check`通过。
- 本轮本机相关5文件合计51个不同用例通过：20片段/去重单元、15混合召回PG、14上下文连续性PG、1 Claude resume/rebuild/compaction/Epoch、1唤醒去重PG。均 `--retry 0`，不使用重试掩盖失败。
- 首次组合回归49通过/1失败：新增fixture误用超过既有20000字符上限的正文；缩短为合法的虚构长正文后，只重跑该新增用例及新加的修订/Epoch用例，两项均通过。未放宽产品限制或删除断言。
- 本轮没有UI/前后端可见契约变更，未手动重复浏览器或Android测试。仓库现有PR流水线仍按其原配置执行额外检查，**当前提交SHA及CI结果以PR说明为准**，不用旧绿灯冒充新提交。
- 不增加数据库迁移、权限或后台任务；0037/0038保持不变，因此本轮没有重复执行无关恢复/角色演练。原有迁移、权限和恢复记录见主报告及基线CI。

回退仅撤回本轮兼容代码补丁即可；快照里的可选fragment字段可以保留，旧兼容代码忽略它们，不需要删列、覆盖数据库或删除任何历史。旧代码不具备片段去重修复，回退会恢复其已知重复前缀行为，因此不是推荐正式部署路径。

待人工/真实环境验收：真实Embedding相关性、真实Claude订阅、移动端正式体验、生产延迟均未执行；继续等待复审，不合并、不部署。
