# 记忆召回 V1 阶段 A：实施与安全边界

## 基线核对

- 远程 `codex/yanlan-artifact-v11-fixes`：`53fa4eb5cef8177d6f86709cbf8aacc694e8f62e`，任务书提交；本轮独立分支 `codex/yanlan-recall-bm25-shadow-v1` 从该提交创建。
- 只读服务检查：正式后端/纸面前端均 active，部署目录版本 `9c1c3c37d115b963227c084522a23417f9bb0a5b`；自有 Worker active，部署目录版本 `fe28e6d682874964936badb8be12955f5fdd7c4e`。这是部署目录 SHA 观察，不冒充读取了线上用户数据或做过真实模型验收。
- `53fa4eb` 包含上述后端/前端代码及后续部署报告、任务文档；没有从旧 `dev` 覆盖或合并业务代码。旧分支/PR/tag 均保留。
- 已重新阅读 `hybrid.ts`、`projection.ts`、ManagedMemory 的 recall 物化流程、`recall-dedup.ts`、Generation 的锁前预取/锁内核验入口和 API/Claude 测试。

## 当前管线与本轮选择

现有 Hybrid preflight 把真实 trigger 与最近约四条有效对话拼接，最多约 2000 Unicode 字符；经授权的 Embedding 800ms 预取后，在事务内重新检查查询来源、编辑版本、Epoch、权限和索引版本。现行向量距离 <=0.35、top20。ManagedMemory keyword/title/id contains 及人物别名候选有预融合 top20 限制。`fuse` **已经是 RRF**：`1/(61+zeroBasedRank)`。最终实际送达片段去重和普通 RECALL 四条/约 4000 token 限制保持原样。

任务书允许离线非执行入口。阶段 A 采用 **仅离线、显式开启、合成语料评测**，避免为了观测挂接线上逻辑或扫描私有数据库。不存在生产配置/API/定时器/网络客户端/日志 hook；Generation、Runtime、Session 均不 import 新目录。**线上目前仍使用原来的查询与召回，不宣称已经用 BM25 改善正式聊天。**

`runRecallScoringExperiment` 默认返回 disabled；仅 `recallScoringExperiment.enabled === true` 在调用方自己的离线程序执行。这个名字与已有 Embedding `mode=off/shadow/active` 完全分离。CLI 只接受 `--synthetic`，没有任意输入文件、真实库连接或第三方模型调用接口。

## 新模块

`src/memory-retrieval/scoring-experiment/`：

| 文件 | 作用 |
|---|---|
| `query.ts` | 当前有效用户原始 prose 为主；只有窄范围指代短句允许最近 user/assistant 必要片段作为独立辅助；不接工具、思维链、文件正文或内部事件 |
| `tokenizer.ts` | Node ICU `Intl.Segmenter(zh-Hans)` 中文词切分；显式小众词典补充词项；NFKC/大小写统一；弱词与未明确建词的单字不单独检索 |
| `bm25.ts` | 真正 IDF、TF 饱和及文档长度归一化的内存 BM25；不是 contains 或未配置中文词典的 PG FTS |
| `scoring.ts` | 硬门禁、纯特征打分、稳定排序；缺失证据记 0，不归一化为满分 |
| `experiment.ts` | 三种独立排序，重用生产 `fuse` 与 `fitDeduplicatedRecall`；只有结果数据，没有 prompt 或注入回调 |
| `diagnostics.ts` | 严格字段投影，仅 HMAC 临时编号、rank、版本、append epoch、特征、原因码、数值耗时；不输出原文/向量/原始 ID |
| `types.ts` | 来源/版本/权限/冻结候选契约及未来审核器的类型草案 |

入口不自行判断数据库归属或绕过权限：输入必须来自受信任、已授权的冻结投影。`scope.sourceKey/currentSourceKey/query.sourceKey` 必须相同，表示有效 trigger、编辑修订、Epoch、配置的一致性证据；不能拿用户文本冒充来源证明。若未来接线上，仍必须使用现有锁前/锁内及发请求前核验，**本轮的纯函数不能替代事务、CAS 或 Session Coordinator**。

### 候选完整性和去重

- 完整投影池在旧 keyword top20 **之前**准备，不能从已经截断的 snapshot.items 再造 BM25。
- 硬拒绝：跨伙伴、未授权、非 RECALL、删除、superseded、版本/append epoch/hash 不匹配、空文本、有效来源变化。重复同 ID 同版本/epoch/hash 只计一次，存在矛盾投影时 fail closed。
- `body` 为有效正文+当前 epoch 追加；候选 hash 与现行 projection 相同，绑定标题/关键词/正文。
- `deliveryContent` 则是受信任物化器产生的**模型实际可见全文**，可能包含 `[追加 时间]` 标签，不能误用原始索引正文的 hash 判断送达。已用真实 ManagedMemory frozen payload 验证此差异。
- 批量调用现有 `fitDeduplicatedRecall`，重用已保留历史或当前 native Session 的版本/hash/fragment 范围证据；全文已送达则拒绝，部分送达只检索尚未送达片段。原文不变更、不写 DB；Epoch/压缩后证据消失允许重新检索，不是永久 seen-ID。
- 无部分截断时用原始正文检索，避免把物化标签当成关键词；部分片段使用真正未送达的 canonical 内容。
- 来源、memoryVersion、appendEpoch、contentHash 检查先于索引/排名。数据库用例以独立连接模拟并发修改，验证重新核验会拒绝过期候选。

### 人物/事件边界

本轮 BM25/custom 仅 managed_memory；`social_person|social_event` 明确标类型并返回 `social_legacy_only`。只单独标记输入中**已由原受控路径召回**的 social IDs，不新增模糊别名全文展开，也不把未检索的人物补进来。原生产社交召回完全保留；未来统一检索需要独立评审。离线 CLI 不是新的社交召回器。

## 算法与参数

- BM25：`k1=1.2, b=0.75`，`IDF=ln(1+(N-df+0.5)/(df+0.5))`。
- title/keyword/body TF 权重 `2/1.5/1`，文档长度为各字段**未加权分词数之和**；这是可测的加权 TF 实验，不声称完整 BM25F。query 同词不重复加分，文档 TF 真实累加并饱和。
- 词典只供显式术语、人名及专业单字；如“霁岚舟”“小林”“碘”“WebSocket”。“部署、问题、在吗、累”等弱词不独立形成 BM25 命中。此小型停用词表不代表通用中文语义分类器。
- 字典上限 1000 条/每条64 Unicode字符；要求 ICU 支持中文。缺依赖/无效参数仅返回固定 shadow 错误码。
- 当前 BM25 top20，当前/辅助向量各 top20 且 distance <=0.35；向量必须自带当前 query hash、来源 key、memory version/epoch/hash。**拼接历史查询的旧向量只可作 legacy 对照，不可冒充 E0**。本轮不生成额外 Embedding。
- `R(r)=1/log2(1+r)`，一基名次。
- `S=.43E0+.33B0+.09E1+.04B1+.06D+.05N`。D 仅当前双路命中；N 仅当前明确唯一实体，在同名候选被去重前统计歧义，单字别名不加满分。
- 可选真实时效事件加成 `S*(1+a*exp(-max(0,ageDays)/30))`，`a` 最大 .05、默认 **0**。不使用 updated_at，无日期无加成，长期约定/偏好/纪念日不统一衰减。不删除/遗忘任何记录。
- `legacyRRF`：外部提供真实旧 keyword/vector 排名，复用已有 fuse；离线语料中旧 contains 列表按现行规则构造，数据库用例则直接读取真实 ManagedMemory 结果。
- `bm25RRF`：当前 BM25 + 当前专属向量；`customV1`：独立特征分数，**不加 RRF**。三者在相同安全/送达门禁后比较；前12个仅供观察。
- 同分按稳定 ID 字典序；旧 RRF 保持其现有 localeCompare 规则不改。

离线资源限制：<=10000 输入候选，正文+物化全文+标题/关键词累计 <=1600万 UTF-16 code units；当前 query <=8000 units、辅助 <=1600 units（正常 planner 更小）。超限失败，不静默裁掉前部候选假称全量检索。纯离线运行可阻塞自身程序，绝不会增加真实聊天延迟。尚未实现线上异步采样/持久化索引缓存，未经单独设计不得直接接生产。

## 诊断、关闭和回退

- 默认 OFF、无被动采集。普通错误仅 `shadow_unavailable|shadow_capacity|shadow_source_changed`，绝不输出任意异常 message/stack。
- 原始内部结果可含候选 ID，不能直接写公共日志；若需要日志必须使用 `sanitizedDiagnostics`，每次运行调用方生成 >=16字符临时 salt；不长期追踪记忆 ID。
- 没有数据库迁移、存储索引或生产配置；无生产数据回退步骤。停用只需不调用离线入口/保持 enabled 非 true；代码回退撤销本 PR 即可，无需服务重启或恢复数据库。
- 本轮不会合并、部署、构建 APK、修改代理/Claude 版本/密钥/Cloudflare。没有真实付费模型或私人语料评测。

## 参考与原创范围

阅读了 [Ombre-Brain](https://github.com/P0luz/Ombre-Brain) 与 [companion-memory](https://github.com/Ivyy-Ting/companion-memory) 的公开仓库说明，借鉴“检索相关性和长期重要性分开”“候选后审核/允许零召回”的设计方向；没有复制其具体源码，未声称核验了全部实现。Scarlett 未源码核验。本轮 BM25/评分由任务书公式独立实现。
