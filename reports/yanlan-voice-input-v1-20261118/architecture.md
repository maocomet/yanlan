# 语音输入 V1 · 开发架构与边界

状态：独立分支开发；**NOT DEPLOYED / NOT MERGED**。任务来源 Draft PR #36。

## 基线与只读核对

从完整整合线 `codex/yanlan-development-release-guide@e74ba66a0146ec97ed3948289ba6f9b2492ac79c` 创建 `codex/yanlan-voice-input-v1`，没有引入旧 dev。PR #35 已在该祖先中；PR #36 是任务文档，不是另一套业务实现。工作区最初干净，未覆盖未提交内容。

只读预检所见：后端 `d494807e9f9cb602eb3fbe2ff0b5f646a68dce28`，纸页前端 `ae8317ab0c22484f182b59a9ecaeffb13edd24f6`，自有 Claude Worker `fe28e6d682874964936badb8be12955f5fdd7c4e`，45 条已执行迁移，三个服务运行。未操作生产数据库、配置或进程，也没有重复全量备份。

## 小设计决定（Yanlan UI Skill）

沿用 `--paper / --ink / --muted / --rule`、原生手绘细线图标、原文字输入与发送按钮：上层多行文字，下层左附件、右麦克风与发送。语音模式仅一行「文字 / 按住说话」。真实录音时中央显示麦克风、计时和 Web Audio 波形，上滑 70px 取消；松手只预览，不发送。预览渐进显示试听、重录、取消、转成文字、发送语音。没有新增语音设置页或第三方 UI 库。

## 数据路径

```
MediaRecorder / getUserMedia + AnalyserNode
  → 当前账号 + conversation 的 IndexedDB Blob 草稿
  → 原 /attachments（稳定上传幂等键、实际文件存储、所有权）
  → POST /attachments/:id/voice-input { mode: voice | stt }
  → 原 audio_transcript derivative（持久化 claim → ready / failed）
  → 明确点击发送：原 messages + attachment_ids → 原 Generation / SSE
  → ContextAssembler 将这份具体附件的转写与可选推断冻结成 derived_text
```

`voice` 优先已配置 Ears；未配置时仅使用用户现有 STT 配置。只对明确的上游 429/503 做一次已授权 STT 降级；声纹/身份拒绝、4xx、未知网络结果不转发至第二个付费服务。正常转写但语气分析失败时使用已获得转写，不伪造「平静」。

`stt` 优先调用设置→功能模型现有选择的 **OpenAI 兼容连接** `/audio/transcriptions`，携带所选模型、multipart file 和 JSON response_format；未设置此连接时，可以由后端独立配置受鉴权适配器的纯 STT 路线：`YANLAN_STT_URL` + `YANLAN_STT_TOKEN_FILE`，显式 `tone=false, voiceprint=false`；该独立路线不执行声学分析、judge、基线写入或 webhook，也不依赖聊天模型。其他 Provider 的转写协议没有验证，不能仅因列在聊天模型中就宣称支持，未配置时明确提示。

## Ears 真实只读调查

通过已有 SSH 配置找到另一台机器上的既有服务，确认独立非 root 服务处于 active。上游 server.py 没有独立纯 STT REST 路由；**实际 systemd 入口是额外的 authenticated adapter**，具有 Bearer + 恒定时间比较鉴权，`/api/listen` 接受 `tone` 和 `voiceprint`（默认均 false），返回 `inference`、`analysis_error`，限制 0.5–60 秒。现有 adapter 也能关闭 tone 走纯 ASR，但本轮选择复用 Yanlan 独立 STT 配置，保持快路径可独立部署。

已核实适配器源文件 SHA-256：`d936bd42a248c6b0bac102e4f7d26226dfda00c14ca3850ad7c76b6c27e806b7`；其调用的 upstream server.py：`2da034a6c21e9f80bcc6ca22f76dc3859310d43f4a96251006c5fda8e61dbe8c`。安装目录没有可用 Git SHA，不以名称猜版本。

因此后端支持 `YANLAN_EARS_PROTOCOL=authenticated-adapter`：显式 `tone=true, voiceprint=true`，读取 nested inference。上游协议则检查实际 speaker 标签；如上游返回 speaker，必须匹配后端配置的 owner label，不能把陌生声音的 HTTP 200 空结果当分析失败再上传给 ASR。

没有读取声纹、历史音频或服务密钥，没有调用真实 listen/转写/LLM，也没有修改该服务。已查明 SSH 和服务代码可达，后续联通验证见 `connection-preview-followup.md`：实际 HTTPS 与 Bearer 鉴权通过，纯转写配置就绪，但声纹模型未就绪，完整身份校验语音链路仍有阻塞。真实 ASR 去向取决于服务配置（该源码有云 ASR）；不声称本地或免费。

## 权限、费用与不确定结果

新增三个接口均沿用会话认证、账号所有权、Origin/CSRF 检查与 `private, no-store`：

- GET `/api/v1/voice-input/status`：当前账号标识与录音边界，不返回上游地址或凭据。
- GET `/api/v1/attachments/:id/voice-input`：只查该账号附件的处理结果。
- POST 同路径：只接受 `mode`，不能传上游 URL、Key 或私有路径。

数据库 user/asset 短事务锁 + 已有 derivative 唯一约束，在任何外发前持久化 processing；事务不包住网络请求。并发、浏览器重试及进程重启均先查同一 derivative，不重复 ASR。已关联消息的音频不允许重写；正在处理的语音不能以空转写伪装完整输入。正文、语气只随对应附件进入生成冻结快照，API 和 Claude P 共用，不引入全局情绪，也不改 Session/工具/记忆。

未知请求结果保留音频和失败状态，不自动重复付费。超过 90 秒仍 processing 的查询标识 `voice_outcome_unknown`，需要人工核对或重新录音；仅确定未发出请求的缺配置错误允许用户配置后显式重试。私有结果接口同时返回这份音频已有的消息关联；本机清理失败或刷新后重发会先核对已保存的消息，不重复新建 user turn / 付费生成。没有自动后台重发消息。纯 STT 不创建消息或 Generation；发送语音仍走已有 message/generation 双幂等键。

## 录音、存储与平台

本轮短语音上限 60 秒（UI 提前半秒结束，避免容器尾部超过 Ears 60 秒）、8 MiB；本机草稿合计 24 MiB、7 天，达到容量拒绝新写入而不清理近期未发送资料。Blob 不进入 localStorage、SW 或诊断；localStorage 仍只由原文字草稿逻辑使用。退出账号清理缓存与账号标记，切会话不转移草稿；本标签页仅保留无凭据的账号 ID 标记，使语音状态接口暂不可达时仍可恢复同账号 Blob，未识别账号时不显示旧草稿；晚到权限/网络回调不能向新会话发送。IndexedDB 失败保留可试听内存草稿并提示勿关页面，不声称跨刷新保存成功。

浏览器录音使用 isTypeSupported 依次选 WebM/Opus、Ogg/Opus、MP4。WebM/MP4 必须通过**本机 ffprobe** 的真实音频轨道/时长验证才提升为 audio；禁止网络协议、限制 demuxer 白名单、单次分配、输出量与运行时间，视频/不可识别格式不冒充音频。不执行上传内容或 Shell。

开发机通过临时工具验证了真实 Chromium WebM。后续部署必须先核验受信系统 ffprobe 可用，或配置 `YANLAN_FFPROBE_PATH` 指向受运维管理的固定可执行文件；本轮没有安装生产软件。该路径不能由客户端指定。

Android 共用同一前端：新增麦克风与音频设置 Manifest 权限，沿用 Capacitor 8 的运行时授权；固定原生上传幂等键；已有 Keystore 媒体层允许受限音频与 Range；新语音详情端点排除通用离线响应缓存。没有改包名、签名或构建 APK。IndexedDB 属短期应用私有 WebView 存储，**不宣称为 Keystore 加密录音仓库**；长期已发送录音权威副本在服务端私有附件中。

## 迁移、回退与尚待验收

无新数据库迁移、无新增表/角色授权。复用 `attachment_asset`、`attachment_derivative`、`message_attachment`、生成附件快照和既有 STT 设置。隔离测试从空库运行全部现有迁移。回退代码不删除已生成附件、转写、聊天或快照；旧界面仍可下载附件。独立关闭 Ears 配置不影响文字聊天。

未发送/转文字后留下的已上传但未关联音频会占原附件配额，可由既有文件管理明确删除；本轮不擅自自动清理服务器文件。真实 Ears/真实 STT、Android WebView 真机、iOS Safari 权限与容器、系统来电/锁屏仍需单独环境验收。没有承诺所有浏览器、离线 ASR或永久免费。

参考仅用于协议与交互，没有复制第三方源码或素材：[Ears](https://github.com/Eveacla11/ears)、[MediaRecorder](https://developer.mozilla.org/en-US/docs/Web/API/MediaRecorder)、[转写 multipart 协议](https://developers.openai.com/api/reference/resources/audio/subresources/transcriptions/methods/create)、[Android WebView 授权](https://developer.android.com/reference/android/webkit/WebChromeClient)。任务书中的长按 Demo 已阅读；其模拟波形没有引入实现。
