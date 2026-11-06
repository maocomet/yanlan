# 智能记忆 v2 + Phase 1 性能统一候选

本轮仅进行隔离整合验收，**没有合并 dev、部署、迁移生产数据库、重启服务或发布 APK**。结论及未测项见下列报告；生产仍为 **NO-GO**，需要复审和用户另外批准。

## 候选来源

| 项目 | 精确版本 |
| --- | --- |
| 任务书 | Draft PR [#17](https://github.com/maocomet/yanlan/pull/17)，文档提交 `cdba46619ca26a66760175691c1f0e56c9a15a9b` |
| 记忆基线 | PR [#16](https://github.com/maocomet/yanlan/pull/16)，`09a737d6aee8772acef6128a880ffb767330c5d0` |
| 性能基线 | `codex/yanlan-perf-phase1`，`e3f0225091447cb9a913a5c18b4e967d6459bd2b` |
| merge-base | `af2f8fc54b0652544befe61f2e0f86008241bb61` |
| 正常合并 | `f31a6fcc1c1149c2096d488d88d8b1a376c361da`，两条父历史均保留，无文本冲突 |
| 集成修复 | `8636d92` 缓存/伙伴权限/退出清理；`019f7b0` 实际缓存及软删除分页测试；`7f56019` 最后一条编辑入口与重复监听修复 |
| 完整联合测试入口 | `55ad8200e9780165711bbbdc5cfa11f3b22caba1`；仅在已验证业务源码上补充完成时延、KaTeX、共读与语音测试 |
| 共读夹具修复 | `e7f41050ff9b1790722540b603dfa9953f0bdcef`；视口变化后等待实际分页几何，保留原交互断言和业务代码 |
| 独立分支 | `codex/yanlan-memory-perf-unified-20261106`；Draft PR 的 base 为 #16 分支，最终文档提交及其 Checks 以该 PR 为准 |

没有用旧 dev 覆盖代码。PR #10–#14、#16 和性能分支的指定 HEAD 都是候选祖先；#15/#17 是独立任务书分支，不机械合并。`src/`、`drizzle/`、Android 原生源码相对 #16 **无差异**，#14 的失效来源保护完整保留。元数据和树签名见 [dependencies.json](evidence/dependencies.json)、[source-lineage.json](evidence/source-lineage.json)。

## 交付与结论

- 保留 Gemini 的首屏 50 条/继续分页、伙伴并发度 2、函数模型缓存、局部流式绘制、多消息同帧队列、完结态公式渲染。
- 修复四处真实语义问题：设置保存后的缓存失效；共享 MCP 目录中的伙伴可用性；退出后的待绘制队列；新用户消息的最后一条编辑入口及增量重绑监听。
- 同一业务源码通过 125 项记忆、310 项聊天、100 项记忆浏览器检查、174 项原聊天检查、共读 12 项和语音 29 项，以及性能与缓存专项、迁移恢复、Android Debug。最终候选须以本 PR 当前 HEAD 的新 CI 为准，不能用早期绿灯代替。
- 两套历史 CI 不是本次组合证明。新增工作流 `memory-perf-unified.yml`，对联合源码执行全套验收；源码提交 `7f56019` 的[首次完整绿灯](https://github.com/maocomet/yanlan/actions/runs/42244285328)作为故障闭环记录保留，后续完整入口和文档 HEAD 另有独立 Checks。
- 实测包含同后端/隔离库的三树对照、500/2000/5000 轮预检、真实 dump→另一隔离库 restore 和兼容功能降级。没有真实付费模型调用。
- 真实 Android 手机、订阅 Session/FCM、生产角色/扩展/迁移起点及真实备份恢复未验；测试全绿不等于获得生产许可。

## 阅读顺序

1. [merge-audit.md](merge-audit.md)：逐提交审阅、冲突与最小修复。
2. [matrix.md](matrix.md)：当前候选测试、复现方法及性能边界。
3. [performance.md](performance.md)：同条件三方实测，不沿用旧百分比。
4. [predeploy.md](predeploy.md)：只读生产证据与尚未解决的门禁。
5. [rollback.md](rollback.md)：41 项迁移、恢复对账及兼容降级草案。
6. [acceptance.md](acceptance.md)：审核、真机和后续发布的人工清单。

证据仅含虚构测试资料、代码元数据及脱敏服务状态。没有生产正文、凭据、连接串、数据库 dump、原生 Session ID 或私有网络拓扑。
