# Yanlan · 语音输入 V1：手绘 Composer / Ears / 快速 STT / 可靠音频草稿

日期：2026-11-18。提出：猫猫。**授权范围：开发、隔离测试、创建 Draft PR；绝对不发布、不合并、不重启或修改正式 Ears VPS/正式 Yanlan、不签名 APK。** 后续生产发布需用户另外授权。

## 0. 最新整合分支、规范与交付

- 当前核实的最新完整开发整合基线是 codex/yanlan-development-release-guide，HEAD e74ba66a0146ec97ed3948289ba6f9b2492ac79c（PR #35 已合并，生产后端 d494807）。**不要从旧 dev 开工**，实施时重新拉取并核对最新整合、未合并 PR、运行版本、分支祖先与工作树；从最新可信完整功能线创建独立开发分支，不覆盖其他人改动。
- 必读 AGENTS.md、docs/development-and-release.md、.agents/skills/yanlan-ui-design/SKILL.md 和相关 UI references。核对真实聊天 Composer、附件、已有语音 TTS、Android WebView，遵守现有纸张风和风险分级测试。不要重做聊天主链路或复活旧 Demo。
- 保留现有文字发送、附件、聊天回忆、普通 API、Claude P 原生 Session、TTS 语音气泡、SSE/重连/消息幂等、聊天历史、书房、工具箱及其它已完成内容。
- 在新的独立功能分支完成代码、截图、测试和报告，并开 **Draft PR** 指向最新完整整合分支；**用户说了“先不要发布”，所以即使测试全绿也不可自动 merge / 部署 / 更新前端 / 后端 / Ears / Preview APK。**
- 不将密钥、私有语音、真实聊天、SSH 地址/拓扑、凭据写进仓库或诊断日志。不为了这次开发重复全库备份或动生产数据库。

## 1. 先核查真实环境及 Ears（不要让猫猫传话找 VPS）

- 先看当前真实 Composer 及发送路径：ui/diary/live.js、live.css、附件 UI、src/routes/attachment.ts、src/attachment/（当前已有 audio kind、audio_transcript derivative、私有文件鉴权与上传幂等）、src/chat/、ui/diary/voice.js 与 src/tts/（已有助手 TTS，不能与本次用户语音混同），以及 STT 功能模型/设置预留、Android WebView/PWA 麦克风权限。
- Ears 上游 https://github.com/Eveacla11/ears 的 main 仓库，截至任务书撰写时：POST /api/listen 采用 multipart 的 file 字段，运行 ffmpeg、声纹检查、语音转写、声学/语气分析并返回 text、emotion、hint、relative 等。README 提示默认 Groq 云端 ASR；**源代码未发现现成的快速纯转文字 REST 接口**，只有内部 transcribe()。不能把 /api/listen 当作零分析的快路径。
- 用户忘记了另一台 VPS 的 SSH 别名。请 **Codex 自己只读查找**：所在开发机的 ~/.ssh/config（若有权限也可核对对应用户的已有 SSH 配置）、既有运维笔记、受控的反代/服务名称、Ears 相关已知配置、历史部署记录，使用 ssh -G/只读状态查看来确认合法已有主机身份。不要猜公网 IP、全网扫描、寻找不属于用户的服务器、导出密钥或泄露拓扑；不得对生产 Ears 远端执行安装、重启、写配置、修改日志/服务/防火墙/Tunnel。
- 只读核对已部署 Ears 的版本、暴露的 endpoint、是否可经已受信网络访问、是否有 voiceprint/owner 校验、是否有安全鉴权、保存数据/外发配置的**行为类别**，不读取/复制实际声纹、语音或密钥。Ears README 特别注明原生服务默认无鉴权：**禁止把 Ears 接口直接暴露到手机公网**。前端只连接经 Yanlan 鉴权的后端；敏感凭据仅在后端。
- 如果找不到 VPS 或不允许真实连接，**不要卡死开发**：用后端 Adapter + mock Ears/ASR 完整实现本轮功能，单独列出真实连接尚待上线核验。Ears 云 ASR/LLM 是否收费由实际部署配置决定，禁止擅自用真实账户做付费 E2E。

## 2. 输入框 UI：ChatGPT 式布局 × Yanlan 手绘风

用户的参考截图：手机上一个宽且圆润的主输入容器；文字在上层多行输入，下方是左侧附件/功能，右侧麦克风和发送。仅借布局层次，**不得复制 ChatGPT 品牌或色彩**；沿用 Yanlan 纸张、手绘细线、墨色图标、已有浅色/深色变量和间距，优先一个精致方案而非一堆选项。

- 文字模式：输入文本区自动长高、有上限可滚动；底部按钮行复用真实现有的附件/功能与发送；不要制造空按钮或重复入口。软键盘、安全区、表情、长文本、中文输入法、已有草稿/附件及正在生成回复状态都要正常。
- **点麦克风**切到语音模式：输入框折叠成约一行高度，文本草稿暂存，显现明显的「按住说话」按钮；点返回文字入口恢复原草稿。
- **长按录音**：调用真实 getUserMedia / MediaRecorder、真实 Web Audio 振幅；屏幕轻度变暗，正中央一个温柔的手绘麦克风和微弱呼吸/声波动画、计时、取消提示，像 QQ/微信的手感但不是整屏语音通话。录音期间不要误触其它按钮。手指滑到取消区可丢弃（推荐上滑/左滑明确一种），短按/太短的无效音频提示重试。Pointer capture 保障松手/离开区域都能正确收到结束事件。
- **松开后先预览，不直接发送**：试听、重录、取消、两个主要操作「发送语音」与「转成文字」。明确点发送才真正创建消息；转文字只回填编辑框、不自动发消息。这样兼顾长按手感和误触保护，避免增设独立语音设置页。
- 触控/键盘/后台失焦/权限拒绝/来电/切聊天/锁屏/浏览器返回等必须安全停止 MediaStream tracks、AudioContext、对象 URL，不得后台偷录；用户结束的录音若还没送达，普通重渲染不丢失。尊重 reduced-motion、可访问标签与焦点；48dp 左右真实热区；360/390/430px 与桌面、深浅主题都有截图和实测。

## 3. 同一次录音，两种处理路线

### A. 发送语音消息：保留原音频，并可获取 Ears 语气

- 一条录音 = 一条 user turn。复用现有鉴权附件与消息绑定机制，让音频、时长、状态、转写 text 和可选 Ears 语气一起绑定该**具体消息 ID**，不可把 GET /api/recent 的“最新情绪”漂浮注入下一轮。历史可播放、可展开转写，复用现有语音胶囊视觉但不要复用助手 TTS 的语义/数据库对象。
- 用户音频要真实上传并私有持久化，不因 Ears 默认阅后即焚而丢失在 Yanlan 中的语音消息。主模型能看到明确来源的用户转写和可选语气元数据，但语气只是推断，不代表事实诊断；不能把语气分析指令伪装成用户本轮新文本。
- Ears 分析失败时合理降级为已授权的**纯 STT + 原音频**，并清楚显示无语气结果；如果转写也失败，则保留可听原音频和重试入口，必要时明确提醒用户 AI 可能无法理解未经转写的语音，不可自动虚构“平静”或成功。发送时机、异步转写结果及 Generation 开始的协调必须避免主模型还没拿到实际文字就误把空消息当完整语音；选择可解释的一套简单状态机。
- 服务端原文/附件/分析响应均鉴权、限制字节和耗时、严格关联当前会话；不做任何自动语音播放。Ears 的声纹门禁若拒绝别人的声音，不得绕过并偷偷上传其录音给 ASR。

### B. 纯语音转文字：快速、无语气分析

- 只调用 ASR，不跑 Ears 的声学特征/情绪 LLM/judge/基线写入，不生成 Ears 语气或分析记录；转写后插入已存在文字草稿，允许编辑、删除、手动发送。不能把无分析的空字符串当成功。
- Ears main 源码目前没有纯转写 REST 路由。因此 Codex 应按实际部署情况选择**最少改动**且能单独发布的实现：可在本地/隔离 Ears 副本提供受保护的纯转写路由并形成可独立部署补丁，或经 Yanlan 现有 STT/ASR 功能模型配置做后端 Adapter。不能直接修改线上 Ears，为开发预览用 mock 实现验证契约。若必须上线 Ears 新接口才能真机完整体验，在报告写清楚待办，不要假装已经可用。
- **降级只做一层**：完整 Ears 语气不可用时可以用纯 STT 完成语音消息转写；纯转文字不可用时保留录音并提示重试，**不要偷偷改走包含 LLM 语气分析的 /api/listen**。未知外部服务/额外收费供应商不得自动切换；按用户已有授权和现有模型/连接配置。
- 在开发报告明示云端 ASR 的真实去向/隐私范围、语音模型选择、声纹拒绝情况；不凭空说“本地 STT”“零成本”“所有浏览器都支持”。

## 4. 上传、草稿缓存、断线重试、安全

- 复用附件/幂等上传/私有内容 URL、已绑定消息和音频 duration；实际 MIME 与扩展名按浏览器 MediaRecorder.isTypeSupported 判断，Android WebM/ogg、iOS/Safari mp4 都应有策略，后端核实真实文件类型、字节/时长，避免零长度、超大音频与跨用户路径。
- 用户已录完尚未发送时保存一个可恢复的语音草稿。优先本地短期 Blob/IndexedDB 与稳定 draft key（如确需跨刷新持久保存），不要把原始音频 Base64 放 localStorage、公共 Service Worker Cache 或日志。退出账号/主动丢弃时清理，设可靠的容量与过期回收，不擅自清最近未送达录音。
- 上传失败/断网/刷新后可从本地草稿重试，保持清楚的 uploading/failed/ready 状态；请求超时不确定时按 ID 查已有服务器结果，避免重复 user message、重复 ASR/LLM 付费及错聊天关联。晚到的异步回调不能覆盖新草稿或跨 chat 发送。
- 后端对 Ears 服务间调用使用认证、TLS/可信内网及既有 SSRF/endpoint 防护；前端不存 Ears/Groq key、不跨域直传 Ears。媒体播放私有鉴权/Range/历史删改、回收孤儿资源和 Android WebView 兼容沿用既有规则。
- 纯浏览器/系统不支持麦克风、未授权、空白短录音、声纹不匹配、上游限流、出错重试、点击停止后后台没有录音，都是必须覆盖的场景。

## 5. 可参考的公开 Demo（看交互，不复制资产/擅自新增依赖）

1. Ears 原生录音 / 返回协议：https://github.com/Eveacla11/ears
2. Web 移动端长按+滑动取消+气泡：https://webdevpuneet.com/ui-snippets/mobile-voice-message-screen/ （vanilla JS，Pointer capture 处理值得参考；示例波形是模拟值，正式功能须使用真实录音振幅）
3. WaveSurfer.js 官方录音插件：https://github.com/katspaugh/wavesurfer.js/ （仅参考真正录音与波形 APIs；不必强行引入依赖）
4. React Voice Visualizer：https://react-voice-visualizer.vercel.app/ （只参考视觉反馈，不把 Yanlan 改成 React）
5. WhatsApp/Telegram 风格 Compose 录音交互：https://github.com/NadeemIqbal/voice-message （参考手势状态；实现不要求锁定等额外复杂模式）

先按 UI Skill 写极简设计取舍，选最好的一种方案，做可运行的实际交互预览并集成真正聊天。不要堆动画、额外设置或新组件框架。

## 6. 验收与交付（仅开发，NOT DEPLOYED）

- 类型、相关 lint、真实前端交互/E2E、后端隔离数据库+mock Ears/ASR、现有文字/附件/普通 API/Claude P/TTS 回归；至少测 360/390/430 CSS px 和 Android WebView/PWA 的适配逻辑。可从开发机访问 Ears 只读健康，但不发真实用户音频或触发付费调用。
- 核验完整流程：语音模式折叠、真录音/暗屏麦克风、滑动取消、松手预览试听、音频上传/私有回放、Ears 语气绑定、纯 STT 不分析、错误降级、草稿缓存、刷新重试、权限、消息幂等和上下文含义。未做真机/真人/收费测试必须直说，不能拿模拟记录冒充。
- 在 reports/yanlan-voice-input-v1-20261118/ 提供 architecture.md（含 Ears 实际访问能力，脱敏）、validation.md（测试及原型截图）、acceptance.md（猫猫如何在本地/预览验收）。代码 PR 保持 Draft。
- **绝不正式部署/自动 merge/重建签名 APK/修改 Ears VPS 运行配置。** 即使环境问题、真实 Ears 节点找不到，也先完成可以安全开发的代码与 mock 测试；其余阻碍写清，不要让猫猫反复传话或猜 SSH 别名。

最终简短汇报：做成了哪些真功能、哪些是 mock、Ears 是否找到了、怎样预览、有哪些上线前需要单独授权的项目。
