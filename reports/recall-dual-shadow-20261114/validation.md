# 验证记录

最终状态：正式发布完成。实际构建841ff94，410项联合业务测试和三条实际执行CI全部通过，见 deployment.md 和 release-evidence.json。以下保留分阶段检查记录；早期“待完成”状态已由最终发布回执取代。

- 初始联合回归：29文件 / 406项通过（PG16隔离库、模拟模型，`--retry=0`）。
- 新独立授权门槛后的相关复验：3文件 / 65项通过；随后补充撤销查询同意及旧授权不自动外发两项测试，审核器41项全部通过（相关总计67项）。最终完整结果仍以精确SHA CI为准。
- TypeScript、Lint、主构建与脚本构建通过；最终提交还需精确SHA CI。
- 独立数据库真实 dump/restore、0042→0043重复迁移、旧active归档、授权保留/外发暂停、受限应用角色授权、代码回退/再升级：6项通过，见 migration-evidence.json。
- 新双栏真实浏览器：22项通过，见 browser-evidence.json，包含未点击零请求、运行中不展示预选、异步局部刷新、四尺寸双栏和无溢出、点击详情、变更拒绝、单栏回退和默认未授权。
- 沿用功能模型与审核设置浏览器：并行读取/单次挂载、CAS、权限、离线错误、移动布局专项复验；真实浏览器复验通过，完整结果仍以精确SHA CI为准。
- 所有资料均为虚构；没有真实付费模型、私人记忆外发或真实手机测试。

## 必要命令

```
npm run typecheck
npm run lint
npm run build
npm run build:scripts
npx vitest run <.github/workflows/recall-dual-shadow.yml 中列出的29个文件> --retry=0
node tests/recall-dual-migration.mjs
node tests/recall-reviewer-migration.mjs
node tests/browser/recall-dual.browser.mjs
node tests/browser/recall-reviewer.browser.mjs
node tests/browser/memory-vector.browser.mjs
node tests/browser/memory-relations.browser.mjs
node tests/browser/memory-sky.browser.mjs
```

TEST_DATABASE_URL 只指向经确认的本地独立测试实例。不得使用正式环境连接串。Android仅资源打包与兼容测试，不生成或发布APK。

## 发布门禁与回退

精确候选SHA CI、当前版本/空闲预检、加密备份、实际独立恢复、原始表与文件校验、真实应用角色权限、当前生产代码在新schema上只读运行及再升级全部通过才切换。保留当前构建与配置；回退只切兼容代码/必要只读降级，保留0043、所有新增聊天及派生结果，不恢复旧数据库覆盖上线后数据。旧检索mode保持off，不自动重开旧混合；新影子与独立外发可单独关闭。Claude P Worker及其它服务保持原有进程和配置。

生产数据备份实际恢复：94张表、5012个文件、所有原表多重集/ACL/外键/文件校验通过，0043两次应用及正式应用角色授权通过。未修改正式数据库或服务。精确候选的兼容回退演练及正式切换仍待完成。

精确提交33bf644的联合CI发现1处旧关联记忆夹具未包含新独立激活状态；已扩充为未激活/显式激活两种场景，真实数据库关联回归18项通过。没有放宽权限或跳过测试，仍须修正提交的完整CI通过才能发布。

提交169fda3的完整联合CI通过：https://github.com/maocomet/yanlan/actions/runs/43586835900 。最后补充旧HTTP客户端的协议门槛（旧客户端只能撤销、不能激活独立Embedding），专项真实数据库测试通过；最终提交须再次通过相同完整CI，不复用旧绿灯。

提交3a213c5的完整新门禁及Sky联合门禁通过；独立审核工作流复现旧模型表单的CAS错误提示先于恢复字段的竞态。已修复提示提交顺序，并将浏览器复验加入250ms恢复读取延迟，不使用重试掩盖。新最终提交仍须全部CI通过；生产未切换。

最终补充：重试Generation不继承假影子排队状态，排队时限按本轮完成时间计算；生成中打开回忆会持续按需观察至终态。右栏类型来自通过冻结版本/hash校验的可见分类。专项真实数据库归属/重试/详情测试通过。第二次新鲜生产备份与隔离恢复通过：94张表、5014个文件。
