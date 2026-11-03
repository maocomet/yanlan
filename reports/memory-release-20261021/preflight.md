# 新记忆与多轮上下文：受控发布前检查

> 此为历史检查记录。用户随后确认 Session 轮换语义，两个阻断已修补、演练并完成受控发布；当前结果见 [正式发布记录](release.md)。

2026-10-21。**结论：发现关键兼容性问题，按用户规定停止正式发布。未合并发布分支、未迁移、未切换、未重启服务。**

## 已核实版本与关系

| 对象 | 实际状态/证据 |
|---|---|
| 正式纸页前端 | `ef97d9f8808eb7555ee69e576bc17ddc1785cbcb`；实际服务为 `yanlan-paper-ui-review.service`，不是名称更像前端的 `yanlan-diary-connected.service`。以前者当前WorkingDirectory及既有发布脚本交叉核对 |
| 正式后端 | 同为 `ef97d9f`；运行目录与 `/healthz`、`/meta` 的build一致；health/readiness均200 |
| Yanlan自身Worker | 共用current仍指向 `565873e42ca6a716fe168bf2aeec5f2257c85d25`；私有Socket health/readiness均200，active_runs=0 |
| 记忆完整性分支 | `codex/yanlan-memory-integrity-recall`：`bb40ee5` |
| 上下文完整性分支 | `codex/yanlan-conversation-context-integrity`：`a97e7ad`，完整包含 `bb40ee5` 和正式 `ef97d9f` |
| 远端分支 | 只读核对28个head；本地都有对应对象，全部为 `a97e7ad` 祖先，无新出现的分叉成果需要合并 |
| 默认分支 | 仍为 `dev`，相对当前开发基线落后332次提交；不向其机械合并，不覆盖默认分支 |
| 当前审计分支 | `codex/yanlan-memory-release-preflight`，从 `a97e7ad` 分出，仅保存本次审计文档 |

证据：`git ls-remote --heads`、逐head `git merge-base --is-ancestor`、`git diff`、systemd选定非敏感属性、本机公开健康接口及现有发布脚本。详细部署路径和状态收据放在Git外的受限运维目录，不包含凭据或用户正文。

### CI

- [上下文完整性CI 39555256713](https://github.com/maocomet/yanlan/actions/runs/39555256713)：success，head `4843d29`；至 `a97e7ad` 仅文档变化。425项Vitest、11项前端基础测试、157项主浏览器检查及诊断/导航检查通过。
- [记忆完整性CI 39539220559](https://github.com/maocomet/yanlan/actions/runs/39539220559)：success，head `0f2f68b`；至 `bb40ee5` 的src/ui/prototypes/drizzle/package范围无差异。
- CI通过不等于生产升级及数据兼容回退已经演练。此前测试覆盖新版本内部new/resume/fork，没有覆盖从旧正式工具声明升级后，配置哈希对现有Session的影响；本次发布前检查补出了此缺口。

## 正式环境只读结果

- 后端、实际纸页前端、Yanlan自身Worker均active/healthy。
- 审计时active Generation=0、活动Claude绑定=0、planned/running Claude run=0；但**持久保存的Claude Session有1个**。没有读取或输出其Session ID、聊天、提示词、记忆内容。
- 正式固定槽位重复组统计为0；这只是结构性检查，不等于四卡真实内容已验收。
- 磁盘约74GiB可用，内存available约5.7GiB；当前没有资源不足阻碍。
- 保护服务：RikkaHub Claude P Gateway/Worker、GOST、备用Xray和共享Tunnel均在运行，本轮未操作其服务或网络配置。
- `ssh cc` 在沙盒中未解析为已有别名；未修改SSH。当前运行主机上的服务与私有路径可通过既有sudo授权审计，普通沙盒限制经正常审批机制处理，未修改权限配置。

## 数据库迁移

正式运行数据库配置与本次核对的数据库一致（只在内存比较配置，未输出连接字符串或密码）。

- 迁移表20行，即0000—0019。
- 已应用20条的时间戳与SHA-256，逐条匹配新源码迁移前缀。
- 新源码总26条，仅以下六条待执行，没有其他待处理迁移；对应新列当前均不存在。

| 待执行迁移 | 语义 |
|---|---|
| 0020_memory_append_epochs | 当前正文/追加epoch与索引 |
| 0021_memory_versions | 记忆版本与完整历史分页索引 |
| 0022_legacy_memory_clear_index | 旧清空审计屏障索引 |
| 0023_social_versions | 人物/事件版本 |
| 0024_conversation_memory_initialization | 会话级ALWAYS初始化快照 |
| 0025_context_tool_transcripts | 工具因果快照及实际模型结果 |

未执行任何正式SQL写入或迁移。

## 阻断一：升级会使既有Claude P Session进入新建路径

源码链路：

1. `src/chat/generation-create.ts:436` 将model、systemPrompt、完整tools、capabilities、params计算为配置哈希。
2. 新版17个记忆/社交工具由通用Schema改成独立Schema，并新增两个只读档案工具，完整tools序列必然变化。
3. `src/cc-worker/session-coordinator.ts:27` 在binding哈希与新哈希不同时返回 `{mode:'new', clearActiveSession:true}`。
4. 这是原有“真实权限/模型/人格变化时隔离Session”的安全机制，不能为发布简单移除或跳过。

使用旧正式构建和当前构建**真实导出的工具声明**，固定相同虚构model、提示词、capabilities和params，调用当前实际computeCcConfigHash/planCcSession，得到：

```json
{
  "fictional_only": true,
  "old_memory_tool_count": 17,
  "new_memory_tool_count": 17,
  "additional_archive_tools": 2,
  "schema_changed": true,
  "model_and_persona_unchanged": true,
  "configuration_hash_changed": true,
  "planned_mode": "new",
  "would_clear_existing_session": true,
  "model_requests": 0
}
```

这不是拿真实Session尝试升级，也没有执行CLI；它证明当前发布代码在“只改变已授权工具声明”的升级案例中会选择清除绑定并新建会话。正式环境确有已保存Session，因此不能直接发布后再观察是否被重置。

**最小修补方向：** 为已知受控升级建立可验证的兼容版本判定，区分工具Schema表示变化与真正的人格、模型、MCP归属/权限变化；仅在旧快照与新有效权限可以证明兼容时继续使用原Session。不手工伪造binding.config_hash，不全局忽略哈希，不编辑Claude原生会话文件。无法证明兼容时应阻止该操作并明确说明，不能静默重置。

验收必须新增“旧正式工具集+已有虚构Session→新工具集”的升级测试，且真正的权限/模型/人格变化仍保持隔离规则。已有Session的正常resume、fork与运行失败恢复均应再次回归。

## 阻断二：目前没有已验证的兼容回退产物

旧正式 `ef97d9f` 的 `src/managed-memory/service.ts`：

- `get`读取所有同memory_id追加，未匹配当前append_epoch。
- 自动召回同样没有epoch过滤。
- 更新/追加/清空没有新expected_version原子保护；旧append写入也不携带当前epoch。

因此，新版本清空并将epoch推进后，把代码直接切回旧版可能读回旧追加，或将新追加写入错误epoch；旧写入还可能绕过新并发保护。旧代码对会话ALWAYS、跨轮RECALL、工具上下文也没有新语义。

旧迁移不会自动约束“调用者必须传expected_version”；仅保留数据库新增列，不足以让旧代码安全。既有9d3aa7b/ef97d9f回滚脚本是当时无Schema变化的恢复脚本，**不能直接用于本次数据语义升级**。

仓库中未发现覆盖全部写入口的维护/只读降级开关，也没有已构建并完成升级后数据演练的兼容回退版本。故不能宣称满足本次回退要求。

**最小修补方向：**

1. 准备独立保留的兼容后端产物：保留epoch、版本校验、四卡保护、私有快照脱敏及历史读语义。
2. 为维护/回退提供统一只读保护，覆盖普通API、消息编辑/retry、记忆写入、私有MCP Bridge写入及可能触发工具的后台路径；先停止新增写入、核对活动任务，再切换。
3. 可先回退纸页前端/关闭新入口，后端必须继续拒绝旧客户端缺少expected_version的不安全写入；不把降级界面当作绕过权限的理由。
4. 用全新虚构库执行20→26迁移，产生发布后新聊天、新追加、清空、恢复和修订，再切兼容后端验证：旧追加不复活、新版本/新聊天不丢、原工具不重执行、回到新版仍可读。不得以恢复旧备份覆盖新数据。
5. 明确降级时哪些能力只读/暂不可用。若只能安全只读，应如实标识，不声称所有聊天能力可用。

## 各发布阶段实际状态

| 阶段 | 本次结果 |
|---|---|
| 分支、CI、服务、资源、迁移只读检查 | 已完成 |
| 旧工具声明升级Session复现 | 已完成；确认阻断 |
| 生产一致性备份及隔离库实际恢复 | **未执行**：已在发布前兼容性关口停止，不为注定无法通过的切换额外复制私人数据库 |
| 兼容回退构建与升级后数据演练 | **未完成**，目前无可声称安全的产物 |
| 实际发布分支合并 | **未执行**；不将开发分支或默认dev冒充已发布 |
| 0020—0025正式迁移 | **未执行** |
| 前端/后端/Worker更新及切换 | **未执行** |
| 真实模型烟雾测试 | **未执行**，调用0次，不读取私人对话验收 |
| DNS/Cloudflare/SSH/防火墙/代理/Android | 均未修改或触发 |

原正式构建、Worker current、配置及数据保持原样；没有复制/打印任何密钥、真实聊天或记忆正文。

## 重新打开发布门槛后的顺序

1. 先在隔离开发分支修补上述两个问题、构建兼容回退版本并完成虚构升级/回退回归。
2. 以当前实际生产 `ef97d9f` 为可追溯起点建立明确发布分支；重新检查远端新增提交，再安全合并已验证的最新成果，保留现有历史，不覆盖落后dev。
3. 部署前构建全部不可变产物，保存前/后端和Worker配置及恢复指令。确认无活动生成后进入短维护窗口，冻结相关写入，对正式数据库、附件及持久状态建立一致性受限备份。
4. 把**该次新备份**恢复到隔离库，校验全表数据指纹/数量、迁移和约束、附件哈希与持久状态；只把“通过/失败”写报告。归档可读不算恢复验证。
5. 在所有门槛通过后执行必要加法迁移，配套切换前/后端和Yanlan自身Worker；沿用原网络、身份与原生Session，不移动其他项目共用current。
6. 健康/登录/会话/记忆/MCP/附件检查通过后，使用新虚构伙伴或会话做有调用次数及Token上限的真实API和Claude P烟雾测试；不对真实资料做清空、删除或恢复测试。
7. 完成后再给手机验收清单：ALWAYS首轮冻结、第二轮RECALL到第三轮保留、旧工具结果不重执行、HTML连续三轮版本、回忆/思考切换、真实CLI new/resume/fork与断线恢复。

当前手机上仍是旧正式版本，**现在不能按新版已上线进行验收**。发现登录、生成、历史串台、重复工具、记忆覆盖、附件、Session或数据库严重问题时，先冻结相关写入并保留最新数据，再执行已演练的兼容切换；不得删列或用发布前数据库自动覆盖。

本轮遵守用户的停止条件，交付发布前检查和阻断证据，不把“CI全绿”或“有旧release”冒充安全发布/回退已经完成。
