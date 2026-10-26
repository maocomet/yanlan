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
