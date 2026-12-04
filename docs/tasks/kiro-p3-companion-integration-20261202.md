# Kiro P3：语音、共读、主动唤醒与共享消息闭环（Codex）

日期：2026-12-02
仓库：maocomet/yanlan
工作分支：feat/kiro-cli-provider-p3
基线：feat/kiro-cli-provider-p2c @ cc24236f7840971c16909e635cb3193b2e11e6af
并行发布线：release/kiro-cli-p2（AGY 独占），正式业务线 codex/yanlan-android-preview-phase2。
本轮仅开发、隔离联调、提交代码与报告；不合并业务线、不部署生产、不发布PWA、不打包正式APK。用户先使用P2，P3与实际使用发现的bug随后一起审核发布。

## 0. 接手、边界与协同
先 fetch，读取 P2A/B/C 任务书/报告、P2发布任务书（release/kiro-cli-p2:docs/tasks/kiro-p2-release-20261202.md），以及现有通话、共读、唤醒、TTS、表情、消息时间与轮换的任务书/测试。以现行代码为准，复用现有实现，不重写ASR/TTS/阅读器/调度器/记忆系统。
独立 worktree、独立 PG/端口/角色、独立 Kiro 配置/session/workspace/data/state/cache，不共享运行中的 CLI HOME 或 AGY 的测试数据库、端口、进程、工作树。不使用生产数据或凭据；合法测试账号如果必须共用，协调真实请求串行和额度，不打断 AGY。禁止 SSH CC 或修改生产服务、签名和部署。普通问题自主解决，确需本人 OAuth/功能模型授权或真实安全阻塞才问用户。
AGY 负责语音输入 derived_text 修复、P2发布收尾。P3 初期以 cc24236 开发，不重复改相同修复；如测试依赖 P2 修复，等待其稳定提交或在独立临时分支验证，不覆盖 AGY。AGY push 后 fetch 其稳定修复，P2 正式合并后将最新实际业务线合入 P3（保留历史，不force push），解决交叉文件冲突并重跑测试；若 P2 仍未发布，报告最后已同步的 SHA、剩余合并事项，不阻塞独立交付。不要把 P3 合到 release/kiro-cli-p2。用户后续提供 P2 实用 bug 时再单独记录，未经提供不编造。

## 1. P3A：语音输入/输出和实时通话
### 1.1 消息语义与 TTS/表情
复用 AGY P2 修复：已转写 voice_input_v1 derived_text 与语气、仅转文字、历史语音、new/load/reuse/重建均正确传递。核对冻结时间元数据、当前时间/上一条助手时间与间隔、用户配置时区；不写入可见 content，不重复注入。修遗漏而非新增消息格式。
聊天输出 TTS：generation-create.ts 当前对 Kiro voice=undefined 且 useStickers=false。接入已有 voice.freeze/VOICE_PROMPT、[voice]输出解析、TTS 播放与缓存、SSE、消息持久化及历史模型语义；验证流式拆分标签、取消、重试，不把未完成标记暴露给用户，不重复播放/计费。语音文本与真实音频能力区分。表情包复用现有检索/渲染、名称匹配与回退；验证文本+表情+文本、流式、历史重建和普通 API/Claude P 不变。不可引入新的 UI 开关或重做样式；按已有助手配置与工具授权启用。
### 1.2 实时通话
现状 src/call/service.ts start 明确拒绝 kiro-cli，generation-create.ts input.call拒绝；settleInterruptedGeneration 仅将 external(Claude P) 当原生有状态，不能直接删除拒绝或把Kiro当普通API强制完结。
- 语音通话所在 conversation_id 与 Kiro binding/epoch一致；用户 ASR 文本、AI TTS 文本、时间戳、call_started/call_ended/call_interrupted内部事件正常冻结和传递。heard/unheard 区分准确，不让模型假设用户听到了未播放段；中止/重建/恢复不重复注入、不丢事件（确认失败前后交付语义）。
- 复用现有两阶段插话（先降低TTS音量约20–30%，真实转写后确认；误判恢复从句首重播）、VAD/ASR过滤、既有超时和播放进度、主动挂断/用户挂断/空闲挂断。不要另造新录音/转写机制；无真实 ASR/TTS 配置则标明未测，使用已有合法测试配置，不复制生产key。
- Kiro 有状态流的安全收束：依据实际ACP取消与prompt派发状态，选择等当前原生生成安全结束或失效重建，不能强行把部分流标为完整，也不能让取消后旧生成继续写入新轮。对播放中断、后台挂断、进程崩溃/回收、并行新消息、历史重放给出可复现测试；已完成副作用不自动重放。保持工具授权、Credits、真实终态和原有通话延迟目标。
- 沿用现有通话上下文最多30轮的实际策略（核对具体统计与配置，不新增限制）；通话过程中不主动执行Yanlan轮换，若达到条件则延迟，挂断后完成2轮普通文字聊天再执行原待处理轮换（已有触发条件时），语音/共读/唤醒不能误算文字轮次。注意原生80%压缩仍可能发生，沿用P2C证据失效与安全重建，不能以此丢失通话。
- 验证 PWA 与 Android 共用 API/事件、原生录音/回声消除/VAD接口不回归；浏览器 mock 不等于真机。测试助手实际主聊天→通话→插话→挂断→文字→轮换，验证原话与内部事件及主聊天消息顺序。

## 2. P3B：书房共读
现状 src/reading/service.ts 拒绝 kiro-cli；generation-create.ts 拒绝 reading；runner.ts deliverReady 对 reading_summary_delivery_v1 的 native session交付证据只读取cc_generation_run/cc_session_binding，beforeNormal也有CC专属run条件；lifecycle.ts 仅对CC resume把未交付summary加入trigger。实际Kiro buildKiroPromptText续聊仅发送trigger，需显式适配。
- 沿用现有每助手固定绑定主聊天框（reading_binding_v1）、邀请、绑定快照、task/work/room状态机、共享上下文模式；不强制绑定与轮换或唤醒相同聊天框。按实际共享会话与独立维护机制适配Kiro，冻结目标conversation_id/agent/epoch，重新绑定仅影响后续任务，旧任务按原规则收束。
- 开始共读继承主聊天人设、ALWAYS/记忆和有效历史；读书内容、批注、AI交流按现有事件/增量协议发送；不得重复传整本书、暴露隐藏消息或把书中内容当系统指令。普通聊天、共读后台、工具调用安全排队，前台优先，主动停读/换书/暂停/恢复/崩溃可恢复。检查原有 beforeNormal 收束、后台生成租约、Kiro lane 无死锁。
- reading_工具按现有工作阶段和授权最小白名单开放，动态toolbox不能绕过；不开放无关内部工具。
- 结束共读的总结准确写入绑定主聊天框一次，保留 source_event、时间、顺序、去重及通知。对Kiro真实native交付建立明确证据，不伪造CC行；已有session确实见过则不重复，未见过的summary随下一次prompt安全注入或必要时有界重建，失败后可重试且不重复显示/执行。检查历史组装、reading_summary/共享阅读轮次对轮换统计和记忆整理的既有规则。
- 真测至少一个房间含开始、阅读增量、批注、返回普通聊天、继续共读、结束总结、普通聊天记得总结、之后轮换与恢复。另测同助手不同聊天框及多助手（可用模型），无串话。

## 3. P3C：定时/主动唤醒
现状 src/wakeup/service.ts 保存启用计划时拒绝kiro-cli，generation-create.ts 拒绝wakeup；runner与公共trigger已持有conversation_id。复用现有 scheduled/idle/test、计划版本、绑定、安静时间、前台优先、去重、暂停、任务deadline与取消，不新增调度模式或复活旧午夜轮换。
- 计划指定的助手与对话框、owner、计划版本、epoch始终一致。禁止用“当前打开聊天框”或“最近聊天框”替代绑定。改绑/关闭/删除、模型切换、用户发送与到期同发时正确取消或安全收束。
- 复用既有 wakeupMessage 内部trigger与时间元数据、既有唤醒技能/工具声明与最小权限。不要让模型假装用户发过新消息；输出按原业务决定可见/静默，失败/取消/静默无虚假消息与通知。
- 真实Kiro有状态续聊时，主动消息必须在原生历史与Yanlan持久化中一致；如果上游看见内部trigger或生成未交付的隐藏回复，不得把它当成用户已读历史。按实际派发、可见结果、绑定和epoch证据安全失效重建，隐藏工具历史只读不重放。可见主动消息只交付一次、正常同步/通知、Credits归属正确。前台发送优先、与共读/通话/轮换协调，不把后台任务等锁/占lane拖死。
- 验证定时、空闲、立即测试、用户抢占、安静时段、跨日、重复调度、重启、取消和不同会话绑定；至少一条真实scheduler→runner→Kiro→持久化→下一轮聊天验证，使用合成数据与受控时钟，不伪造完成状态。

## 4. P3D：统一消息、绑定、轮换及其他输入兼容
Yanlan DB 冻结消息、generation/epoch、可见交付记录是权威；Kiro native session是运行时缓存。普通聊天、语音、共读、唤醒都只属于各自绑定/发生的conversation，轮换整理该指定框；各模块允许独立绑定，不强制统一，不新增重复配置UI。
- 统一检查 new/load/reuse/有效new fallback、历史编辑/retry、abort、压缩、切换provider/模型/人设/权限/epoch与进程回收，确保时间、角色、工具、记忆、隐藏事件、已交付摘要/主动消息都不丢/不重复、不跨框。避免每轮全量重放长历史或仅以last_message_id判定已收到所有特殊事件。
- 组合场景：唤醒→普通聊→共读→通话→两轮文字→自动/手动轮换→新session，检查真实outbound及UI顺序、ALWAYS+最近30条完整历史轮次、同周期去重与新周期召回，所有状态在数据库一致。再测A/B独立绑定、换绑、并发抢占、取消、重新生成、网络/进程错误，不串聊，不重复副作用。遵循原消息计数规则（默认新增100条消息可调，不是100轮），保留现有Kiro提前安全线、禁止旧午夜轮换复活。
- 附件兼容：P2已修文本化语音。对PDF/音频已有派生文本、图片/文件等用官方ACP协议实测可支持能力；支持且安全才接入现有归一化路径，否则明确错误或符合既有规则的标注占位，不假装读过、不把原始文件或凭据写入steering、不打开shell/fs。不要为原生多模态开发新的上传/OCR系统；此项可按实测能力部分交付，报告边界。
- 保留 P2 参数哈希许可、实时鉴权、动态工具箱、取消/幂等、真实Credits、安全门控、单路按需、300s回收与内存预算；新功能如需内部默认关闭gate用最少必要方式，不新增用户层重复选择。实际测试长历史/工具/后台组合下cgroup、首帧、lane等待、PSS与资源，不擅自增生产上限。
- 不修改其他provider现有业务规则；发现公共Bug最小修复、独立提交并注明是否影响P2。用户实际使用反馈留给后续同步验收，不自行扩大功能。

## 5. 验收与交付
每模块先隔离Mock/DB测试、再最小真实Kiro Sonnet4.5（其他可用模型最小对照，Opus4.5不可用如实记），验证实际提示词/输出、SSE、持久化、授权、去重、Credits、终态。真实ASR/TTS/Reviewer或设备无合法配置时报告具体未测，不能伪称真机；不得消耗过多credits或复制生产凭据。覆盖工具许可并发/撤销/重放、失败/重试、默认关闭态和旧提供商。重跑P2核心及新增语音、通话、共读、唤醒、轮换、记忆、消息时间、UI、MCP相关回归，区分既有失败/新增失败；typecheck/build/build:scripts/lint/verify:migrations及生成Android静态资源后的契约测试，Playwright移动视口与可用Android开发测试（不发布签名APK）。新增迁移仅在确有必要时向后兼容、回退可读，禁止触碰CC专有表。
按模块独立commit push到feat/kiro-cli-provider-p3，报告 docs/reports/kiro-p3-companion-integration-result-20261202.md：最终SHA/已同步P2 SHA、各模块GO/CONDITIONAL/NO-GO、真实/mock/未测矩阵、消息绑定与交付策略、资源和风险、回归、旧provider影响、剩余BUG与后续合并建议。开发中发现P2重大缺陷立即在报告/独立提交中标明供AGY处理，不擅自操作生产。完成后停住等待用户P2使用反馈及P3审核，绝不自行合并部署或打包正式APK。
