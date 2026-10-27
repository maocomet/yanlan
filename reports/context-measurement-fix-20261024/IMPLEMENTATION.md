# 轮换上下文统计与 GLM-5.2 窗口修复

基线：包含已发布 `c5e1e02` 的 `7888241`，独立分支 `codex/yanlan-rotation-context-measurement-fix`。本轮仅修复统计/窗口与相关前端说明，不改变记忆、Skill、审核、Epoch、触发次数或原有 Claude Session/重试权限。

## 已确认原因

Claude P 原估算只统计可重建的系统提示词与历史消息，未包括工具声明及原生 CLI 上下文。只读核对的一轮记录：后端估算 4,436；上游本轮汇总输入 22,385；其中工具声明本地估算 3,970。汇总输入不是可靠的当前 Session 占用，不能直接累加各轮账单来触发整理。

GLM-5.2 使用智谱官方标准 API，但模型目录没有 context_length，未设置手动窗口；旧代码降级 32,768，再扣输出、安全、工具预留以及维护工具增长空间、乘 80%，实际得到 11,972 的轮换触发线。普通聊天输入预算为 23,683。这些是本地预算，并非模型已验证的真实上限。

## 修改

1. Worker 从公开 `assistant.message.usage` / `message_start` 采集最近一次模型请求的输入、缓存读取、缓存创建及输出计数；`message_delta` 更新累计输出。各模型调用替换前一采样，不相加；原 result.usage 仍用于现有账单显示，不替代 Session 统计。
2. 独立 `context.usage` IPC 事件经既有 External Adapter 的私有控制通道传递，只持久化白名单数字到本 Generation runtime_snapshot，不向浏览器正文流添加事件，不包含 Session ID、提示词或隐藏思考。统计持久化失败不应终止正常回复。
3. 轮换优先使用同 Epoch 的最近模型请求输入＋输出；历史无可靠采样时退回明确标记的后端估算，并补计冻结工具声明。旧汇总输入仅显示为参考，不用其自动触发，不回填伪造的原生采样。压缩事件清除旧采样；换 Epoch 后不沿用旧采样；可执行的普通 retry 清除父采样，Claude Code 原本不允许的直接 retry 继续拒绝。
4. 只在经过核实的官方标准 HTTPS API 根路径、精确 `glm-5.2` ID 上识别 1,000,000 Token 保守官方窗口，元数据及用户手动覆盖仍优先；中转、Coding Plan、未知模型及带认证/查询信息的地址不推断扩大。普通聊天不强制添加输出上限。维护遵守已验证 128K 输出上限，默认选择 16K；不向 GLM-5.2 添加仅 GLM-5.3 Flash 验证过的 low reasoning 参数。
5. 详情区分模型窗口、来源、可用输入预算与轮换触发线，Claude 数字标明“最近一次请求输入＋输出”。对旧保守快照允许按新核实的官方规则重算展示，不修改旧 Generation 冻结内容。

## 证据

- 智谱官方 GLM-5.2 模型页及其直接使用 `glm-5.2` 的标准 API 示例： https://docs.bigmodel.cn/cn/guide/models/text/glm-5.2
- Z.AI 官方模型页（1M context / 128K max output）： https://docs.z.ai/guides/llm/glm-5.2
- Anthropic 官方缓存计数字段和输入组成： https://platform.claude.com/docs/en/build-with-claude/prompt-caching
- 实际代码及只读生产聚合：仅检查预算、数字用量、长度/条数与状态，未输出真实消息、记忆、工具结果或凭据。

## 验证与发布边界

隔离 PostgreSQL、真实本地 Worker IPC（Fake CLI）、生产装配的 External Adapter/Session Coordinator、模拟 Provider 验证数字采集、持久化、读回、压缩清除、非法数据拒绝、旧汇总不触发、阈值/窗口及旧功能回归。不执行真实付费模型测试。

不需要数据库迁移或数据回填。上线后旧 Claude 回复仍显示诚实的估算与汇总参考；下一条正常回复才能取得新字段。不能通过读取 Claude 私有 Session 文件补造采样。CLI 未公开完整输入字段时继续估算，不能声称精确值。

发布须同一源码 CI 全绿、确认自有服务空闲、一致性备份、隔离恢复、兼容只读回退与再次升级验证、真实应用角色权限检查。保留当前所有数据/Session；禁止恢复旧库覆盖新数据、变更 Cloudflare/网络或无关 Claude 服务。实际 SHA、CI、健康检查与手机步骤见交付记录。
