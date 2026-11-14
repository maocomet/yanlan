# 召回审核器 B/C 与 D 发布准备

状态：开发与隔离验收候选；**尚未部署、未合入 dev、正式召回未改变**。

基线：阶段 A `ba03db2577cdf223071985caca4d9a3e9d9ea31a`（PR #27），任务文档 `464f0cf`，独立分支 `codex/yanlan-recall-reviewer-shadow-bcd`。没有引入旧 dev，也没有重建记忆、聊天或 Claude Session。

按用户后续要求，最终生产发布等待 Antigravity 的天空 UI 独立 PR。到时检查其祖先与独有修改，在新联合候选中解决冲突、重新跑相关联合验证，再执行原任务书安全门禁；当前不能宣称已上线。

- [架构、安全与限制](architecture.md)
- [验收与证据](acceptance.md)
- [迁移、兼容回退和联合发布清单](release-plan.md)
- [真实浏览器证据](browser-evidence.json)、[合成协议对照](synthetic-reviewer-evaluation.json)、[线程隔离](thread-evidence.json)、[真实隔离恢复](migration-evidence.json)

正式自动 RECALL 继续用原有逻辑。审核器只支持 `off | shadow`，服务端拒绝 active；没有配置/单独同意时不发模型请求，保存模型不等于同意外发。现有向量检索的 off/shadow/active 与新审核影子互相独立。

真实手机、真实付费审核模型、正式生产迁移/恢复与联合发布后的功能验收尚未执行。未调用付费模型，未外发私人记忆。没有构建 Android APK；现有 APK 的本地打包前端不会因为未来网站部署而自动更新，此次网页能力进入 APK 仍需后续客户端构建，不冒充已同步安装包。

实现提交：`3970671`（核心/迁移）、`b2d24dc`（输出参数能力兼容）、`297a3a8`（设置/测试/CI）；后续固定码诊断与最终报告见本分支提交历史。
