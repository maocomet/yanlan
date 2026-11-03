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
- 全量Lint、主构建及脚本构建通过；最终整合CI、隔离迁移/恢复、业务全量/浏览器与Android Debug须以本轮新快照为准，不沿用旧1801测试的结论。

## 最终整合验证与审批边界

先将本分支快进纳入PR #8的整合分支，再在新的PR head及GitHub merge快照运行现有综合CI和Android baseline。CI结果记录到PR；若失败，修复具体问题后只重跑受影响检查或最终必要CI，不能删除功能/降低断言制造通过。没有真实模型、手机/FCM投递或Preview固定签名发布测试，不将Debug编译当作长期Preview验收。

本轮默认dev仍保留原SHA；待最终CI通过并给用户结果后，再确认合并。所有旧PR、分支、Tag、Release保留，尤其Android签名Environment关联分支。候选归档清单见branches.json，仅表示提交已继承，不代表删除获批；外部工作流/回滚引用需在删除前再次核对。

撤销本次开发修复可新增revert提交恢复原覆盖和锁文件；未部署，不涉及生产数据库回退。若dev合并后需撤销整合，采用merge revert/新增修复，禁止force push或改写公开历史。依赖安全修复上线另需正式部署授权与新鲜备份/恢复验证。

## 开发工具链残留告警的具体边界

1. Vitest/mocker两项公告涉及把mockerPlugin/interceptorPlugin接到可访问的开发服务器WebSocket后，未认证注册可能读取项目外文件或注入浏览器代码。当前配置为Node测试环境，脚本/CI用`vitest run`，没有配置`--api`、`--ui`或直接使用这两个插件；正式后端不启动Vitest。不得将watch/API/HMR开发服务暴露公网或挂到正式代理。修复需升级至少Vitest4.1.12及配套runner，本轮不强行升级测试框架制造广泛语义变化，列为下一项开发工具链维护。
2. esbuild旧副本来自Drizzle Kit的旧loader，公告涉及esbuild开发服务器跨站读取。项目脚本用它构建/迁移，不调用该副本的serve API；不要开启或公开该开发服务器。npm报告建议的Drizzle Kit0.18.1实际上比当前0.31.10更旧，不能照单降级；应等待/验证兼容loader替换或上游升级。
3. 开发侧minimatch仍有ESLint与TypeScript解析器的旧API消费者，主要在处理受控项目路径/模式时使用；不把任意不可信glob交给这些工具。不能将旧版函数式默认导出盲目替换成11的模块形状，待对应工具链提供兼容升级后处理。

上述是基于源码配置和官方公告的暴露评估，不宣称漏洞不存在。CI只有虚构测试凭据，本轮没有读取生产密钥、安装证书或Firebase服务端凭据。

## 最终候选

依赖独立提交`fb19a40`，文档/清单提交`a84488c`；原整合分支以fast-forward继承这两项和TTS全部提交，不重写历史。最新README、报告、37条迁移及Android签名流程均保留。提交本节后触发PR #8的新综合/Android Debug验证，最终head SHA、GitHub生成的合并SHA、运行地址和结论以PR正文为准；不以文档提交前的专项通过替代最终整合CI。

## 本轮首次完整CI与修正

整合head `6f299aa` / GitHub merge `59b21d4`：安全job PASS，生产0、开发17moderate/high0/critical0；Android baseline PASS。综合CI在182文件/1824业务测试及静态/迁移/恢复/权限、聊天等浏览器步骤全通过后，书房390x460视口采样失败，整体仍FAIL，未混用旧PR绿灯。

`reading.browser.mjs`当时在setViewportSize返回后立即读取popover，但阅读器高度由visualViewport resize事件更新；现在等待实际reading-reader高度与实际可视高度一致，再执行完全相同的边界/44px断言。不改CSS或用户UI，不用固定sleep假装稳定。修正后本地书房62、TTS29项真实浏览器检查通过；局部Android资源/桥测试在隔离工作区执行。第一次本地Android依赖安装因默认npm缓存目录不可写失败，改为可写独立/tmp缓存后重试，不修改锁或跳过完整性校验。

本次修正再次触发PR最终候选的完整CI；在该次结果完成之前，不能将`6f299aa`业务测试全过或Android绿灯记作最终整体通过。全部旧分支/PR/tag、正式服务和签名材料保持不变。

后续head `e61f234`的安全门禁、Android Debug、1824项业务测试及前序浏览器步骤同样通过，但书房手势检查仍因另一个时序点失败：`turn()`先更新readingPage，再在requestAnimationFrame设置220ms过渡；只等页码变化不等于动画已经开始。现在等待真实computed transitionDuration为0.22s后，保留原值断言和后续翻页/回弹检查。不改产品动画，不增大动效时长，也不删除测试。此次整体仍记录FAIL（41511844295），新修正继续验证最终提交。
