# PR #37：真实连接与手机预览准备

## 范围与基线

在 `codex/yanlan-voice-input-v1` 上继续，远程最新完整整合线仍为 `e74ba66`，PR #37 原候选 `ca74a98`。未使用旧 dev，未合并、未正式发布、未构建 APK。

本次只读核对正式后端 `d494807`、纸页前端 `ae8317a`、自有 Worker `fe28e6d`，均 active，45 条迁移；未修改正式数据、凭据、服务或网络。磁盘约剩 2 GB，预览复用现有依赖，没有全量备份。

## 真实 Ears 验证（没有真实音频/付费调用）

- 实际 authenticated adapter 源码哈希与先前报告一致。独立 Ears 服务 active。
- 从 Yanlan 所在机器使用**实际 `publicProviderFetch` 和 `checkEarsConnection`**，保留 TLS、公开 DNS/IP 限制和禁重定向。
- `/health` 200：`transcription_ready=true`、`voiceprint_ready=false`。
- 无凭据 POST 401；正确 Bearer 的 GET 405（通过鉴权，到达不支持 GET 的路由）；正确 Bearer 的空 multipart POST 422（缺 file，进入参数检查，未进入转写函数）。
- 凭据只在受控子进程内存中使用，不保存、不输出、不带入预览、不修改正式凭据。
- **完整声纹路线仍不可用**：现有 Ears 未安装其要求的声纹模型。本轮不擅自安装、训练、修改配置或重启。503 `voiceprint_model_not_configured` 现在明确拒绝，不将其当作绕过身份验证的 ASR 降级许可。
- 未运行真实录音转写、语气分析或收费模型，不能据此称真实语音 E2E 已通过。

## 独立 STT 适配

保留现有用户选择的 OpenAI-compatible 转写连接；另支持仅后端配置的 `YANLAN_STT_URL` / `YANLAN_STT_TOKEN_FILE`，走现有 authenticated adapter 的 `/api/listen`，显式 `tone=false, voiceprint=false`。不发送聊天模型参数，不执行语气/声纹/基线更新。该配置仅在没有有效用户 STT 连接时使用，不改变聊天 Provider。

Ears 完整模式与纯 STT 使用不同配置入口；前端不能提交上游地址或凭据。未知网络结果不重复转写；错误响应仍限长，身份拒绝不自动换服务。正式环境尚未启用这些配置。

## 本次验证

- TypeScript、相关 ESLint、后端构建通过。
- 18 项传输/鉴权/独立 STT 测试通过。
- 11 项真实隔离 PostgreSQL / 路由 / 媒体验证测试通过。
- 27 项真实 Chromium 交互断言通过，录音源是合成音频；360/390/430/1024px，无付费调用。
- 首次本地浏览器运行因新提取的测试 ffprobe 未设执行位而失败；纠正测试工具执行位后重跑全部相关浏览器断言通过，不是忽略失败。
- 手机真机麦克风、键盘、权限与手感由用户验收；本次不宣称已通过。

## 预览边界

使用当前真实前端、实际认证/附件/消息/Generation 接口和独立临时 PostgreSQL；转写、语气和聊天模型均 Mock。用户录音真实保存在预览私有附件中，仅供试听/交互，**不要录入私人内容**。真实 Ears 凭据不安装到 Mock 预览。

公网入口必须独立临时 HTTPS、有效登录、仅 loopback 后端/数据库、进程级禁止模型外联，保留 CSRF 和私有附件鉴权。不改正式 DNS、命名 Tunnel 或反代。预览限时运行，账号和临时录音不迁入正式环境。具体入口和实际烟雾结果在创建后补充。
