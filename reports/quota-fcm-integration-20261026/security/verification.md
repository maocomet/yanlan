# 安全修复验证记录

基线 effcf85；根 package.json／package-lock.json 为唯一运行依赖变化，没有改变业务源码、UI、Android 工程、数据库迁移或签名。

- 干净 `npm ci --ignore-scripts` 成功，验证精确 overrides 可重建。
- TypeScript、ESLint、构建和脚本／发布布局检查通过。
- 4 项漏洞探针通过：primitive/false/header schema、malformed sibling fallback、实际两个 URI resolver major、隔离 Node 子进程 Tinypool 原型污染防护。
- 新增审计门禁负向测试：不丢 moderate 原始报告，生产告警／开发 critical／失效扫描结果均阻止门禁。
- 当前 npm audit 生产 total 0，全量 high 0、critical 0、moderate 6（仅开发链）。完整结果和锁文件 SHA256 保存在同目录，不是“零风险”声明。

生产依赖独立安装 smoke 已通过：全新临时目录 `npm ci --omit=dev --ignore-scripts`，检查依赖树无 Vitest／Tinypool／mocker／drizzle-kit，仅以假 AUTH_TOKEN 本地注入检查健康200／未认证API401，不连接DB或模型。可复跑 `node reports/quota-fcm-integration-20261026/security/runtime-smoke.mjs`。

完整业务／Claude P／FCM、迁移、恢复和浏览器结果将在实际执行结束后补录，不以旧依赖的上一轮 CI 代替本轮验证。

## 扩大全量范围后发现的旧测试问题

首个完整 CI [40414725072](https://github.com/maocomet/yanlan/actions/runs/40414725072) 保留为失败证据；未缩回原专项列表，也未忽略该状态。

在独立 worktree 用 **effcf85 原源码和原 package-lock** 重新安装后，8 个相关文件 39 用例中 **同样11项失败／28项通过**。名称逐条匹配本次失败，见 [基线证据](baseline-test-evidence.json)。说明这11项不是本轮依赖升级引起，不能靠恢复旧依赖解决。

仅更新旧测试去验证早已批准的现行行为：

- 不支持的图片改占位并正常生成：验证请求不含图片二进制／data URL，明确提示未读取，冻结关联及原件鉴权仍在。
- GLM 无可靠用量时是 accuracy=unavailable 的空统计对象，不是旧 null；不填假数字，错误终态和部分输出保留断言不变。
- 工具12响应上限必须报 tool_round_limit，不能误报成功；验证无 completed 终态、仍保留全部已发文本 delta 及11批工具结果。
- 当前 app 组装包含 wakeup_decide 声明，旧 tool-set 快照遗漏该内置声明；继续精确比较完整列表和MCP归属，未变成 arrayContaining 来忽略未知工具。另加真实数据库与模拟 Runtime 用例，证明普通聊天即使尝试调用该声明，也被生产执行 guard 拒绝，无 wakeup_run 创建。**声明可见不等于有执行权**。仅后台展示声明的精简可后续单独做，本轮不改工具集／Claude P 配置哈希。
- tools=false 当前在冻结阶段即禁止所有声明；更新为 snapshot=[] 与 wire无tools 的双重严格断言，权限更保守，未放开工具。

没有修改业务源码来迎合这些测试，没有删除／跳过用例或降低关键权限校验。更新后的定向和全量结果另列最终记录。

第二次完整 CI [40416694714](https://github.com/maocomet/yanlan/actions/runs/40416694714) 为 168 文件、1662 用例，**1661通过、1项 beforeEach 清理失败**：`tests/openrouter-lifecycle.test.ts` 的隔离库 `TRUNCATE` 遇到 PostgreSQL 40P01 死锁，未进入该测试业务断言。前述11项旧契约失败均已消除。

仅在测试 helper 增加对原子 TRUNCATE 的40P01最多3次尝试，100／200ms退避并输出脱敏重试提示；持续死锁仍失败，其他SQL错误立即失败。测试库名称及真实连接数据库校验不变，不捕获业务断言，不重试模型／工具操作，函数不进入生产构建。新增3项单元验证重试范围、次数上限与其他错误传播。没有把整套测试改为忽略错误或降低权限。

本地浏览器聊天长按菜单检查曾一次未立即显示，原样重跑（无源码／断言／等待时间修改）通过，后续完整170检查和通知桥mock也通过；仅据此不能确定瞬时失败的根因，保留该已知测试时序限制，最终独立CI结果另列。

报告一致性校验：锁文件 SHA256 与扫描摘要一致，逐路径 inventory 与当前锁文件一致；按上游范围对 Fastify／fast-uri 共47项实例-advisory组合检查修复版不再命中，并单独验证 Tinypool 两个区间；剩余6项告警的所有 nodes 均为 dev-only。该校验只证明已知区间与报告一致，不证明不存在新漏洞。

## 最终已验证结果

最终 [CI 40417958386](https://github.com/maocomet/yanlan/actions/runs/40417958386) **success**，测试源码 `a1910ded1998bdc5b8f218711bbdbefeb87f5f76`：

| 检查 | 实际结果 |
|---|---|
| 完整类型检查、Lint、后端与脚本构建、release layout | 通过 |
| 仓库完整 Vitest（不是原54文件子集） | **168文件、1665用例全部通过** |
| 普通API／Claude P、工具／附件／记忆／Skill／唤醒／FCM隔离回归 | 含在完整集内通过；模拟Provider／CLI／发送器，不是真实收费模型或FCM送达 |
| 迁移 | 0000—0032，空库、旧库升级、幂等、约束／索引通过 |
| 0031／0032 应用角色权限 | 单项 SELECT、INSERT、UPDATE与实际操作通过 |
| 升级／恢复／兼容回退 | 虚构库0030→0032重复升级，实际pg_dump/pg_restore，关闭通知后保留数据，再升级通过 |
| 真实后端浏览器 | 轮换／审核、Skill、唤醒通过 |
| 聊天及设置浏览器 | **170检查通过**；另有诊断／开屏回归通过 |
| 共享状态／可见已读 | 39检查通过 |
| 额度组件 | 33检查通过，数据为虚构 |
| Android共用资源／原生桥JS测试 | 通过；**未构建APK、未改签名** |
| 原生通知桥浏览器 | 权限拒绝、前台抑制、认证跳转、锁定事件保留通过；mock，不是真机推送 |

CI日志 SHA256：`6ceb5dbdabe56371e87890c50e0b3fb3adb28b5bab0e61e1aab658e795b668c6`。

完整测试后复扫时间 `2026-10-26T23:21:48.235Z`，锁文件 SHA256 `b8516f18d4621762d767298fbad4a0e73b9fba0fc1e2c0a605f6bbb1710b7ec0`：根工程生产依赖 **0告警**，根工程全量 **6 moderate／0 high／0 critical**。扫描原始报告与元数据已更新，不抹除修复前历史。

范围说明：上述扫描是**根后端工程的锁文件**，不是整个APK或所有嵌套npm项目的安全认证。CI的Android资源校验安装还报告子项目自身3项moderate，本轮按要求保留其依赖，不与根6项混合计数，不宣称已在本轮修复；APK未重新构建或发布。

## 提交与文件

- `60e67dc`：依赖补丁、精确override、安全探针、审计门禁、primary advisory及评估报告。
- `6337d89`：有旧基线复现证据的测试契约校准、普通聊天拒绝后台决定工具、production-only安装启动smoke。
- `a1910de`：隔离夹具原子清理死锁的有限重试与失败传播测试。
- 随后仅更新报告和复扫数据，不改变以上已测试运行代码／依赖。

主要文件：根 `package.json`／`package-lock.json`、`scripts/audit-release.mjs`、`.github/workflows/context-rotation.yml`；`tests/dependency-security.test.ts`／`dependency-audit.test.ts`，测试数据库helper及单测；八个旧契约测试与wakeup权限用例；本目录报告与扫描JSON。

核对 `git diff effcf85 -- src ui prototypes apps/android-client` 无变化。只读核对工作区与既有正式后端／Worker的 node_modules 解析目录不同，未通过共享依赖目录修改线上。没有生产迁移、服务重启、部署、OAuth或Firebase服务端写入；没有读取真实聊天／记忆作测试，没有收费模型调用或真实推送。测试迁移和恢复不等于正式备份已完成。

正式发布继续受 assessment.md 末尾清单约束：尤其实际运行依赖核验、保留补丁的兼容回退产物、正式一致性备份恢复、同账号额度身份核验、Firebase安全凭据及用户单独批准。依赖这一轮完成不代表全部上线前条件已满足。
