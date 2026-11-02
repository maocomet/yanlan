# 依赖安全修复与最新主线整合（2026-11-02）

## 范围与基线

本轮只开发、测试并更新整合PR，不部署生产，不合并dev或删除远端分支。安全修复分支 `codex/yanlan-dependency-safety-20261102` 从最新功能分支 `codex/yanlan-eleven-v4-tts@1738f96` 创建，后者完整继承原整合 `fb3e772`、dev两条独立任务书及所有既有远端分支。PR仍为 [#8](https://github.com/maocomet/yanlan/pull/8)，目标dev，不以旧分支覆盖最新实现。

正式前后端仍为 `61b5bcf`，自有Worker仍为 `7a9088b`；此前生产发布中的依赖风险接受仅针对那次TTS，不用于本次整合豁免。此次开发修复没有部署，不能说线上依赖已修复。

## 精确修复及兼容性依据

生产10项moderate来自两个底层advisory沿同一可选Firestore依赖链传播，非10个独立漏洞：

- glob：https://github.com/advisories/GHSA-3g3m-2fjr-6pw4 ，修复14.0.2，原范围>=9到14.0.1；取消后可能继续遍历。
- minimatch：https://github.com/advisories/GHSA-g3hv-75wg-m249 ，修复11.0.1，原范围<11.0.1；特殊模式优化可导致CPU/内存放大。

本轮检查npm官方包元数据、tarball源码和真实消费路径。原Firebase14.5.0已是当前最新版；原glob10、minimatch9分支没有可用的同major修复，`npm audit`也未提供范围内自动fix。不运行audit fix --force，不升级Fastify/Firebase大版本，不重写FCM发送器。

采用两处精确覆盖：

```json
"rimraf@5.0.10": { "glob": "14.0.2" },
"glob@14.0.2": { "minimatch": "11.0.1" }
```

这是有兼容性验证的局部跨major覆盖，不是声称同major升级：rimraf5消费的glob/globSync命名导出、absolute和withFileTypes:false选项、字符串结果格式仍保留，CJS/ESM和Node>=22符合项目要求。未全局替换ESLint等消费者的旧minimatch，避免破坏不同major的调用约定。lock仅更新此子树并移除其不再需要的依赖，精确清单见security/lock-changes.json。将来上游修复旧链或移除rimraf后，须复核再撤覆盖。

`tests/dependency-compat.test.ts`沿实际Firestore-api→google-gax→rimraf路径解析被替换版本，真实验证：Firebase两个入口CJS/ESM加载、不初始化凭据或发送；同步/异步glob；显式glob与字面括号文件名删除；符号链接不越界；取消；Unicode及优化匹配。所有文件写入/删除仅发生在mkdtemp创建的虚构目录，无VPS真实文件清理、收费网络请求或凭据读取。

## 扫描结果与保留风险

扫描证据见security目录，时间及锁哈希见audit-summary.json。生产 total=0；全部依赖 moderate=17、high=0、critical=0；原脚本 `scripts/audit-release.mjs` 未修改，真实门禁通过，不是零风险保证。首次扫描在all范围请求超时，未记为通过；固定可信npm registry后重试完成，原超时没有被掩盖为0。

开发工具链剩余根advisory与传播路径完整保留在remaining-dev-advisories.json及audit-all.json。它们不在生产依赖扫描内，但仍有开发/CI条件下风险，不能说全部依赖无漏洞。后续按对应工具链兼容范围单独升级；不为清零强制跨major替换工具的内部API。

## 已完成的本地专项

- 全新独立工作区，npm ci --ignore-scripts成功，不改正式或隔离验收实例正在使用的node_modules。
- 4文件30测试通过：依赖兼容6、FCM适配7、Claude P额度14及独立授权3。
- TypeScript检查通过；相关测试无真实FCM发送、OAuth改写或付费模型调用。
- 全量Lint、主构建及脚本构建按最终结果记录；最终整合CI、隔离迁移/恢复、业务全量/浏览器与Android Debug须以本轮新快照为准，不沿用旧1801测试的结论。

## 最终整合验证与审批边界

先将本分支快进纳入PR #8的整合分支，再在新的PR head及GitHub merge快照运行现有综合CI和Android baseline。CI结果记录到PR；若失败，修复具体问题后只重跑受影响检查或最终必要CI，不能删除功能/降低断言制造通过。没有真实模型、手机/FCM投递或Preview固定签名发布测试，不将Debug编译当作长期Preview验收。

本轮默认dev仍保留原SHA；待最终CI通过并给用户结果后，再确认合并。所有旧PR、分支、Tag、Release保留，尤其Android签名Environment关联分支。候选归档清单见branches.json，仅表示提交已继承，不代表删除获批；外部工作流/回滚引用需在删除前再次核对。

撤销本次开发修复可新增revert提交恢复原覆盖和锁文件；未部署，不涉及生产数据库回退。若dev合并后需撤销整合，采用merge revert/新增修复，禁止force push或改写公开历史。依赖安全修复上线另需正式部署授权与新鲜备份/恢复验证。
