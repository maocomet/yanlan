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

## 已建立的手机预览

- HTTPS：https://charms-readings-ian-research.trycloudflare.com
- 不可变预览代码：`d9e2f0818ff4570cc57f3f207a232b77cc4aa099`；公开 `voice-input.js` 与该快照逐字节一致，SHA-256 `087d24c0cad102a352a5bd86cf98bfc310575e1b0afd409c19a8fbfa8457288d`。
- 临时虚构账号通过对话单独交付；口令不提交 Git、不出现在服务日志。HTTPS Secure + HttpOnly + SameSite=Strict Cookie。
- 独立测试服务与专用 quick tunnel，最多运行 3 天（约至 2026-11-21）；重启或临时 Tunnel 故障可能使地址提前失效。无生产路由、DNS、共享 Tunnel 改动。
- 预览后端与 PostgreSQL 仅 loopback，测试库独立密码与临时附件目录；系统级只允许 loopback 网络。服务资源上限 768 MiB / 70% 单核，Tunnel 128 MiB / 20% 单核；启动后测试服务约 294 MiB。独立预览占磁盘约 233 MiB，已清理本轮重复下载的临时测试工具，未清理其他资料。
- **8 项公网 HTTPS 烟雾通过**：匿名私有接口 401、登录安全 Cookie、授权接口 200、安全上下文真实 MediaRecorder 上滑取消、试听、上传→Mock Ears→真实 Generation→消息显示、私有音频 Range 206 / 匿名 401、跨源写入 403。
- 公网测试也是 headless Chromium + 合成麦克风，不能当作 Android 手机验收。截图使用虚构记录；预览不会调用真实 Ears、ASR 或聊天模型。

### 手机验收

1. 用 Android Chrome 打开上方地址，以单独收到的临时账号登录；不要使用正式账号。
2. 伙伴→虚构蓝莓伙伴→虚构语音验收（已含自动化产生的虚构样例）。
3. 点麦克风→允许浏览器录音→按住说话；上滑取消应不留下消息。
4. 再录一次，松开试听；检查暂停、重录、取消和返回文字草稿。
5. 「转成文字」应回填固定虚构文本但不发送；「发送语音」应出现自己的音频胶囊与 Mock 回复，转写可按需展开。
6. 录音后刷新、切会话再返回，确认未发送草稿恢复；检查软键盘、小屏布局与触摸手感。
7. 不录私人内容。音频只在隔离预览私有保存，用于界面验收；正式转写文本和语气仍待真实环境后续验收。

### 收尾与下一门槛

PR #37 仍为 Draft。真实 Ears 声纹模型修复/替代策略需要明确授权后单独处理；本轮未改 Ears。用户确认 UI 后再按规范整合与准备正式 PWA；未经批准不合并、不发布。Preview 4 APK 在正式 PWA/真实语音/记忆联合验收后再构建。

## 最终 CI

实现提交 `d9e2f08` 的 [Actions 44281715412](https://github.com/maocomet/yanlan/actions/runs/44281715412) **SUCCESS**：完整 TypeScript / ESLint / 构建、空白隔离数据库迁移、相关传输/附件/TTS/Claude 回归、原生媒体策略/JVM 检查、真实浏览器交互全部通过。后续提交仅补充报告/截图，不改变实现或预览构建。

公网验收证据：`browser/public-preview-evidence.json`、`browser/public-preview-390.png`。录音是浏览器合成音源；未使用真实私人音频。
