# Kiro P1 任务书：为 Yanlan 新增 Kiro CLI 提供商（首版文本试运行）

日期：2026-12-01
执行：AGY / Gemini
前序：`docs/tasks/kiro-p0-auth-20261201.md` 及其报告 `docs/reports/kiro-cli-p0-auth-result-20261201.md`；`docs/reports/kiro-cli-p0-experiment-20261201.md` §3（Credits 契约）、§4（改动面与功能矩阵）。

## 0. 启动门禁（全部满足才可开始写正式代码）

1. P0-Auth 报告结论为 GO 或 CONDITIONAL GO，且以下三项均为「通过」：
   - Sonnet 4.5 真实流式回合 + 多轮续聊；
   - credits 真实帧与 §3.1 契约对齐（或报告已给出修订契约）；
   - **系统角色忠实性对抗测试通过**（注入的系统角色能稳定压制相反用户指令、不泄漏 Kiro 内置编程助手框架）。此项不通过则本任务书自动作废，停在报告，不写代码。
2. 用户与小喵已审阅 P0-Auth 报告并明确说「进入 P1」。没有这句确认，不开始。
3. 全程在 `yanlandev` + 隔离 PostgreSQL 开发联调；**不部署到 CC 生产机**，不合并业务线分支，不发布 PWA/APK。产出为独立功能分支 + 报告，等用户审阅。代码基线一律以 `codex/yanlan-android-preview-phase2` 最新提交为准（`dev` 为旧基线，不得从 `dev` 开发）。

## 1. 使用边界（继承 P0-Auth §0，硬约束）

- **P0-Auth 实测硬性要求（2026-12-01 报告，P1 必须落实）：**
  - 每次 `session/new` / `session/load` 后、发送 `session/prompt` 前，强制 `autopilot="off"`、`contentCollection="disabled"` 并校验 `currentValue` 回执（默认分别为 on / enabled）。
  - 模型可用性必须先用 `configOptions[id="model"].options` 白名单校验，再兜底捕获 `InvalidModelError`；不得仅凭 `set_config_option` 返回值判断。KIRO FREE 下 `claude-opus-4.5` 不可用（实测），不得列入可选模型除非目录中出现。
  - Credits 解析按实测字段：`params.update._meta.kiro`、`promptTurnSummaries[].usage`、`elapsedTime`；`session_usage` 仅作对账，严禁用于消息 footer；取消/失败且 `promptTurnSummaries` 为空时 credits 存 null；`update._meta.kiro.replay === true` 整帧跳过。
  - 系统角色走 `.kiro/steering/*.md`（`inclusion: always`），每个助手/人设绑定独立受控 `cwd`；自定义 Agent JSON 在 ACP V3 `modes` 中不可用，不得依赖。内置工具定义（4,938 tokens）仍驻留上下文，靠 fail-closed 权限拒绝兜底。
  - 进程 `MemoryMax` 参考活跃峰值 PSS 508.5 MiB 设定（留余量，建议 768 MiB–1 GiB），单路按需启动、空闲回收。
  - 长对话自动压缩（80%）后的角色保持力未验证：P1 须在报告中列为 P2 待测，首版以 Yanlan 侧有界轮换新 session 兜底。

- 单用户私人使用；官方 device flow 登录态；不共享凭证、不提取 token、不伪装客户端、不开公网代理/端口。
- 首版仅文本聊天：不开后台唤醒/定时轮次、不开记忆写入/每日整理/自动轮换、不开 MCP 工具、不开附件/通话/功能模型；服务端对未纳入功能显式拒绝，不静默降级。
- 内置 fs/shell/terminal 工具永久禁用：空 `clientCapabilities` + `session/request_permission` fail-closed。

## 2. 实现范围（按 P0 报告 §4.1 改动面，最小增量）

1. **Provider 与连接**：新增受管连接标识 `kiro-cli`，独立于 HTTP API key 加密连接分支；只存配置与认证状态引用，不走 `/models` URL 探测。提供商开关默认关闭。
2. **运行时**：实现独立 `KiroAcpRuntime`，符合现有 `ChatRuntime` 接口（`src/runtime/interface.ts`、`registry.ts`）；复用 cc-worker 的「配置指纹失效、CAS 租约、收敛日志」设计模式，但进程池、账号目录、绑定表与 Claude P 严格隔离，不共享会话或 CLI flags。进程模型：单路按需启动、空闲回收，`MemoryMax` 受限（上限以 P0-Auth 活跃峰值为准，报告给出数值后填入；超限自动回收并记录）。
3. **上下文**：延续 PR #69 冻结消息与轻量投影；稳态续聊仅当游标/epoch/编辑版本完全一致时走有界 delta，编辑/重生成/配置变更走有界快照新会话。系统角色注入方式必须与 P0-Auth §2.3 实测通过的路径一致，不另发明。
4. **流式与用量**：SSE 流式、取消、异常退出处理与现有 provider 对齐；`generation_usage` 做可空增量扩展（`provider`、`credits`、`runtime_elapsed_ms`、`context_usage_percent`、`usage_provenance`，按 P0 报告 §3.1）；credits 缺失存 null，绝不反推 token/货币；`session/load` 的 replay 帧不入账。
5. **客户端**：`reply-usage.js` 仅对 `usage?.provider === 'kiro-cli'` 显示 `X Credits · Ys`（缺失显示 `Credits 未提供 · Ys`），其他提供商零变动。首版不做连接卡 UI 大改，仅保证提供商可选、模型可选（Sonnet 4.5 第一优先，Opus 4.5 若 P0-Auth 验证可选则一并列入）。

## 3. 测试与回归

- 隔离 PG 跑：`generation-create`、SSE 终态、`usageForMessages`、`ChatRuntime` mock ACP、既有 provider 回归，全部通过才算完成。
- 必测场景：单轮流式、多轮续聊、取消、进程崩溃后不自动重发、非法模型显式报错（不静默 fallback）、credits 缺失显示、replay 不入账、工具请求被拒绝、开关关闭时 provider 不可选。
- 回退方式：关闭 `kiro-cli` 提供商开关 + 停止 Kiro worker 进程；增量可空列对旧代码向后兼容，历史消息保留可读。报告中写明回退步骤并实际演练一次开关关闭。

## 4. 交付

- 独立功能分支（建议 `feat/kiro-cli-provider-p1`，**基线为 Yanlan 最新完整业务线 `codex/yanlan-android-preview-phase2`，不是旧 `dev`**；开工前 fetch 并以该分支最新 SHA 为准，先核对再建分支，不 force push）：正式代码 + 测试。
- `docs/reports/kiro-p1-provider-result-20261201.md`：改动文件清单、测试结果、资源占用（联调实测）、回退演练结果、未纳入功能清单、进入生产前仍缺的事项（如异地备份、生产主机选型）。
- 不得提交凭证、真实聊天、个人信息。完成后停住，等用户与小喵审阅决定是否合并/部署，不自行上线。
