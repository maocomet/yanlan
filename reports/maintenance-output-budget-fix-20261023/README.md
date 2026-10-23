# 维护任务输出预算与完成状态最小修复

此提交记录实现；正式部署 SHA、CI 和备份恢复结果待发布回执确认。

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

需要最终CI、备份隔离恢复、同新结构只读降级演练、实际角色权限、空闲与受保护服务比对全部通过才可发布。不主动触发真实整理或收费模型，不修改/清空历史失败任务、聊天、记忆和原生Session。无数据库迁移；回退采用同数据库兼容只读方式，不恢复旧库覆盖新数据。

## 手机重新验收

新版实际发布后重新打开 https://miao.maomao.im/ ，伙伴→定时任务→日夜轮换。先保持自动关闭，确认绑定对话和Skill，手动点击一次并确认额度。旧失败任务仍保留，查看新任务：成功时检查实际Skill读取、提案保存及周期轮换；湖泊审核后再进入正式记忆。若仍失败，保留新task_id，检查具体输出额度/完成工具提示；不要连续点击以免重复消耗额度。

模拟测试与服务器健康不等于真实GLM/Claude订阅已经验收；原始旧任务的finish_reason无法恢复。本轮不触发Android APK构建、不改DNS/代理或独立Claude服务。
