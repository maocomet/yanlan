# 正式发布前检查：尚未切换

> 后续正式发布已完成，当前状态见 [production-release.md](production-release.md)；下文保留为当时的检查记录。

2026-11-02，用户已授权正式发布ElevenLabs v4适配。本次执行只读预检及真实依赖安全门禁后，在切换之前停止。

- 当前正式前后端：`2e8a11779e4c2b48368f25004a5adf4c5b6ce2f9`，两服务均active。
- 自有Claude P Worker：`7a9088b4137334951a1e52a411d32d0115d2009c`，active；版本及配置未修改。
- 候选运行代码：`636354746d2933930890cac81ff1416de8af585c`，独立验收实例已部署，后续分支提交仅文档。
- 发布预检时正常Generation、轮换、唤醒、共读、语音processing计数均0；只读取计数，没有读取私人正文。
- 正式迁移仍37项。候选相对正式`package.json`、`package-lock.json`和`drizzle/`无差异，无本轮新迁移或依赖升级。
- `npm run audit:release`实际失败：production=10 moderate、high=0、critical=0；all=26 moderate、high=0、critical=0。当前次完整计数及时间见production-preflight-audit-summary.json。此前6项计数是不同扫描快照，不能沿用为本次结果。
- 阻断依据为仓库`scripts/audit-release.mjs:19`的明确发布策略：production total必须为0，all high/critical必须为0；未修改、豁免或伪装该策略。
- 本轮未切换正式构建、未重启服务、未执行正式迁移；为避免无效维护窗口，也尚未停止服务创建本次一致性备份，不能声称本次恢复演练完成。

## 等待决定

先处理依赖并使门禁通过；或由用户明确批准“本次沿用与正式一致的既有依赖、接受已报告告警，仅发布TTS改动”的有范围例外。一般发布授权不自动记为安全门禁例外。

决定之后仍须重新检查活跃任务，执行新鲜的一致性备份与实际隔离恢复、保留旧构建和兼容只读回退，再切换前后端。不得用旧备份覆盖新聊天，不改Claude CLI版本、代理出口或独立服务。
