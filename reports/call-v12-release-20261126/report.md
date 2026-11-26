# 檐岚通话 V1.2 联合发布验收

实施与整合见 [PR #55](https://github.com/maocomet/yanlan/pull/55)，同批上线的记忆整理修复见 [PR #54](https://github.com/maocomet/yanlan/pull/54)。开发基线为 `ba663788`。CC 后端和正式 PWA 使用已验证的 `4e536d26e14bab80fbbe1471a7404a0f5db121ab`。GitHub 主线合并提交为 `b9ed5f8d11567d3dcf56f49267a0bc54df2e533b`，两者 Git 树相同。无数据库迁移。

## 线上验证

- Ears 实际入口为 authenticated adapter，Groq 模型为 `whisper-large-v3`，语言为 `zh`。通话请求启用 `verbose_json`、温度 0、简体中文提示。首个真实合成音频请求带回全部三个分段指标。静音、低置信和服务错误有独立处理。普通语音和草稿沿用旧契约。
- 在标准化的单声道 16 kHz PCM 上，Ears 用 20 ms 窗的能量排除数字静音和极短瞬态，保留轻声。对 Whisper 分段，`no_speech_prob > 0.6` 且 `avg_logprob < -1` 时丢弃，`compression_ratio > 2.4` 时丢弃可疑段。其他有效段保留。PWA 在独立 Worker 中运行本地 Silero V5 和 ONNX Runtime Web 1.20.1，有运行错误时回退现有 RMS。APK 保留原生 Silero。两端沿用原有 AEC 和短句捕获链路。
- 线上 Ears 实测 480 ms 数字静音返回 HTTP 200、`no_speech`，耗时 263 ms。合成英文语音返回 `accepted`，耗时 623 ms。另三段低音量合成普通话「好／嘻嘻／谢谢大家」均被接收，耗时 666／541／764 ms，三段转写均有误。这些是合成器发音的结果。真人轻声、真实笑声与环境人声区分仍需实测。
- CC 安全切换前检查到活跃通话和生成数为零。Yanlan 自有 Claude Worker 随后端重启，启动阶段重试一次后恢复 active，仍使用原 Worker 构建。核对后端健康、前端进程实际目录、正式域名的 call.js、VAD Worker、模型哈希、服务工作线程缓存版本和未登录 API 的 401。正式 HTTPS 页面在 Chromium 中对 48 kHz 静音完成 Silero 推理，语音概率约 0.012。
- 发布前生产样本的 STT p50/p95 为 1125/1416 ms（43 轮），旧版上报的 VAD 时长为 2592/5549 ms（含尾静音，43 轮），first_play_ms 为 31526/502461 ms（28 轮）。线上抽样时尚无新版完整用户通话样本，因此无法给出可比的发布后端到端 p50/p95。

## 自动化与覆盖范围

- 基于隔离 PostgreSQL 的通话、记忆整理、语音附件与草稿等 10 个测试文件共 79 项通过。覆盖静音、重复候选、迟到候选、Claude P、幂等、idle、主动挂断、流式 TTS、旧版音频端点、整理员保存和待办发布失败。ESLint、TypeScript、构建通过。npm audit 高危门槛通过，开发依赖有 6 条中危告警。
- Chromium 通话 V1 回归 26 项、V1.1 回归 7 项通过。V1.2 专项测试实际加载本地模型，通过受控播放器验证疑似阶段音量 25%、一次上传、无 onset 永久打断和忽略后句首恢复。Ears 原接口回归 8 项、分段过滤用例 2 项通过。
- [Android 基线 CI](https://github.com/maocomet/yanlan/actions/runs/45792647797) 通过 JVM、lint、调试包和 Android 35 模拟器通话仪器测试。模拟器不提供真机耳机、蓝牙切换、真实麦克风回声、设备音频焦点或用户手机锁屏体验的证据。未单独向用户手机发送 FCM。
- 旧 APK 仍可能在 VAD 起点自行发送显式打断。请升级后测试两阶段插话。外放游戏中的真实对白也可能被识别，没有使用声纹。

## 回退

两台服务各做一次定向备份，均位于各自机器的 `/var/backups/yanlan-call-v12-20261126/`。已在原机器比对归档内容和 SHA-256，核对旧产物仍存在。未在生产执行整套灾难恢复演练。

1. CC 在无活跃任务时运行 `sudo bash /var/backups/yanlan-call-v12-20261126/switch-v12.sh rollback`，先切回旧 PWA，再切回旧后端 `6a290ed1`。随后检查两端版本、健康、鉴权及自有 Worker。保留期间新增的聊天、记忆和附件。
2. 如需回退 Ears，在其主机校验备份目录中的 `SHA256SUMS`，等待空闲，运行 `sudo tar xzf /var/backups/yanlan-call-v12-20261126/ears.tgz -C / opt/rikkahub-ears/adapter.py`，再运行 `sudo systemctl restart rikkahub-ears` 并检查 `/health`。原凭据和原依赖留在该主机。
3. Android 已安装更高 versionCode 后，常规安装不能用 Preview 8 覆盖降级。需要回退时用同一包名和既有固定签名构建更高 versionCode 的修复包覆盖安装，以保留本地数据。

## Android 安装包

[固定签名 CI](https://github.com/maocomet/yanlan/actions/runs/45836737102) 构建了 `0.4.0-preview.9`，versionCode 9，包名 `im.maomao.yanlan.preview`。已从私有 Release 下载并比对 89,475,065 字节的 APK。SHA-256 为 `edfa72dca54427480df3fb09785b4b094eb828cda2a2eedb8caf33c4c3e6ad7a`，签名证书 SHA-256 为 `0a6ffd7163653d92ec3546f2761ae105e992f6944bbdadd761b6b59342387852`。签名流水线与上一版证书比对通过，Firebase 客户端配置验证通过。[私有 Release](https://github.com/maocomet/yanlan/releases/tag/untagged-1e3f2b209d37f48fa436) · [下载 APK](https://github.com/maocomet/yanlan/releases/download/untagged-1e3f2b209d37f48fa436/app-preview-release.apk)

## 手机上怎么验收

覆盖安装 APK 或重新打开正式 PWA，接通后等助手开始说话。先短暂轻敲一下，再轻声说「等等」。前者如果触发候选，原句应恢复且不会增加用户消息；后者被明确转写后应只创建一条消息。挂断后检查通话记录中的已听、未听，以及安装前的聊天是否保留。真机可分别在扬声器、耳机和锁屏状态试一次。

同机 Chromium、隔离 PostgreSQL、模拟 STT/LLM/TTS 的三轮端到端采样如下，单位为毫秒。测试注入一段录音，不计人工说话时间；两版均在 TTS 尚未完成时开始拉取音频。样本少且主机负载有波动，未据此推断真机快慢。

| 版本 | STT | 首个 TTS 分块 | 客户端首次播放 |
| --- | --- | --- | --- |
| V1.1 基线 | 6 / 8 / 8 | 235 / 240 / 387 | 336 / 345 / 534 |
| V1.2 | 9 / 9 / 8 | 295 / 272 / 311 | 462 / 469 / 545 |

[固定签名覆盖升级的 Android 35 模拟器验收](https://github.com/maocomet/yanlan/actions/runs/45837652323) 已通过。CI 安装 Preview 8、启动并写入测试标记，再用 `adb install -r` 安装 Preview 9，核对 versionCode、应用 UID 和原测试标记。该项验证覆盖升级保留应用数据的机制，所用数据均为测试数据。

全仓 Vitest 共 2271 项，2245 项通过，26 项失败。对改动前主线 `ba663788` 使用同样隔离环境重跑全部 11 个失败文件，逐项比较测试名称，26 个失败用例完全相同。涉及历史向量记忆与提示词约定、上下文和轮换、生成快照、schema 的旧表数断言、工具箱，以及本机未配置独立 PDF 验收 socket。这次全仓结果仍有红项；本轮通话、流式音频、语音草稿与整理员专项全部通过。
