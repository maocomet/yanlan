# ElevenLabs v4 适配与验收（2026-11-02）

## 基线与改动

独立分支 `codex/yanlan-eleven-v4-tts`，继承整合基线 `fb3e772`；没有使用旧 dev，没有合入 dev。正式前后端检查仍为 `2e8a117`，本轮不部署正式入口。

- `ui/diary/resources.js`：现有无箭头模型手风琴增加 `eleven_v4` 和 `eleven_v4_turbo`，保留四个旧模型，沿用连接偏好、Voice ID、加密 API Key 和原播放 UI。
- `src/tts/provider.ts`：v4 使用 `POST /v1/text-to-dialogue/stream`，`inputs:[{text,voice_id}]`；Turbo 使用 `wss://api.elevenlabs.io/v1/text-to-dialogue/stream-input`，固定 model/output_format，首帧注册一名声音并提交认证，随后 inputs 与 close_socket。逐块接收 base64 音频，只有真实 `is_final` 才完成；`is_final_audio_for_turn` 不冒充整个流结束。
- 旧模型继续 `/text-to-speech/:voice/stream`。不向 Dialogue 发送旧 TTS 的 text 顶层参数、voice_settings/chunk_length_schedule 等未使用参数，不对旧模型发送 Dialogue inputs。不强制语言参数，中文按原 UTF-8 传入；API 模型声明支持中文不代表用户账号已获得模型权限。
- WebSocket 复用现有 undici，不新增依赖；固定官方 TLS 域名，真实 TCP DNS lookup 使用现有公网地址验证，凭据不进 URL/日志。未知/不完整帧、上游错误、提前断开、超时、字节上限失败后回文字，不自动重连或重复付费。
- `src/tts/service.ts`：新模型进入新 Generation 冻结配置，旧快照不变。原 Generation 停止/失败时取消待执行合成；运行中每500ms核验原消息及 Generation，不依赖当前前端页面。服务关闭中止语音请求。已经 ready 的历史音频仍可读取。
- 无数据库迁移，沿用0036四张表。普通 API/Claude P、工具、记忆与聊天 SSE 未修改。

## 官方核对

- https://elevenlabs.io/docs/overview/models
- https://elevenlabs.io/docs/api-reference/text-to-dialogue/stream
- https://elevenlabs.io/docs/api-reference/text-to-dialogue/ttd-websocket
- https://elevenlabs.io/docs/eleven-api/guides/how-to/websockets/realtime-tdd

官方概览区分 v4 Dialogue HTTP 与 Turbo WebSocket；WebSocket 文档在多声音上有表述差异，本实现只注册既有单 Voice ID，符合两种说明。close_socket 会刷新短中文文本缓冲并产生最终事件，不依赖中文凑满英文词数阈值。

## 本地实际验证

- TypeScript 构建（包含类型检查）、相关文件 ESLint、diff检查通过。
- 协议/适配器27项：中文/Unicode、旧四模型HTTP兼容、v4HTTP分块、Turbo三帧协议、多个音频块、最终事件、错误/提前断线/非法媒体/大小上限/取消/超时等。模拟 HTTP/WebSocket，无真实账号请求。
- 独立临时PostgreSQL迁移0000—0036后，11项真实数据库测试通过：配置冻结、取消、失败文字回退、幂等、权限、缓存和额度等。没有连接正式数据库。
- 真实 Chromium + 真实测试后端/数据库29项检查通过：原播放/暂停、鉴权Range、刷新恢复、窄屏、两新模型从实际表单保存并进入后端冻结值。宽度360/390/430/1024；界面截图见 models-390.png。
- 无真实 ElevenLabs 调用，无真实模型扣费，无 Android 构建；未宣称真机或真实 v4 音质已通过。远程全套 CI 未触发，只做必要本地专项验证。

## 播放边界（重要）

上游 HTTP 与 WebSocket 均按真实音频块接收，但继续沿用现有“每段合成完整、鉴权私有缓存、用户点击播放”机制。它不是浏览器边接收同一段字节边播的 MSE 实时播放，也不自动播放。聊天正文流式和逐段语音生成保持原样。旧 Android 的二进制音频桥未实现，仍保留文字降级；不声称旧 APK 已能播新音频。

现有限制保留：默认单段300 Unicode字符（可配置至2000）、每Generation8段、30秒超时、8MiB、共享日字符预算。未为新模型扩大免费额度或取消保护。测试实例另限制每日1800字符、一次一段、并发1；添加有效 ElevenLabs Key 后，用户主动发送测试消息会真实消耗 TTS 额度。

## 隔离部署与回退

提供独立验收启动器 `ops/tts-v4-acceptance/server.mjs`，只接受带明确测试库名的新库及固定隔离端口，使用模拟聊天Runtime。只有用户在该实例配置自己的语音Key才会真正合成；不复制正式凭据、聊天或记忆。正式依赖门禁既有中等告警仍未解决，本次没有隐藏或放宽它，也不将隔离部署视为正式发布批准。

验收沿用已有测试 HTTPS 入口并采用独立路由Cookie，认证Cookie仍由真实登录接口校验；路由Cookie不授予API访问权。旧验收后台/数据库保留，不修改生产路由。具体部署证据另见 deployment.md（完成后补充）。回退只撤销测试前端的路由包装并停止新测试实例，保留独立测试库与文件；无需撤迁移、恢复旧生产数据库或重启正式服务。

## 手机验收

1. 打开独立测试链接并用专用测试账号登录，勿输入正式账号密码。
2. 设置→模型与链接：新增自己的 ElevenLabs 连接；先选择旧模型确认原路径；然后选 Eleven v4 保存。
3. 伙伴→虚构语音验收伙伴→基础信息填写适用 Voice ID。打开虚构聊天发送一句话；聊天模型为本地模拟，语音调用为真实 ElevenLabs（配置有效Key后）。点击胶囊播放、暂停，查看文字。
4. 改选 Eleven v4 Turbo 再发一次，检查中文播放、失败时原文保留。不要反复发送以免浪费额度。
5. 回复生成中停止，确认未开始语音不继续合成；刷新可读取已完成音频，不重复合成。
6. 真实账号若无v4权限、额度不足或上游超时，应降级文字，不能误报成功。真实音质、手机浏览器播放、账号权限由用户验收。
