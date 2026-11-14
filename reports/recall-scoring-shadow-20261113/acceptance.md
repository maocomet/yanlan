# 阶段 A 验收清单与复现

## 已完成的边界验收

- [x] 从指定最新工作链独立建分支；正式后端、前端及自有 Worker 只读核对，不切服务。
- [x] 中文分词/词典、IDF/TF饱和/长度归一化、字段权重、稳定排序；数学公式有手算断言。
- [x] 旧 RRF、BM25 RRF、自定义分数分别输出，不叠分；缺失向量、历史、实体证据记零。
- [x] 当前句为主；仅“那后来呢”等指代短句使用必要历史，不取工具/思维链/附件/内部控制内容。
- [x] 全候选投影在旧 top20 前准备；数据库中第26个真正相关条目仍能进入 BM25。
- [x] 跨伙伴/非 RECALL/未授权/删除/失效/旧version/append_epoch/hash 不得进入评分；ALWAYS 原路独立。
- [x] 保留当前 epoch 有效追加，模拟历史 clear 后旧追加仍在数据库但不进当前投影。
- [x] 使用真实 frozen append 文本验证送达去重；部分片段不重复，剩余片段保留；版本/Epoch 变化恢复资格。
- [x] 原有五轮普通 API/Claude mock Lifecycle、new/resume/rebuild/compaction/Epoch、retry/edit、权限撤销回归通过。
- [x] 实验未开、分词不可用、向量不可用、容量不足、来源变更仅影响离线结果；无生产 prompt 回调。
- [x] HMAC 临时 ID 和 allowlist 脱敏输出，无私人正文/查询/向量/原始异常。
- [x] 合成标注对照、500/2000文档性能、失败分类和审核器设计草案。

## 本地复现

```sh
npm ci
npm run typecheck
npm run lint
npm run build
npm run build:scripts
node dist/scripts/evaluate-recall-scoring.js --synthetic
npm test -- tests/recall-scoring.unit.test.ts tests/recall-dedup.test.ts tests/memory-vector.unit.test.ts --retry=0
```

真实数据库测试必须先自行建立**全新隔离库**，明确设置 `TEST_DATABASE_NAME`（包含 `_test`）及只指向该库的 `TEST_DATABASE_URL`；不要让历史 test-db helper 回退读取宿主机正式配置。测试会清理自己明确指定的测试库，禁止指向生产、已有共享测试资料或用户数据库。

隔离库需 PostgreSQL16 + pgvector（CI 使用 `pgvector/pgvector:0.8.2-pg16`），显式测试 URL 在进程环境安全传入，不把凭据写进报告。构建后导入 `dist/scripts/migrate.js` 的 `runMigrations(TEST_DATABASE_URL)`，对空库执行两次；然后：

```sh
npm test -- tests/recall-scoring.unit.test.ts tests/recall-scoring.db.test.ts tests/recall-dedup.test.ts tests/memory-hybrid.db.test.ts tests/memory-vector.unit.test.ts tests/cc-recall-dedup.db.test.ts --retry=0
```

工作流 `.github/workflows/recall-scoring-shadow.yml` 自动建立专用一次性数据库并执行这些步骤，不使用生产 Secrets/Environment、SSH、FCM 或模型凭据，不上传大型 artifact，不触发 Android 工作流。

## 人工复核

1. 打开 `synthetic-results.json`，先确认 `syntheticOnly:true` 和 `productionInjectionChanged:false`；原始标题/正文均不来自私人数据。
2. 对 `tired/presence/weak-deployment` 检查新 BM25/current-score 不因弱词硬凑候选。
3. 对 cake/独特约定/稀有中文与中英混合/近义向量场景检查相关条目排序。
4. 检查 `deictic` 的辅助证据只改变 custom 排序；BM25 RRF 只比较当前两路，不暗加历史第三路。
5. **必须检查** `ambiguous-name` 和 `same-place-sensitive`：评分仍可能给出错误候选；本轮没有审核器，不能因为排名靠前启用正文注入。
6. `candidatePoolDifference` 展示候选池变化；`samePoolOrder` 只投影到共同可见候选，避免将新候选进入误称为融合算法自身收益。
7. 检查 `faultCases` 固定错误码和 `perf` 的本地三次实测。不得从假向量或少量样例推导真实用户准确率。
8. 核对 PR 文件清单：线上 Generation/hybrid/projection/dedup/ManagedMemory/Runtime/UI/Android/依赖/drizzle 均无修改；不需要手机安装、登录、调用真实模型或生产验收。

## 未完成 / 明确不在本轮

- 未上线 BM25 或新评分；没有线上采样、生产索引、持久化配置/诊断页面。
- 没有小模型审核/真实 Embedding 质量测试/私人记忆评测；后续需要独立授权与标注集扩充。
- 未统一社会人物/事件 BM25；原召回保留。影子算法不能提供权限/数据库并发锁的替代品。
- 无 UI 改动，不跑浏览器交互或 APK CI；不以未运行的真机测试冒充验收。
