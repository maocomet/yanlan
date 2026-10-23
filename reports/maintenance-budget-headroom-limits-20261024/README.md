# 维护预算、Skill分页修复与模块限制核查

## 范围与依据

基于 `bf04a5d`（生产功能构建 `787fbfa` 及其发布记录）创建独立分支 `codex/yanlan-maintenance-budget-headroom-audit`。保留记忆、Epoch、Skill权限和真实完成工具检查；无数据库迁移，不修改普通聊天输出参数，不修改网络/Cloudflare/其他项目，不构建APK。完整限制表见 [LIMITS.md](LIMITS.md)。

生产只读证据：最近维护冻结预算32768窗口、16384输出、3277安全、1563工具、256通知、11288输入；实际正常聊天和维护任务分离。前次失败的部分已成功执行finish后仍做额外模型请求，从而因增长的工具历史在本地请求预算检查失败；真实错误被runner包装为provider_error，使相同配置付费重试。没有根据模型未输出的隐含思想推测原因。

## 修复

- `src/context/budget.ts`：仅为已验证官方标准API的精确GLM Flash/X型号提供缺失元数据时的1M窗口参考（保守取1,000,000）。手动配置及真实元数据优先；代理、Coding接口、未知型号不套用。普通聊天预算策略不变。
- `src/chat/generation-create.ts`、`src/rotation/runner.ts`：维护快照记录工具增长预留，原文分段与最终综合均保留约1/3输入、最少2048最多8192给Skill和工具往返，不靠放大普通输入窗口解决。单因果轮放不下仍明确失败，数据库原文保留。
- `src/skills/service.ts`：按实际脱敏JSON结果（含元数据/资源目录）估算允许的Unicode分页大小，取代简单“剩余预算除2”；计入失败反馈与当前工具参数。保留独立版本/路径/授权检查和最终wire输入保护。
- `src/runtime/tool-loop.ts` 及三个API Runtime：只有**维护标记+内置maintenance_finish+真实executor成功saved=true**才停止内部工具循环；完整记录工具事件后完成Generation，不追加无意义的付费收尾请求。普通聊天与同名MCP工具不受影响，取消优先，最终runner校验仍需真实Skill/完成证据。
- `src/rotation/runner.ts`、`diagnostics.ts`：保留Generation真实context_budget_exceeded，作为确定性错误不自动原配置重试；分段与任务都失败、提案不发布、Epoch不切换；显示可理解的预算错误。暂态错误保留有限重试。

## 测试与验证方式

隔离PostgreSQL Unix Socket、虚构用户/聊天/Skill、模拟HTTP Provider，迁移0000～0027重复执行；不连接正式数据库做测试、不触发真实模型。

新增：2169 Unicode字符主文件与460字符资源，在明确手动32768窗口、16384输出下走真实工具闭环；6000字finish摘要成功保存后不得再POST；真实context_budget_exceeded不包装、不自动重复调用、任务/分段一致失败、不改正式记忆或Epoch；成功标记不能由普通请求、同名MCP、失败工具或saved=false伪造；官方窗口/手动更小窗口/代理未知窗口及Unicode分页回归。

旧tool-loop测试仍要求8KiB摘要，与此前已发布的完整历史重放相矛盾（本轮未修改modelToolResult）；将其替换为验证5000项完整结果及尾项保留，并纳入CI，不恢复旧摘要截断。

最终测试数、提交、CI及发布状态在完成安全验证后补录；不得将本页初稿当作已发布证明。

## 迁移与回退

无新增迁移，保持现有28条。任何发布须使用现有一致性备份、隔离库实际恢复比对及同Schema只读降级演练；禁止用旧数据库覆盖上线后新增数据。兼容降级产物保留append_epoch、version及历史保护，拒绝写入时保留全部新记录。切换前检查普通Generation、维护任务与自有Worker空闲；不能强停用户任务。其他Claude/GOST/Xray/Tunnel保持不变。

## 手机验收

1. 刷新正式页面后，在绑定的测试对话与虚构资料上点击一次手动整理，确认Skill仍授权且模型配置正确。
2. 查看真实运行记录：成功读Skill、完成工具成功；提案先持久化再切Epoch。无新增记忆建议不等于失败，不强求模型编造提案。
3. 若输入确实放不下，应显示预算不足且停止同配置重试；旧聊天、记忆、失败记录仍保留。
4. 关闭自动任务仍可手动；正常聊天输出和流式、Claude P Session隔离不应改变。

真实Provider/手机验收由用户执行；自动化只证明模拟协议和数据库行为，不证明真实模型一定遵循Skill或拥有参考规格的全部账号权益。
