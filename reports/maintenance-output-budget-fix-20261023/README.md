# 维护任务输出预算与完成状态最小修复

已安全发布至 https://miao.maomao.im/ 。正式前后端实际 SHA 均为 **`75797ce6172a4be9f53137e2f012fc18837347c5`**；文档后续提交不代表再次部署。独立功能分支 `codex/yanlan-maintenance-output-budget-fix` 继承 b28e3a5/d94689f，未覆盖旧 dev 或其他分支。

## 已核实的原因与证据边界

此前正式前后端 d94689f。失败任务三次使用普通兼容 API 的 GLM-5.3-FlashX，每次官方 outputTokens=2048，reasoningTokens=2039/2043/2028，正文和工具为0；没有提案或 Epoch。冻结 outputReserve=2048 由 Lifecycle 传入 Runtime，后者明确写入 max_tokens，这是已核实的代码因果关系。历史没有保存原始 finish_reason，不能事后证明其一定为 length，也不改写旧失败记录。

参考官方资料（2026-10-23核对）：
- https://docs.z.ai/guides/vlm/glm-5.3-flash ：Flash/X 128K输出；强制思考，不支持关闭。
- https://docs.z.ai/api-reference/llm/chat-completion ：max_tokens、reasoning_effort=low/high/max，以及 finish_reason 契约。

## 修改范围

- `src/context/budget.ts` 增加维护专用策略；普通聊天 resolver 不变。正式官方标准 API 端点与确切模型双重匹配，未显式配置时默认16384输出、默认 low 思考强度；保留用户明确输出和思考配置，绝不关闭思考。已知提供商元数据上限取更严格者，不超过总窗口；**不扩张原输入窗口**，较大输出使输入预算下降，沿用原因果分段。
- 不将原厂能力套用到第三方同名模型。其他模型优先读取 provider_model.raw_metadata 的明确输出上限；无可靠上限且无明确参数时不擅自扩大原2048降级值。此类模型可能仍需用户配置真实输出能力。Claude P 维护参数保持原样。
- OpenRouter/兼容API、DeepSeek、GLM现有流式循环仅对维护 Generation 追加有界诊断：每轮 finish_reason、output/reasoning tokens、正文长度、工具调用数量及输出上限。利用现有 generation_event 和任务 events 持久化，无新增表或迁移，不保存正文/参数/URL/密钥。
- `src/rotation/diagnostics.ts` 严格字段白名单；明确 length 或未完成且用量达到上限时报 maintenance_output_exhausted。stop却未finish单独报 maintenance_finish_missing，未实际读Skill报 maintenance_skill_unread。原始原因缺失时标未知，不能伪造。
- runner保留真实Skill/提案/finish校验；确定性错误不原样付费重试，暂时性故障保留原有限重试。失败事件包含具体阶段、attempt、Generation与分段关联和诊断。租约行锁下原子更新任务与已终止分段状态，防止旧owner覆盖新状态。
- UI仅绑定后端具体错误提示，未调整页面视觉、导航或正常聊天限制。

## 验证与发布门槛

隔离PostgreSQL、虚构资料、模拟上游；覆盖reasoning耗尽2048、未知finish但达到上限、stop无工具、length、正常Skill/finish/提案闭环、窗口与提供商上限、正常聊天保持2048、Claude P参数不变、失败不修改正式记忆或创建Epoch、有限重试。完整流水线见 `.github/workflows/context-rotation.yml`。

本地结果：Lint、TypeScript通过；API Runtime/预算组合79项通过；最终预算专项与上下文预算10项通过（与前组合有重叠）；轮换/多轮上下文/Claude P/兼容回退41项通过，其中轮换26项；Generation创建26项通过；实际前后端＋隔离库浏览器15项通过。初次将Generation创建套件作为无数据库单测运行时被安全保护拒绝，随后提供独立测试库重跑26项全部通过，未跳过检查。

最终快照 `75797ce6172a4be9f53137e2f012fc18837347c5` 的CI全部步骤通过：[39976035471](https://github.com/maocomet/yanlan/actions/runs/39976035471)。含完整迁移/旧版升级、记忆/Skill/MCP/聊天回归、实际浏览器及Android JS资产策略检查，未构建APK。

需要最终CI、备份隔离恢复、同新结构只读降级演练、实际角色权限、空闲与受保护服务比对全部通过才可发布。不主动触发真实整理或收费模型，不修改/清空历史失败任务、聊天、记忆和原生Session。无数据库迁移；回退采用同数据库兼容只读方式，不恢复旧库覆盖新数据。

## 手机重新验收

新版实际发布后重新打开 https://miao.maomao.im/ ，伙伴→定时任务→日夜轮换。先保持自动关闭，确认绑定对话和Skill，手动点击一次并确认额度。旧失败任务仍保留，查看新任务：成功时检查实际Skill读取、提案保存及周期轮换；湖泊审核后再进入正式记忆。若仍失败，保留新task_id，检查具体输出额度/完成工具提示；不要连续点击以免重复消耗额度。

模拟测试与服务器健康不等于真实GLM/Claude订阅已经验收；原始旧任务的finish_reason无法恢复。本轮不触发Android APK构建、不改DNS/代理或独立Claude服务。

## 实际发布回执

- 最终CI成功后封存精确源码和独立依赖，核验9498个文件及4个包内链接；运行目录、后端healthz build与正式入口HTML SHA一致。后端healthz/readyz及正式首页HTTP200，匿名轮换管理接口401。
- 在真实空闲条件与数据库创建门禁下停止自己的写入进程，完成数据库/附件/头像/Session文件/配置及旧构建一致性备份；隔离库实际恢复，全部表与序列指纹一致，约束有效，257个持久文件校验通过。备份为本机root私有备份，尚无异地副本。
- 无新数据库迁移或正式表结构更改，迁移仍为28项至0027。真实服务Unix身份连接的有效应用角色验证五张轮换/审核表，未创建生产虚构数据；近期未见42501或database_error。
- 旧失败任务仍为failed/3次，原三次Generation、零提案与零Epoch均保留；没有给历史回填猜测的finish_reason，没有自动重新执行，也没有修改真实记忆。历史分段旧状态不做追溯修写，新任务失败收尾使用已修复事务。
- Yanlan自用Worker代码仍为8ed37daa27bb873e78abacf2e45cec731f7f750c，仅因后端依赖重启自己的单元，健康通过。独立Claude Gateway/Worker、Tunnel、GOST、备用Xray的状态与PID不变，共享current链接不动。没有修改DNS、网络、凭据或构建APK。
- 没有主动运行真实收费模型、没有重复触发旧整理任务。自动化和部署健康通过不等于真实GLM整理已经人工验收；16384＋low也不是保证任意长任务必定完成，仍受真实模型/接口和因果分段预算约束。

### 回退

当前数据库兼容只读降级产物已保留，隔离升级→只读→再升级回归通过。私有助手包括空闲与创建锁门禁，拒绝打断活跃生成和维护任务：

```sh
sudo -n python3 /var/lib/yanlan-maintenance-budget-release-20261023.py rollback
# 解决故障、验证并确认空闲后恢复同一封存版本：
sudo -n python3 /var/lib/yanlan-maintenance-budget-release-20261023.py resume
```

不恢复旧生产数据库覆盖新增聊天，不删除迁移列、提案、失败任务或原生Session。旧版本构建和配置保留；本轮具体备份路径、详细回执、恢复手册及私有日志留在服务器root专用目录，不提交Git。发生严重故障先保护数据，再按该兼容方案处理。
