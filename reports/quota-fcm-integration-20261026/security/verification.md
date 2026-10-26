# 安全修复验证记录

基线 effcf85；根 package.json／package-lock.json 为唯一运行依赖变化，没有改变业务源码、UI、Android 工程、数据库迁移或签名。

- 干净 `npm ci --ignore-scripts` 成功，验证精确 overrides 可重建。
- TypeScript、ESLint、构建和脚本／发布布局检查通过。
- 4 项漏洞探针通过：primitive/false/header schema、malformed sibling fallback、实际两个 URI resolver major、隔离 Node 子进程 Tinypool 原型污染防护。
- 新增审计门禁负向测试：不丢 moderate 原始报告，生产告警／开发 critical／失效扫描结果均阻止门禁。
- 当前 npm audit 生产 total 0，全量 high 0、critical 0、moderate 6（仅开发链）。完整结果和锁文件 SHA256 保存在同目录，不是“零风险”声明。

完整业务／Claude P／FCM、迁移、恢复和浏览器结果将在实际执行结束后补录，不以旧依赖的上一轮 CI 代替本轮验证。
