# Yanlan Call V1.2｜两阶段插话确认、ASR 幻觉修复、PWA + APK 联合发布

日期：2026-11-26（用户侧日期）。执行者：Codex。来源：用户与克咪、小喵共同确认的方案。
基线：codex/yanlan-android-preview-phase2 @ ba6637880541a3f775d39c764f6e1f0de09c2da5；Preview 8 @ 6a290ed181b2caade54c1f71d53f1eb3aeee64b2；PR #53。开始时 fetch 并核对最新整合线、生产版本、Ears 实际环境、其他并行 PR；在最新完整基线上开发，不从落后的 dev 开始，不覆盖其他工作。本文为任务书，不是已实现的功能。

## 0. 目标与授权

用户静音、游戏音效或杂音时出现“谢谢”“谢谢大家”“请不吝点赞 订阅 转发 打赏支持明镜与点点栏目”等未说过的转写；克咪刚开口就被打断；真实“嘻嘻”被识别成“谢谢”。解决误录、幻觉和不可逆误打断，保留 V1.1 轻声收音、首帧流式 TTS、SSE、后台/锁屏、低延迟和现有 UI。不要重构通话、记忆、Claude P、聊天模型或普通语音消息的行为，不新增设置项、不引入声纹、不换模型。用户授权按本文自主开发、测试、整合、部署、PWA 发布与 GitHub 固定签名 APK 交付；常规问题自行解决，无需逐步确认。无法取得真实环境权限、确有数据风险或关键验收失败时不得假装通过；保留可工作的版本并报告具体阻塞及已完成内容。

## 1. 已知源码证据（只读调查）

- ui/diary/call.js：L638 getUserMedia 请求 AEC/NS/AGC；L1074–1180 为 RMS VAD（2048 samples，48kHz 时普通 2 帧约85ms、播放4帧约170ms；320ms pre-roll、580ms 尾静音、220ms 总时长而非有效人声）；L1180–1300 beginSpeechCapture/triggerBargeInInterrupt/submitCapturedTurnBlob 提前 stopLocalTtsPlayback 和 /interrupt。
- apps/android-client/android/app/src/main/java/im/maomao/yanlan/CallCapture.kt：Silero 16kHz/512 samples，初始化失败降级 adaptive RMS；320ms pre-roll、最少3有效帧96ms，480ms PCM 补齐，448/512ms尾静音。原生 AEC/NS/AGC 与 VOICE_COMMUNICATION 已存在。
- 同目录 CallService.kt：L50–85 播放时 AEC 门槛与无 AEC 320ms 探测；L270–320 speechStart 提前 stopPlayback 和 /interrupt，speechCancel 不能撤销已中止的回复。
- src/call/service.ts：L981–1115 interrupt 取消 TTS、标 interrupted、处理 generation；L1242–1478 transcribeEphemeralAudio/submitTurn 先 interrupt 和更新时间再转写；vad_ms/tail 仅诊断，非有效人声校验。
- src/voice-input/adapter.ts L15–45：Ears /api/listen 优先，voice tone=true、voiceprint=false（authenticated-adapter）；功能模型 STT /audio/transcriptions 或环境独立 STT 备用。普通 json，仅清理文字/空值/拒绝，不解析 ASR 质量指标。Ears 空文字可能触发备用转写。
- Gemini 线上调查（待执行者复核）：Ears 默认 Groq whisper-large-v3，language=zh，ASR_MODEL 未覆盖。Ears 是独立 VPS 服务，实际入口可能是 authenticated adapter；先找真实 systemd 入口和实际配置，不猜路径、不泄露凭据。检查 Groq 当前官方 API 参数/返回格式与现有 Ears 上游适配，不凭 mock 认定线上功能。

## 2. P0：有边界的备份、回滚、基线取证

修改前记录 Git SHA、生产后端/PWA/原生版本、Ears 入口及源码/依赖/配置版本、服务状态、磁盘余量、当前诊断及真实调用的脱敏信息。为两台服务分别准备一次有针对性的可恢复备份：受影响文件、配置、依赖锁、部署产物/版本引用；凭据仅留在原受保护机器上，不提交 Git、不输出日志。若无迁移无需整库备份；如确需迁移，先准备相应数据库备份与回滚。不要为每次前端小改重复全量备份。记录路径、校验、恢复命令和顺序（Ears/后端/PWA），验证可恢复；保留 Preview 8 及新旧客户端兼容，APK 回退采用可安装的固定签名高版本修复包或明确 Android 版本限制，不以卸载/清空数据作为默认回滚。旧客户端仍可能在 VAD onset 调 /interrupt；区分版本能力及兼容策略，不声称仅部署后端即可修复旧 APK，不破坏显式主动打断。

## 3. P0：双端 + 后端两阶段插话状态机

A. 正常：TTS 正常音量，按既有 SSE/流式队列播放。
B. 疑似插话：人声持续通过 VAD/能量门槛时，将当前 TTS 音量平滑压低到原音量的25%（20–30%范围），不是修改系统媒体音量。继续采集，保留原 Generation、TTS、队列、当前句缓冲、播放位置；绝不在 VAD onset、录音结束、上传、候选处理或 speechCancel 时发出永久 /interrupt，绝不预先清队列/标 interrupted。若原本在 thinking/using_tool/synthesizing 同样保留原任务并阻止新到音频盖过用户。
C. 确认有效：后端对候选完成语音和 ASR 质量检查后，且候选仍绑定正确会话与原 turn，才一次性提交正式打断并创建 user message / generation；复用 heard/unheard 和已有 Claude P 安全结算语义。原 turn 自然结束时仍可接收有效发言，不将已结束或更新后的 turn 误标 interrupted。
D. 判定无效：包括空结果、明确无语音、低可信幻觉、误触发取消、最终转写失败，均不创建用户消息、不启动新 Generation、不产生被打断记录、不刷新10分钟无用户发言计时、不取消 AI 挂断；恢复原播放。若仍有人在说话/有更新候选，不得抢先恢复。恢复从最初被压低的那一句/可播报段开头开始，以原音量播放；保留已完全听到的前面句子，不从半个字继续，不重发 TTS/API。不要将压低或未确认播放的内容提前登记为已听完；正确处理已自然结束、挂断、音频焦点丢失和新流式片段到达的情况。缓冲只需当前受影响句和必要待播队列，生命周期结束释放，避免无界积累。
E. 等待策略：转写尚未完成时保持压低，不因软超时恢复音量；可从约1.5秒等待起改为完全暂停。设置有限硬超时，沿用合理的网络请求预算（依据实际测量决定，保证有退出路径），最终失败/取消后仅在无活动用户发言和无更新候选时恢复。区分“没有语音”和“服务错误”；不在真实发言时突然恢复盖过用户。不让 UI 永久卡在正在讲话/正在转写。
F. 竞态：candidate_id + call_id + 原 turn_id + idempotency key + 客户端 lifecycle/epoch；单一确认所有权，重复上传、SSE重放、旧回调、切会话、挂断、两个连续候选、重连、自动轮换均需检查。不能让迟到的旧结果打断新回复。服务端必须在提交事务/状态更新时复核当前状态，明确 candidate 结果（accepted/ignored/error）及原因，避免前后端各自重复永久打断。无需为正常路径新增一次额外 HTTP 往返；可利用现有 turn upload/SSE。显式用户主动打断/挂断保留明确行为。梳理 recordSpeechActivity/interrupt/submitTurn 所有更新时间路径，仅确认真实发言或既有明确用户操作才按语义更新，避免垃圾音频无限延长空闲通话。

## 4. P1：PWA 人声检测与双端轻声收音

PWA 接入可靠 Silero VAD（本地托管模型/WASM/worker 等按实际选型，固定版本及许可；不得依赖运行时外部 CDN）；沿用 16kHz/320ms pre-roll、低延迟录音链路，尽量不阻塞 UI。模型失败时明确诊断并回退自适应 RMS，仍走后端校验，不直接永久打断。核对真实采样率、帧转换、浏览器/Android WebView、缓存和首加载。APK 保留现有 Silero 原生音频链路、AEC/NS/AGC、无 AEC 探测、蓝牙/听筒/外放、锁屏后台；不要为了消灭误触而大幅提高音量门槛。有效语音时长从约96–160ms普通发言、约200–300ms疑似插话开始调试；是初始值非硬性一刀切，真实短“嗯/好/嘻嘻/等等”尤其播放期间不能丢。有效语音帧与总时长/尾静音/补齐长度分开，不能拿静音填充充当人声。双端记录 VAD 引擎、有效帧/时长、RMS、底噪和真实可用的概率（只有布尔值时不伪造分数），后端以音频独立校验（真实语音检测优先、轻量本地实现与资源预算评估），不要仅信客户端上报。游戏人物对白和其他真实人声不能保证区分用户，不引入声纹或额外设置。可用正在播放的 TTS 文本相似度作为回声辅助信号，仅在声学/置信度也可疑时拒绝，避免误伤复述。

## 5. P1：Ears / Groq ASR 质量过滤

先确认实际部署环境及当前 Groq 接口能力；在现有 whisper-large-v3、language=zh 基础上，调用支持的 response_format=verbose_json、temperature=0、prompt="以下是普通话的日常对话，使用简体中文。"。不切换模型；不加额外 LLM 审核。temperature=0 不保证无幻觉。处理 segment 级 no_speech_prob / avg_logprob / compression_ratio，初始规则：no_speech_prob>0.6 且 avg_logprob<-1.0 判无有效语音；compression_ratio>2.4 判可疑重复/低质量并丢弃该段；按段保留其他有效文字，结合真实 VAD/音频和样本调参。缺失/NaN 指标不得伪造或直接视为失败；不同备用提供商能力不同。典型“请不吝点赞订阅转发打赏支持明镜与点点栏目”等短语只作辅助信号，结合弱声学证据/可疑分数才拒绝；绝不无条件拉黑“谢谢”“谢谢大家”“嗯”“好”“嘻嘻”。保留短句、笑声及正常人声的辨识能力；不凭规则把“谢谢”改成“嘻嘻”。必要时用 OpenCC t2s（锁版本、部署验证），保留正常标点和非中文。检查音频有效时长与异常长/重复文本的合理性，避免一刀切损伤快语速。
Ears 返回明确的 accepted/no_speech/low_confidence 等结构化状态、有效文本和可用质量指标；保持原接口兼容，Yanlan adapter/service 要透传并正确处理状态，尤其明确 no_speech/过滤空结果不得触发备用 STT，也不得更新 idle。保留正常语气分析，明确拒绝/身份拒绝不降级，区分服务故障与无有效语音，避免不必要重复付费/未知结果重复转写。若共享 adapter 修改可能影响普通语音消息，采用清晰的通话调用契约/兼容字段并补回归，不破坏附件语音、纯转写草稿。后端最终统一确认候选，Ears 端 Whisper 专属过滤，其他 STT 不假定有 Whisper 分数。

## 6. P1：诊断、隐私和性能

丢弃的候选仅记录必要的诊断元数据：时间、脱敏 call/turn/candidate 标识、平台、VAD 引擎、有效帧/时长、总时长、RMS/底噪、可用 ASR 分数、有限长度转写文本、原因、恢复是否成功、分阶段耗时。转写文本也是私人数据；仅受控服务端日志、限制访问与长度、默认约7天自动轮转/清理，不进聊天/记忆/模型上下文，不外发、不记录密钥、不存原始音频/完整响应；原始音频按原有临时处理后清除。测试报告用合成/授权非私人素材。保留 V1.1 耗时、首帧流式播放、SSE，记录基线与修复后 VAD→ASR→确认→首声 p50/p95 或实际样本分布、误触恢复、误打断次数、API 调用次数。避免多一次 LLM/重复 TTS，不引入长固定等待；初始阈值可基于样本调整并说明理由，不新增前端参数设置。

## 7. 验收（自动化 + 实际链路）

- 双端安静、风扇/键盘/游戏非人声音效、短瞬态噪声：无虚假消息、无永久打断；疑似触发可恢复且从正确句首重播，无重复 TTS 请求。模拟典型 Whisper 幻觉、空结果、高无语音低置信度、高压缩比、缺字段、多个 segments 混合；确认不触发备用 STT/idle 刷新。
- 真实短句/轻声：嗯、好、嘻嘻、谢谢、谢谢大家、正常长句；分别在空闲、思考、TTS播放中测试；真实插话能完成一次正式打断、只创建一条消息。对真实笑声与错误文字分别报告，不要求 ASR 完美。
- 外放 AI 回声、耳机、音频焦点、AEC可用/不可用、游戏人声（如误识别如实报告限制）；原生后台/锁屏、蓝牙/听筒保持原功能。
- ASR 慢/超时/错误、网络恢复、旧回调、连续插话、SSE重连/重放、幂等、挂断、自然播放结束、AI主动挂断、10分钟idle、流式句首恢复、历史 heard/unheard、旧 APK 兼容；不能悬挂、不能出现旧候选打断新 turn、不得重复收费或重复生成。
- 在 Ears 实际接口验证 verbose_json 和真实过滤链路（少量受控非私人音频，记录脱敏样本证据）；分别运行 PWA 实际浏览器测试、后端单元/数据库/路由、Android JVM/仪器测试及完整 CI。具备设备/真实音频条件才宣称真机验收；没有则明确哪些仅 mock/模拟器、哪些需用户最终体验，不造数据。关键功能不通过不得发布有已知破坏性问题的版本。
- 回归普通语音消息、纯转写、Claude P/记忆与工具、流式 TTS、PWA缓存、登录、FCM 基础烟雾、原生签名升级。不得为此修改无关模块。

## 8. 交付

按当前仓库发布指南、自主整合到正确最新主线并保留其他并行改动。先部署兼容的 Ears/后端，检查真实健康及接口；再发布 PWA（缓存版本更新），固定签名 Android GitHub Actions CI 构建下一可用 Preview（不假定固定版本号，检查最新 versionCode 单调递增、包名/签名沿用现有配置），发布 APK 可下载地址/Release、哈希、签名验证与升级路径。不要在 VPS 临时签名或另造包名。最终提交/推送代码与测试、简明报告（docs 或 reports），包括实际 Ears 配置与阈值的脱敏说明、代码 SHA/PR、部署版本、CI、APK 链接、修复前后证据、两服务备份位置/回滚指令、已知限制和真机待验收事项。保持发布单一最终交付，不要求用户中途反复确认。若 Ears 无 Git 仓库，保留脱敏补丁/版本指纹与回滚说明，不把密钥或私人配置复制进 Yanlan 仓库。
