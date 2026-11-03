# 统一工具箱 v1

## 基线与范围

独立分支 `codex/yanlan-toolbox-v1`，继承 `de1600f`，发布前实际纸页前端、后端、自有 Worker 均为 `7a9088b4137334951a1e52a411d32d0115d2009c`。未使用旧 dev 覆盖任何业务。此前 Claude Code CLI 已恢复并独立固定在 2.1.280；本轮不升级或替换 CLI，不更新自有 Worker 构建产物，不涉及独立 Gateway、代理、网络、DNS、Android 签名。

## 已实现

- 设置 → 功能模型 → 工具搜索模型，复用纸张手风琴选择现有已启用普通 API 提供商及可用模型，显式保存，CAS 防止覆盖其他偏好。凭据继续引用既有 SecretStore，不复制到前端。
- 伙伴 → 本地工具或 MCP 工具 → 具体工具：绿色启用开关之外，新增黄色「工具箱」开关。黄色开启为按需发现，关闭为常驻；授权关闭后黄色保留且不可操作，重新授权恢复原选择。未配置搜索模型时提示配置位置。不同伙伴独立保存。
- `toolbox_search(query)` 调用独立搜索模型，仅发送当前伙伴已授权、该 Generation 冻结且仍有效的工具名称/简介与查询，不提供聊天、记忆正文、Skill 正文或完整 Schema。最多 5 个适用候选；不足时返回较少；无匹配或需求不清有明确状态。不采用强行凑数的兜底工具。
- 主聊天模型选择候选，经 `toolbox_tool(action=describe, tool_id, version)` 获得实际参数 JSON Schema，再 `execute`。后端再次检查 Generation、伙伴、实时权限、冻结版本、先读参数的记录、JSON Schema。禁止类型强转、自动补默认值、静默删除多余参数；不支持的 Schema 明确拒绝，不跳过校验。
- 实际执行递归进入现有受控 Tool Runtime；MCP、记忆等工具的权限、超时、取消、写入保护继续生效。真实目标调用作为具有 parent_call_id 的子记录保存，包含原参数、结果和状态；普通模型上下文仅重放对应外层调用，不重复回放子记录，不重复执行旧工具。
- 普通 API 在本次工具循环内，搜索结果被成功读参消费后缩成回执；完整参数被成功执行消费后缩成回执。下一轮历史、retry、Claude P 新建 Session 重建一律使用简短发现回执，真实执行结果保留。
- Claude P 使用现有 MCP Bridge，工具名、参数及执行语义与 API 一致；正常 resume 不重放旧历史，授权/工具版本改变按既有配置哈希机制 new，fork 保持原语义。私有 toolbox_catalog 不进入 Provider/Worker 声明或公开 Generation 快照。
- `wakeup_decide`、维护控制及 Skill 入口不进入工具箱。唤醒按原 lease 校验，send/silent 控制固定提供；普通聊天不提供唤醒控制工具。后台上下文轮换继续用原完整原生记忆/Skill 工具，避免绕过审核转换。

## 数据与兼容

无数据库迁移、无新表、无新增角色授权。全局选择保存在 `user_preferences.data.functionModels.toolSearch`，伙伴模式保存在 `agent_settings_v03.config.toolbox`，默认缺失表示保持全部原有常驻行为。旧客户端保存记忆/工具开关时保留 toolbox；多个黄色开关使用现有 actor 行锁原子合并，避免相互覆盖。旧 Generation 无 catalog，按原流程读取。

本次仅新增直接、精确的 Ajv 8.20.0 / ajv-formats 3.0.1 引用；均为现有 Fastify 依赖体系中的版本。锁文件调整包含已有依赖的提升位置变化。生产依赖扫描见同目录 JSON，当前 0 告警，不代表永远无风险。

## 文件

- 新模块：`src/toolbox/{core,service,routes}.ts`。
- 装配/授权：`src/server/app.ts`、`src/managed-memory/service.ts`、`src/tools/tool-set.ts`、`src/chat/generation-create.ts`、`src/runtime/types.ts`。
- 因果历史及短回执：`src/context/{tool-transcript,history}.ts`、`src/chat/lifecycle.ts`、三种普通 API Runtime。
- 声明隐私：`src/external/adapter.ts`、`src/routes/generation.ts`。
- 共用纸页 UI：`ui/diary/{live,resources}.js`、`prototypes/diary-v1/{app.js,style.css}`。该 prototype 目录中的 shell 是现有真实连接前端的复用来源，并非另建静态 Demo。
- 测试：`tests/toolbox*.ts`，专用窄范围 CI `.github/workflows/toolbox.yml`。

## 限制与真实验收边界

- 独立搜索模型本版选择普通 API 连接；主聊天模型同时支持普通 API / Claude P。不能把 Claude P 订阅直接当独立搜索模型来选择。
- Claude 原生 Session 无法选择性删除已收到的单次搜索或 Schema 结果；正常 resume 中这些内容仍可能占原生窗口。只能控制返回体积和新建 Session 时服务器的历史重建，不能声称完全不占上下文。
- 搜索和读参也占现有工具循环轮次，保留既有上限；搜索是独立模型用量，不混入主聊天模型的 Token 汇总。未主动调用真实收费模型，因此自然语言选工具质量仍需手机真实模型验收。
- 当前目标工具须通过现有 JSON Schema/Ajv 支持范围；异步、外部引用或无法验证的 Schema 不执行。
- 本轮不构建 APK。PWA 使用新版 UI；已安装 Preview 3 仍用其打包界面，需未来 APK 更新才能看到新入口。旧 APK 的原有聊天和权限保存继续兼容。

## 最简手机验收

1. 刷新 PWA，设置 → 功能模型 → 工具搜索模型，选择现有提供商/模型并保存；离开重进确认。
2. 伙伴 → MCP 工具或本地工具 → 具体工具：先启用，再开启黄色工具箱。关闭绿色后检查黄色不可操作但记住选择；另一伙伴不应同步改变。
3. 使用新测试对话，说「请找一个能……的工具来……」。检查先搜索、读参、执行，实际结果正确；不匹配需求应明确没找到，不执行凑合工具。
4. 关闭某个工具，再要求使用，确认不能执行；再次正常聊天、发送附件并查看历史不受影响。
5. Claude P 也可验证相同闭环；首次工具配置改变允许按既有机制重建 Session，原聊天仍在。定时唤醒原有 send/silent 行为不需要工具箱搜索。

构建/测试、CI、实际发布 SHA 和备份回退结果另见交付记录；没有真实模型调用或 Android 真机测试的项目不视为已验收。
