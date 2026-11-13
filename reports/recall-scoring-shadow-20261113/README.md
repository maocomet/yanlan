# 阶段 A 验收报告

结果：完成独立离线影子实现，可提交复审；**不具备直接替换生产召回的结论**。无合并、部署、生产迁移、私人语料扫描或付费模型调用。

详细架构与边界见 [architecture.md](architecture.md)，复现/人工检查见 [acceptance.md](acceptance.md)，审核器草案见 [reviewer-design.md](reviewer-design.md)，原始合成指标见 [synthetic-results.json](synthetic-results.json)。

## 已验证与范围

- 最新可信基线 `53fa4eb`；正式前后端目录 SHA `9c1c3c3`，自有 Worker `fe28e6d` 只读观察 active，未改变。
- 新增中文 BM25、纯特征评分、独立 RRF 对照及默认关闭入口；只使用虚构语料与本地 fake 向量。
- 所有生产召回/注入、ALWAYS、MANUAL、API/Claude Session、UI、Android、依赖及 drizzle 文件无差异。无新中文依赖或索引迁移。

## 定量对照（15条查询，12条虚构记忆）

每例标明正例与全部负例。fake 向量是确定性测试输入，不代表真实 Embedding 能力；旧 keyword 排名复现现行 contains/ID顺序，数据库用例另直接验证 ManagedMemory 旧候选与已有 fuse 一致。原始旧向量可来自 mixed 查询；实验严格不拿 mixed 向量充 E0。

P@4=相关命中/4，再对15查询取平均；R@4只对9条有相关项的查询取平均。可返回0条，因而 P@4 较低不能解释为普通的“准确率”；另列非空返回的 precisionReturned 平均值。负例数为进入各例 top4 的明确不相关项累计；沉重旧事数是其特定子集。

| 排序 | 平均 P@4 | 有正例 R@4 | 非空返回精确率均值 | 负例数 | 沉重旧事数 |
|---|---:|---:|---:|---:|---:|
| legacyRRF | 0.1500 | 1.0000 | 0.7273 | 5 | 1 |
| bm25RRF | 0.1333 | 0.8889 | 0.6500 | 7 | 1 |
| customV1 | 0.1500 | 1.0000 | 0.6364 | 8 | 1 |

**不能宣称新方案精度已提高**：弱部署词误命中减少，但同名“小林”产生了新负例，同地点沉重旧事仍双路命中。custom 通过低权重辅助找回指代例，也会增加不必要候选；需要后续审核器，不应简单调阈值后上线。此小样本仅建立可审阅基线。

| 合成场景 | legacy top4 | BM25 RRF top4 | custom top4 |
|---|---|---|---|
| tired | ∅ | ∅ | ∅ |
| presence | ∅ | ∅ | ∅ |
| weak-deployment | deployment | ∅ | ∅ |
| cake-preference | cake, garden | cake, garden | cake, garden |
| specific-agreement | sunset | sunset, agreement | sunset, agreement |
| ambiguous-name | ∅ | name1, name2 | name1, name2 |
| single-alias | ∅ | ∅ | ∅ |
| deictic | sunset | ∅ | sunset, agreement |
| same-place-sensitive | heavy, sunset | heavy, sunset | heavy, sunset |
| old-agreement | agreement, sunset | agreement, sunset | agreement, sunset |
| anniversary | anniversary | anniversary | anniversary |
| undated-preference | undated | undated | undated |
| current-event | daily | daily | daily |
| rare-mixed | rare | rare | rare |
| synonym-vector-only | cake | cake | cake |

### 候选池变化与同池排序

JSON 的 `candidatePoolDifference` 分别列共同池、旧池独有和 BM25 独有；`samePoolOrder` 仅投影共同可见候选，不把新候选加入误认为融合排序收益。

- legacyVsBM25：top4共同项累计 12，非空并集查询平均 Jaccard 0.7083；空空不伪计100%命中。
- bm25VsCustom：top4共同项累计 15，非空并集查询平均 Jaccard 0.9091；空空不伪计100%命中。

正分候选观测共 17 条（不是查询数）。缺失证据统计：
- missingE0: 6/17 (35.29%)，保留0值、不补成满分。
- missingE1: 16/17 (94.12%)，保留0值、不补成满分。
- missingN: 16/17 (94.12%)，保留0值、不补成满分。

### 性能（本地，三次样本，不是生产 SLO）

Node v24.21.0 / ICU 78.3；每次重建纯内存索引，包含首次成本。

| 文档 | Unicode正文字符 | 索引 ms 范围 | 查询 ms 范围 | 整个影子运行 ms 范围 |
|---:|---:|---:|---:|---:|
| 500 | 184680 | 93.23–125.42 | 0.75–2.47 | 114.94–146.86 |
| 2000 | 754680 | 320.65–355.50 | 2.39–3.91 | 413.78–447.29 |

重建索引开销明显高于查一次索引；正因为是离线入口，不会挤占聊天800ms预算。未来线上采样需缓存/异步资源隔离的单独设计，不能把此同步代码直接接 Generation。

### 失败与降级分布（各1次合成注入）

- disabled: disabled / 无错误码；生产结果不变。
- embedding_unavailable: completed / 无错误码，正分候选 2；生产结果不变。
- tokenizer_unavailable: failed / shadow_unavailable；生产结果不变。
- permission_revoked: completed / 无错误码，正分候选 0；生产结果不变。
- source_changed: failed / shadow_source_changed；生产结果不变。
- capacity: failed / shadow_capacity；生产结果不变。

## 测试证据

| 检查 | 实际结果 |
|---|---|
| `npm run typecheck` | 通过 |
| `npm run lint` | 通过 |
| `npm run build` / `npm run build:scripts` | 通过；脚本入口、v0.1 fixture provenance、release layout 校验通过 |
| 新单元 `tests/recall-scoring.unit.test.ts --retry=0` | 30条通过 |
| 新真实PG `tests/recall-scoring.db.test.ts --retry=0` | 6条通过；全新专用测试库，无生产连接 |
| 原 `memory-hybrid.db` | 15条通过，包括实际API/Claude mock五轮、编辑/权限/Epoch、500/2000/5000轮预检 |
| 原 `recall-dedup` | 20条通过 |
| 原 `memory-vector.unit` | 6条通过 |
| 原 `cc-recall-dedup.db` | 1条通过，native resume/rebuild/compaction/Epoch |
| 核心迁移 | 全新隔离库0000–0041执行、重复执行均通过；本PR零新增迁移 |
| browser / Android / 真实模型 | 未执行：无UI/原生改动，无付费或私人数据授权需求 |

合计78个不同相关测试用例通过（本地分批执行；完整同组重跑由PR专项CI执行）。初次新增DB夹具有两处写法违反当前业务规则：普通RECALL不允许clear、RECALL必须有关键词；另有追加标签断言写成“补充”而实际是“追加”。均已修正**测试夹具**，未放宽业务校验；历史epoch/clear只在虚构测试库模拟旧数据。

CI工作流只读仓库、临时PG和mock模型；最新运行状态/链接在本PR Checks及描述中更新，不把本地绿灯冒充远程CI绿灯。

## 未解决问题与下一步

1. 新排序仍无法可靠判断同名歧义、同地点沉重旧事及单个主题撞词，应扩充人工标注并评审独立审核器；本轮未实现它。
2. 中文分词依赖执行环境ICU，显式词典与弱词表规模有限；无拼音、通用近义词词典或大型中文检索质量保证。
3. 现行线上query仍混入历史，现行旧keyword top20仍存在；严格保持生产不变意味着本PR没有“修好线上误召回”。
4. 不统一人物事件全文检索，不自动运行于用户数据，无持续采样或持久化索引。
5. 可随时停止离线命令/保持默认OFF；撤销PR代码不涉及数据库回退。下一阶段先审阅真实标注质量与审核器边界，再另行授权任何线上接入。
