# Yanlan｜语音通话 P4：Android 原生后台通话 + 现有 CI 修复 + 固定签名 APK 交付

> **日期：2026-11-25。执行者：Codex。用户已授权在本任务范围内自主开发、调试、修复和通过既有 GitHub Actions 构建固定签名 Preview APK，最后直接交付 APK 下载链接，不需要逐小步征求确认。**
>
> **本任务书 PR 只有文档。** 不代表 APK 已经构建，也不自动授权部署 PWA、正式后端或 P5 主动来电。
>
> **基线：禁止从旧 dev 开发。** 创建本文档时，当前完整产品工作分支为 codex/yanlan-android-preview-phase2@2539ec44a2b69bcf1de7a53aefb577ec6162d240；其中真正的最新产品构建为 20a007f883380a30a71cac21687995998a399bff（Preview 6），后续提交 2539ec4 是开发进度文档。开工时先 git fetch，核对该分支是否又有新提交、实际线上前后端和未合并改动，以最新可信完整业务代码建立新实现分支。不可使用旧 dev、旧 Preview 3 或旧 PR 作为开发底座；已有 signing 允许分支仅作最终构建入口。
>
> 开工前按仓库要求读 AGENTS.md、docs/development-and-release.md、.agents/skills/yanlan-ui-design/SKILL.md、docs/development-status.md、Android 目录和已有 Call V1 设计/实现；不要覆盖其他工作区未提交文件。

## 0. 现状与边界（先核实，不照抄旧结论）

- 目前原有 P1–P3 前台通话已经存在：src/call/*、ui/diary/call.js 和 call.css、Ears 音频片段转写、原 Chat Generation、TTS、插话、AI 挂断、10分钟用户沉默自动挂断、轮换/历史兼容。P4 **只在已有通话上补 Android 原生生命周期与后台音频能力**，不新建第二套 LLM 会话或第二套 CallSession。
- 最新整合报告：docs/development-status.md。Preview 6 的原 APK 为 versionCode 6、固定签名 im.maomao.yanlan.preview，通过 GitHub CI，PWA 业务代码同为 20a007f。**真机安装、锁屏和通话手感仍待验收**，不能拿构建绿灯冒充手机实测。
- 当前 AndroidManifest 有 RECORD_AUDIO、MODIFY_AUDIO_SETTINGS、通知与 FCM 服务，但**尚无通话专用的 microphone foreground service**；浏览器/WebView 的麦克风、Web Audio、JS 定时器在后台可能暂停或释放，因此仅加权限、唤醒锁或通知**不算 P4 完成**。
- 本期是 **P4 + 明确存在的 CI 修复**。不做 P5 AI 主动拨入、来电铃声/接听/拒接/未接来电/留言；不接 SIP/电话卡；不重写为完整 Kotlin App；不借机改模型、记忆、TTS 配置或表情 UI。
- 目标交付物是可安装的**新固定签名 Preview APK**。**不要求、也不默认自动发布 PWA / 生产后端**；优先与现有正式后端 API 完全兼容。若发现功能确实依赖后端变更，先做向后兼容实现与隔离验证，如确需实际生产部署应单独报告其范围和原因，不擅自进行超出本 APK 任务的发布。

## 1. P4：真实 Android 后台/锁屏通话

### 1.1 原生前台服务与会话主权

1. 在现有 apps/android-client Android Kotlin + Capacitor 架构中实现**真正的通话前台服务**。通话由用户在前台主动点击建立、授权麦克风时启动，随后可以切应用/锁屏而继续；无通话不常驻录音、不主动重启录音。
2. 按当前 targetSdk/Android 14+ 规则检查 Manifest、FGS 类型及权限：FOREGROUND_SERVICE、FOREGROUND_SERVICE_MICROPHONE、RECORD_AUDIO，及实际需要的 mediaPlayback 类型/权限。**不要随手声明 phoneCall 或 MANAGE_OWN_CALLS**：只有满足 Android Telecom/VoIP 角色与官方资格的实现才可使用。按已确认的真实用例选择最小合法类型。
3. 正确遵守 Android 14+ while-in-use 麦克风约束：从可见 Activity 且拥有麦克风授权时启动服务；不在收到普通后台 FCM 时偷偷启动麦克风，不试图绕开系统权限；支持 Android 13–16/现有 minSdk 对应的行为与错误处理。
4. 服务器原有 CallSession/CallTurn 是通话/对话事实来源；原生服务负责**通话存续时的音频与控制执行**。WebView 页面只是 UI 观察者。不要让原生和 JS 同时重复录音、重复上传语音段、重复调用模型或重复发送挂断。
5. 通话状态、callId、turnId、幂等键和音频片段进度在活动切换/锁屏/界面重建时仍可恢复。Native Plugin 与 JS 的事件/状态桥接必须防重复订阅、过期回调和重新消费旧音频；恢复页面时只查询现存状态，不自动重新拨号。
6. 防止“看起来通知还在，实际上 WebView 被暂停后不会收音/不会播放”的伪实现：通话的**背景必需链路**必须由能在前台服务持续运行的原生任务、录放音和网络协调承接，或有其他可验证同等能力；不可把后台关键逻辑单独寄托在 window.setInterval、AudioContext 或不可保证常驻的 WebView JS 上。
7. 用户/AI 主动挂断、后端连续10分钟没有有效用户讲话自动挂断、权限撤销、进程重建与网络异常，都能够同步结束/恢复服务，释放麦克风与播放器；**系统强制停止、权限被撤销或极端系统回收不能保证继续通话，应如实退化/结束而不伪称永不掉线**。

### 1.2 原生录音、STT 和播放

- 复用现有 Ears 的分段 STT、Yanlan 正常 Chat Generation / SSE / Claude P Session 与 TTS 服务；P4 不再建专用 LLM、记忆和工具链。
- 将后台通话的实际录音/VAD、音频上传、语音播放与打断所需进度协调迁到可靠 Android 音频/前台服务路径，或实现等效可真实验收的原生音频接管；实现与 ui/diary/call.js 平滑交接，**前台和后台使用同一个 CallSession**。
- 保留自动检测自然发言、短暂停顿合并、真实话音活动刷新服务端 10 分钟计时，不让 TTS 回声刷新用户发言时间；不要在后台持续存储整段私人音频或上传无关环境声音。
- TTS 音频按片段顺序播放；用户插话应迅速停播，清空旧段并让下一轮生成继续；后台也应正确记录已播放位置，给模型的“没听到后半段”提醒仍然只注入一次。不能把“音频已收到”误判成“已听见”。
- 切换前后台/锁屏/解锁后，麦克风输入、VAD、STT、Generation、TTS 队列和会话状态均不得重置/重放。降低耗电、避免空闲占用音频设备；通话结束及时注销监听、取消未播放音频。
- 必要时针对现有 NativeNetwork 的 API 白名单/Body 上传、SSE、Blob/Range/私有媒体、权限错误做最小兼容修复；不要全面放开网络来源、CSRF、CSP 或任意远端地址。

### 1.3 音频焦点与设备路由

- 使用 AudioManager / AudioFocusRequest 处理音频焦点；正常媒体音乐被暂时打断/恢复及系统电话来电要有合理行为。Android 15+ 对非前台 App 申请音频焦点的限制要通过**合法的活跃前台服务**满足，不绕过系统。
- 默认根据设备使用扬声器，连接有线耳机/蓝牙耳机时切到合适输入输出设备；按 Android 版本优先采用当前官方通信设备路由接口，动态处理耳机插拔、蓝牙中断、设备丢失、重连与回退。
- 能使用时启用合适的 AEC/NS 语音音频处理；不允许把 AI 外放音频反复识别为用户发言。没有硬件 AEC 或效果不可靠时应明确提供合理的回声/打断防误判措施，不伪造噪声消除成功。
- 音频焦点暂时丢失时按系统/用户预期暂停或降低音量，永久丢失时安全停止；避免与其他应用争抢麦克风。

### 1.4 锁屏、通知、UI、隐私

- 通话时显示持续可理解的系统通知：伙伴名或中性“檐岚语音通话中”、通话状态，至少提供**返回通话**和**挂断**真实操作；结束后及时撤销通知。权限拒绝、无图标或系统版本差异要有正确降级。
- 通知 PendingIntent 按当前 targetSdk 设置 immutable/mutable 和有效的身份范围，通知内容不展示私人聊天、秘密 Token、真实转写或模型输出，不允许外部应用构造任意 callId 请求。
- 保留现有完整手绘通话页（两头像/爱心/计时/音波/音波下状态字幕/挂断）、猫爪入口和 PWA 行为；**不重做 UI**。锁屏→回到应用时，恢复原通话页、计时和状态，而不是创建新电话。若需要在 App 内加一个静音按钮或路由按钮，应最小充分且真实可用。
- 现有 AndroidKeystore 加密本地资料、后台锁定、FLAG_SECURE/隐私偏好不变。**内容锁屏≠结束当前已授权的通话**；当屏幕锁定时持续通话的原生服务只能持有最小必要会话状态，不能把可读私人资料长期存放日志/通知中。
- P4 不包括伙伴主动来电弹窗及后台自动收音；后续 P5 可复用服务，但**没有用户明确接听时不得启动麦克风或收费 Generation**。

## 2. 修复已有 CI 故障（不靠跳过门禁）

### 2.1 直接的 ESLint 失败

现有 Context rotation and memory review v1 Workflow，2026-11-25 的失败运行：https://github.com/maocomet/yanlan/actions/runs/45563313602

- regression job: tests/memory-checkup.db.test.ts 约第124行，变量 two 已赋值却未使用（@typescript-eslint/no-unused-vars），导致 lint 提前退出；做最小正确修复，不能随意删除测试、取消 ESLint 规则。
- 重新执行对应 lint、类型检查和受影响测试；如存在同类问题顺手修复本次阻塞项，不扩大无关模块重构。

### 2.2 依赖安全审计失败

同一 workflow 的 dependency-security job 实测：production **1 low（total=1）**，all **1 low + 13 moderate**，未见 high/critical；现有 scripts/audit-release.mjs 发布策略要求 production.total = 0 且全体 high/critical = 0，因此失败。

- 核查准确 advisory、直接/传递来源、生产与开发依赖边界、lockfile 以及可升级的兼容安全版本。
- 尽可能用**最小安全升级**/删除真实不用的生产依赖解决 1 个生产低危项；开发依赖中危项目应清晰记录并在低风险时更新，不能为了凑“全零”进行大量不兼容升级。
- 不把生产依赖挪到 devDependencies 只为了绕审计，不弱化 scripts/audit-release.mjs 规则，不在 CI 中隐藏报错或添加盲目的 audit skip；如果审计条目暂时没有可兼容的安全修复，提供来源和影响评估，保留红灯/明确警告，允许独立交付可测试 APK，但不得宣布全项目 CI 完全通过。
- 本轮若调整依赖锁，必须确保服务端、Android 构建与相关测试真实兼容；**不要仅为安全审计小项重启/发布现有正式后端或 Worker**。

### 2.3 FCM / 原有通知不倒退

- P4 通话持续通知是**本地原生通知**，和 FCM 后台消息不是同一种东西。保持现有 FCM 注册、Token、通知和状态，不为了新增本地通话通知重配 Firebase。
- 如果 FCM 存在确定的相关兼容错误，可在本任务范围内做最小修复；是否曾真实送达必须有真实 Firebase/设备证据，不以 SDK 初始化成功冒充送达。
- FCM 主动来电属于 P5，本次不发明来电协议，不安排 AI 主动呼叫用户。

## 3. 真实能力验证（不要编造过关）

至少覆盖以下场景，能做的自动化与设备验证由 Codex 自主完成；没有连接真机则必须写明哪些没测。

1. Android 从正常聊天进入通话，前台 STT → 原 Generation → TTS 闭环保持 P1–P3 行为。
2. 通话开始后按 Home 切后台、锁屏、熄屏、亮屏、返回：麦克风继续采集、语音仍然播放、通话仍是同一 callId、不重新拨号、不丢正在使用的音频队列。
3. 后台/锁屏时用户插话、AI 正在朗读/工具执行，旧 TTS 立即停，原 Claude P Session/工具历史和真实已听到范围不乱；不会重复付费请求。
4. 通话中切换扬声器/有线耳机/蓝牙耳机，音频路由与回声处理正确；系统电话/其他媒体争用焦点时行为合理。
5. 通知可返回通话页/一键挂断；锁屏私密信息不外泄；麦克风授权拒绝、运行中撤销、连接断开和进程恢复能够安全退化/释放资源。
6. 用户挂断、AI 自主挂断、服务端10分钟沉默挂断均能终止 Android 服务/录音/通知，重复挂断不复活。
7. 以前已有的文字聊天、SSE、草稿持久化、会话切换、文件、共读、表情、HTML Artifact、记忆及 30 条消息/延后两轮的轮换不回退；原来的网页 PWA 不受影响。
8. 针对新的原生 Service、音频桥、权限与通知动作补 JVM/Android 测试，必要的模拟器/adb 测试和至少一次实际页面验证。测试结果区分静态、单测、模拟器、真机、真实 STT/TTS/LLM。
9. CI：当前已有的 Android Preview Workflow 继续通过；针对性的 Context rotation/memory workflow 中本次已定位的 lint 和依赖问题如实记录，不能用“Android CI 绿了”替代“全部 CI 绿了”。

参照 Android 官方：
- https://developer.android.com/about/versions/14/changes/fgs-types-required
- https://developer.android.com/develop/background-work/services/fgs/restrictions-bg-start
- https://developer.android.com/media/optimize/audio-focus

## 4. 固定签名 Preview APK 构建与交付（最高优先交付）

**用户期望：做完请直接给 APK，不要只给源码、PR 或一份长报告。**

1. 只从本任务最终验证的**完整最新业务代码**构建，不从旧签名分支的历史代码打包。确保 P4 的 Kotlin Service/Plugin、AndroidManifest、资源、PWA 最新共享前端和原有全部功能进入同一 APK。
2. 使用现有 .github/workflows/android-preview.yml 及 android-preview GitHub Environment 内已有固定 Preview 证书和 Firebase 客户端配置；签名只在 GitHub Actions 环境运行。不要在 VPS/Termux 重签、导出 JKS/Secrets、换 applicationId、重置证书、降 versionCode、清 SQLite/Keystore 或要求用户卸载旧 APK。
3. 既有签名包名 **im.maomao.yanlan.preview**，证书 SHA-256 期望继续为 **0a6ffd7163653d92ec3546f2761ae105e992f6944bbdadd761b6b59342387852**。Preview 6 的 versionCode=6，下一版目标 **versionCode=7、versionName=0.4.0-preview.7**；若开始执行时已出现更新版本，按远端签名账本改用更大的未使用编号。
4. 按既有受保护 Environment 权限合法运行签名工作流。如果允许签名的分支只能是 codex/yanlan-android-preview-phase2，请在完全验证实现分支后**安全整合/快进**最新代码进入该签名分支，再从最终 SHA 触发 workflow_dispatch；不能 force push、绕过保护、放宽 CI 环境权限，也不能用旧构建 SHA 冒充新版本。
5. 验证 APK 真实的 signing certificate、应用 ID、versionCode/versionName、Git commit SHA、Android Manifest、foregroundServiceType 和权限、包含的本地资源、必要签名报告，以及从 Preview 6 直接**覆盖升级**的兼容性。保留全部本机资料、草稿、登录态和私人文件。模拟器或未装真实私有数据的测试手机优先；没有真机时如实报告未验证。
6. 将 **app-preview-release.apk**、android-preview-report.json、升级/验收简报上传到**私有 Draft Release**；不要只放在短期过期的 Actions artifact。给用户最直接的 **Draft Release 页面链接或 APK 资源下载链接**，附版本号、CI 链接和最短安装/通话验收步骤。APK 是交付主角，简报从简。
7. GitHub 上任务书、实现分支、PR、最终提交和 CI/Release 都要能追溯。构建绿灯不表示真机锁屏/蓝牙实际验证，给出明确未测项，不捏造“安卓后台实测成功”。
8. 若碰到普通代码、CI、依赖、SDK、Manifest、签名分支同步问题，Codex 自主排查并解决后继续，不让猫猫反复传话。只有真正无法替代的签名权限/密钥问题或存在不可安全跨越的数据/安全阻断时如实说明。不要为了完成报告反复全库备份、重启无关服务或重建 PWA。

## 5. 最终回复给猫猫的格式

尽量短，优先告诉猫猫：
- **APK 下载链接**（私有 Draft Release）+ 版本号；
- 构建 CI 链接、最终业务源码 SHA；
- P4 已实现的后台/锁屏/打断/耳机/通知能力；
- 本次 CI 修复情况（若某项仍红，指出实际原因）；
- 用现有安装直接覆盖升级的方法，**绝不建议卸载清数据**；
- 若无真机，列出最少的用户手机验收动作，清楚标记未验证范围。

**结束标准：不是“P4 代码提交了”，而是“把以最新完整产品代码构建的、原固定签名的新 Preview APK 实际交到猫猫手里”，并真实说明后台通话是否通过设备验证。**
