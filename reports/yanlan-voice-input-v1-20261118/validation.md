# 验证报告 · 语音输入 V1

状态：开发候选，未部署、未合并、未构建 APK。基础提交 `e74ba66a`；后端阶段提交 `04f9eef`；输入框与原生适配提交 `3033a6c`，后续草稿恢复与验证在同一功能分支继续提交。CI 最终结果在本报告下方补记，不以旧流水线代替。

## 验证范围与真实程度

- 本机 TypeScript、ESLint、后端构建通过。
- 本轮隔离 PostgreSQL 16 + pgvector 空库运行全部既有迁移，语音无新增迁移、无生产数据。
- 最新语音专项：24 项通过（transport 13、真实 DB 7、鉴权路由 3、真实媒体探测 1）。此外同轮相关附件 API 22、原 TTS 27、Claude 附件/Unix 传输 10 项通过。最终统一 CI 将对候选执行 83 项，不把分次结果重复相加。
- Android 仅共用静态资源打包（515 项）、资源完整性和 JS 策略 7 项通过；没有 APK、签名或安装。JVM `MediaByteRange` 11 条断言由最终专项 CI 编译并通过；本机无 Kotlin CLI，不冒称 Android 原生全工程编译通过。
- 真实 Chromium + getUserMedia/MediaRecorder + AnalyserNode + 生成的正弦波麦克风输入；真实 Fastify、会话鉴权、Origin 校验、文件存储、数据库、Generation 与 SSE；Ears/ASR/普通 API 模型均为 mock，真实付费调用 0。

## 已覆盖

- 纯 STT 不调用 Ears；中文转写；部署适配器 tone/voiceprint 参数和 nested inference；HTTP 200 陌生声音、4xx 拒绝不能降级外发；明确不可用仅一次降级；未知结果不得重复付费；不虚构语气。
- 真实音频容器/时长、伪造 WAV、空音频、过长音频；真实浏览器 WebM 上传被识别为音频。
- 真实数据库并发 claim、重启后 processing、只查结果不重发、跨账号所有权、关联后不可变、失败不泄漏上游私有错误、具体音频绑定转写、API/Claude 共用冻结内容。
- 会话鉴权、Origin 拒绝、private/no-store、Range、上传消息幂等；普通文字/附件与已有 Claude 图片/文件历史、TTS 协议。
- 浏览器拒绝权限、按住录音、滑动取消、松手预览、真实试听、IndexedDB 失败仍可内存试听、刷新恢复、网络丢上传响应后幂等重试、STT 只回填、显式发送、私有历史播放/转写、不同聊天隔离、后台停止、退出清理。
- 360/390/430 CSS px 与 1024 桌面无水平溢出；系统深色偏好下延续现有浅色纸张主题，没有擅自新增全站深色主题。减少动画与真实触摸指针取消均在 27 项浏览器断言中通过。

浏览器最终断言与环境：[`browser/evidence.json`](browser/evidence.json)。截图均为虚构资料，不含用户私有音频或凭据：

- [文字输入框](browser/composer-light-390.png)
- [录音及真实波形](browser/recording-390.png)
- [松手预览](browser/preview-390.png)
- [语音消息与转写](browser/sent-390.png)
- [360](browser/preview-360.png) / [430](browser/preview-430.png) / [桌面](browser/preview-1024.png)

## 验证中修复的问题

1. 实际 Ears 运行的是鉴权适配器，不是原始 server.py；补齐显式分析/声纹参数和 nested inference。
2. Ears 声纹拒绝可为 HTTP 200 空正文；改为身份拒绝，不回退 ASR。
3. 原生桥每次重新暂存文件可能改变上传幂等键；沿用草稿固定 key。
4. 原生媒体层只放行图片会拒绝音频；补白名单、加密缓存和受限 Range。
5. IndexedDB 同步异常需要友好提示，已录音仍可内存试听；音频详情在流式末尾重绘时保留同一 DOM 和展开状态（最多 64 个本账号临时视图，登出清理）。
6. 本机清理失败后的重新发送增加服务端音频→消息关联核对，刷新后也不重复创建 user turn 或 Generation；补充真实 DB 与浏览器回归。
7. 早期测试用 Response.clone 的未消费分支导致 cancel 等待；修正模拟响应，未跳过声纹拒绝断言。浏览器早期定位器与异步重绘检查也已修正并重跑。

## 未验证 / 不冒充完成

真实真人语音、真实 Ears/Groq/转写模型、线上 HTTPS 凭据、真实 Claude 模型体验、Android/iOS 真机、来电与系统回收均未验收。Android 原生全工程未编译，本轮不签名 APK。纯 STT 当前仅适配 OpenAI 兼容转写协议，不宣称所有聊天 Provider 支持 ASR。处理结果未知时优先不重复付费，需显式核对或新录音，不提供自动重试链。

## CI

最终功能候选 `2250e6a07c1078a8efcf4106207c1f8dad6e830f`：[专项 CI 44256798972](https://github.com/maocomet/yanlan/actions/runs/44256798972) **success**。最终统一执行 83 项 Vitest、27 项真实浏览器检查、原生 JS 策略与 JVM Range 11 条断言，类型、Lint、构建、隔离迁移均通过；没有 skipped 或借用旧候选绿灯。后续仅报告/截图提交不改变这个经过验证的功能树。

旧候选 CI 44254949168 在补充清理失败幂等回归后由新候选取代，状态为 cancelled；它的安装步骤不必要地通过 apt 重装已存在工具。最终流程先使用 runner 既有 ffprobe/Kotlin，仅缺失才限时安装，不将环境等待当业务失败，也不通过跳过检查制造绿灯。流程仅使用一次性 PostgreSQL、mock 和 JVM 小型测试，无生产密钥、真实模型或 Android 签名环境。

本机独立交互预览额外烟雾验证：实际 HTML 包含语音模块，虚构账号通过原登录接口返回 200；测试实例退出后清理自己的临时库。没有绕过正式认证。
