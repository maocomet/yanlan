# Yanlan · 小宠物微调、正式 PWA 发布与 Android Preview 4（含 FCM 实测）

日期：2026-11-24。执行者：Codex。用户已授权本任务范围内的开发、修复、整合、测试、正式 PWA 发布、必要的 FCM 配置/代码修复与 GitHub 固定签名 Preview APK 构建及私有交付。按下列顺序自主完成；普通问题自行解决，不逐项请示，不新增用户设置或无意义门禁。既有签名身份、权限与真实数据保护边界必须保留。

## 0. 基线与发布顺序

- 仓库 maocomet/yanlan。任务基线为 feat/pwa-viewport-composer-pet-20261124 的 a7a53d58d355ce35b395cd5875338ebd09ae2979（PR #48）；其中 e8ee65376509326e5f0c4faf2d3644c9a2f683ef 是报告记录的当前 PWA 业务提交，前置 release/yanlan-20261124-ui-memory 为 7db9c6becd2a7411bc979d5ce466c9eed7d94cb7。不要从落后的 dev 开发，也不要从旧 Android 签名分支直接开发。开始时 git fetch 并检查新提交、工作区、实际 CC 线上前端/后端/Worker SHA、已有 PR 与分支血缘；保留最新已经部署的修复与用户数据，安全整合必要差异，避免重复合并或覆盖其他并行工作。任务文档分支不是新的生产基线。
- 顺序：①宠物 CSS 微调及回归 → ②正式 PWA 发布、线上验收并记下准确 SHA → ③以该完整代码为基线适配 Android，检查并实际测试 FCM → ④所有相关修复完成后通过 GitHub Actions 固定签名构建 → ⑤私有 Draft Release 交付。若第三阶段发现影响共用 PWA 的问题，补修并发布 PWA 后再冻结最终 APK 源码，不打旧包。
- 上次固定签名 APK 是 2026-10-26 的 Preview 3（52fc6f77b0803fdd3f9bd257e84b9e05d9d4d9bd），此时与本任务基线相差 311 个提交；不得只把宠物补丁 cherry-pick 到旧 APK 分支。包含共读、TTS/STT/Ears、通话、文件创造/HTML JS、表情包、记忆召回/整理/天空、工具箱、消息流式及网络修复等完整新增功能。

## 1. 小宠物微调（PWA 与 APK 共用）

文件 ui/diary/composer-pet.css；当前 .composer-pet 为 bottom:100%、left:clamp(54px,15.5%,116px)、transform:translateX(-50%)，active 同 transform。
- 两只小宠物 Codex 与 Clawd 相对当前定位统一左移 1 CSS px、下移 0.5 CSS px。可用 left:calc(clamp(54px, 15.5%, 116px) - 1px) 与 bottom:calc(100% - 0.5px)，或等价实现；正常/active 一致，保留相对 form 的定位与各动作独立锚点。
- 仅 Clawd 的 idle SVG（当前 44×35px）略微等比缩小，建议先用 40×32px（约 -9%，仅为试调值），以可见躯体与普通动作帧相近且脚底贴边为验收标准；必要时微调 idle 尺寸/基线，不缩小动作 GIF 的整张透明画布，不改变 Codex 的任何尺寸。保留赛车、lurking 等特殊动作锚点，勿改素材或动画状态机。
- 保持当前静止/随机动作/点击立即切换、外观 Codex|Clawd 持久化、焦点不丢失、键盘开合、SSE、Spark 独立、减少动态效果行为。补充定位、静止尺寸/动作基线、active 一致性及两只宠物切换的回归；用多个移动宽度和键盘开合检查，已有测试复用。

## 2. 正式 PWA 发布

- 复用现有部署规范和生产服务，检查相关 lint/typecheck/测试（含 viewport-and-pet、pwa-viewport-composer-pet、chat-sticker-voice-ui-fixes、发送确认等），通过后直接正式发布用户正在使用的 PWA（非仅预览/测试）。
- 检查真实入口、静态资源及 MIME、rev、Service Worker/缓存更新、线上 SHA 与版本一致，确保已有安装的 PWA 可正常刷新且不清除用户资料。保留上一个前端产物可快速回退。
- 本次单纯 CSS/前端部署不必重复备份全库、不重启无关后端或 Worker；仅实际需要修改后端/迁移时执行对应必要的安全备份与验证，不反复做无关全量备份。记录发布证据后直接继续 Android 阶段，不等待用户验收确认。

## 3. Android 本地优先适配及完整性检查

- 检查 apps/android-client/scripts/bundle-assets.mjs：当前手动清单缺少 viewport.js、composer-pet.js、composer-pet.css 和 ui/diary/pets/ 的全部运行素材。补齐并基于实际 connected HTML 与共享静态资源映射/清单统一收集，避免日后每次手工补遗漏；允许有必要的 Android 专有资源和明确排除 PWA-only 内容，不无差别拷贝开发 demo、凭据、报告等。
- 对 HTML/CSS/JS、动态 import/Worker、字体/GIF/SVG、运行时素材、URL/revision 路径和 MIME 做打包完整性检查；同步生成 www 与 Capacitor Android assets，核验最终 APK 内文件、manifest SHA 与构建 SHA，启动离线及联网页面无本地资源 404。测试必须能发现缺失资源而非仅给已复制文件计算哈希。保留本地优先架构、受保护的原生网络桥、加密与锁定，禁止切换到远程 server.url。
- 检查最新 Android WebView 兼容性：键盘开合/退键盘/滚动、两宠物/设置切换、语音录制 Ears/STT/TTS、语音通话权限/字幕/结束、表情上传/播放、混合消息、HTML 隔离 JS 预览、文件下载/分享/导入、共读、天空/记忆待办/召回、SSE 发送/取消/重连、本地离线和恢复。检查 CSP 与 sandbox、媒体 blob/range、原生桥 URL/API/HTTP 方法白名单等是否覆盖新增合法功能；仅做必要的安全适配，不全面放开 CSP 或禁用正常功能来通过测试。使用已有相关测试、Gradle unit/lint、浏览器或可用模拟器；没有真机则如实标明。
- 覆盖升级保持包名、证书、SQLite/Keystore、登录会话、草稿、缓存聊天、私人文件、通知设置、既有权限和用户选择；不得清数据、卸载重装、重置数据库/密钥或重放计费请求。若需模拟升级仅用虚构资料/可用测试设备，勿污染真实聊天。

## 4. FCM 现状核查、修复与实际通知测试（不另起一套）

参考 apps/android-client/README.md 2026-10-27 维护说明（此前用户确认通知测试通过），src/android-push/{fcm,routes,service}.ts 以及原生 PushController/MessagingService 等实际代码。当前真实生产是否仍可用尚未核验。
- 在实际生产 CC 环境核对运行配置 ANDROID_PUSH_ENABLED、Firebase project、ADC/服务账号凭据路径及权限、客户端 google-services 配置项目和 preview applicationId、数据库迁移、应用角色权限、outbox/发送循环、已注册设备与 token 刷新/失效状态；仅使用脱敏状态，绝不打印/提交/外传凭据、Token、私密通知内容。服务器 ADC 服务端私钥只留在服务器受保护位置，绝不放 APK、客户端配置或 CI 签名环境。用户此前配置过服务端凭据，先查现有安全配置，不要求重复提供；如果缺少权限或凭据且不能安全恢复则如实报告。
- 使用已有认证路径核验 GET /api/v1/android-push/status；其 server_configured 只是 sender.available（enabled/project），不能证明凭据可用。对用户本人已授权、仍有效的一个设备用现有 POST /api/v1/android-push/devices/:id/test 发一条无隐私内容的真实测试通知，不触发 AI/不消耗模型额度；优先使用现有测试入口或有权限的测试会话，不绕过鉴权、不群发。核对事件、outbox 状态、Firebase 返回消息 ID（脱敏）、GET /events/:id 及已有回执机制；必要时在可控测试条件下复测，勿制造重复通知。若没有可用真实设备或授权会话，完成能做的服务端检查并明确缺少的证据，不能虚构送达。
- 分别记录：配置是否齐全、真实 FCM 接收是否成功、客户端回执是否存在、是否真实看到系统通知（后二者不能混淆；没有真机/回执不能声称送达）。同时回归普通回复、定时/空闲唤醒、前台当前会话抑制、其他页面提醒、后台通知、点击跳转与解锁、Token 续期、已读/重复事件去重；尽量用虚构事件或已有测试，不主动触发付费模型/打扰其他会话。Android 系统强停/省电导致不保证送达是边界而非假装通过。
- 发现配置/代码故障在授权范围内直接修好并验证；如果涉及生产后端更新，做最小必要变更和有依据的备份/回滚，不把旧代码覆盖到生产。非必要不动数据库或 Worker。不要以模拟 sender 成功替代真实 Firebase 检查。
- 若真机送达暂无法验证但 APK 构建与服务端检查均完成，继续交付并给用户一个最短的通知真机验收步骤；若确定有未修复的 FCM 故障，明确标记，不宣称全部完成。不得因等待手机操作卡住可独立完成的工作。

## 5. GitHub Actions 固定签名 Preview 构建（不是 VPS 签名）

- 沿用 .github/workflows/android-preview.yml 的 workflow_dispatch（version_code 输入）和 android-preview GitHub Environment：现有固定 Preview signing Secrets、Firebase 客户端配置、ANDROID_TEST_LAST_VERSION_CODE 版本账本。签名只在 GitHub runner 进行；不下载/转移 JKS 或 Secrets 到 CC/yanlandev，不生成临时签名，不替换证书，不改变包名或将包改为 production/debug。
- 上次使用 codex/yanlan-android-preview-phase2 作为签名环境允许的分支（参考 reports/android/preview3-20261026/delivery.md）。先检查实际环境允许分支、工作流与历史账本；在不覆盖其他工作、不强推、不放宽保护规则的前提下，将最终已验证代码快进/安全整合到既有允许的签名分支。该分支只是构建入口，绝不拿旧代码当开发基线。通过 GitHub Actions 对最终准确 SHA 触发固定签名 CI（例如 gh workflow run android-preview.yml --ref <允许分支> -f version_code=4，实际版本按账本），跟踪到成功，失败自行修复并重跑。
- 目标 applicationId im.maomao.yanlan.preview，versionCode 4、versionName 0.4.0-preview.4；若远端历史已有更高版本则严格递增且名称对应。沿用既有版本历史校验，不重置 LAST_VERSION_CODE，不覆盖历史 Draft，不把未验收版本虚报为已验收。按既有账本流程记录本次构建与验收状态。
- 证书 SHA-256 必须与 Preview 3 一致：0a6ffd7163653d92ec3546f2761ae105e992f6944bbdadd761b6b59342387852。核对 apksigner、包名、versionCode、versionName、APK SHA-256、Firebase 客户端配置真实存在且匹配、最终 APK 本地资产清单。CI 中现有 Firebase 配置可选逻辑不能被当作本次通过证据；本次需要 FCM，缺配置必须修复或明确失败。保持私有仓库与私有 Draft Preview，不发布正式 production 渠道。
- 允许现有授权范围内的 CI 触发/重跑、必要测试/配置修复，不绕过 GitHub 受保护环境或审批；仅确实缺少不可替代权限/凭据时反馈，不让用户逐步传话。

## 6. 交付

在 GitHub 私有 Draft Release 保留 app-preview-release.apk、android-preview-report.json、android-preview-upgrade.json 与简短交付报告。给用户：
1. PWA 正式上线的 SHA/地址、APK 最终源 SHA、CI run 链接和 Release 下载链接、版本/包名/签名和 SHA-256。
2. 主要新功能、Android 适配/资源补齐情况、测试结果与任何残留问题。
3. FCM 配置、实际发送、回执/真实手机显示分别记录；不能验证的明确说明。
4. 最短真机验收：直接覆盖安装（勿卸载或清数据；签名冲突停止），确认旧数据、输入框两宠物及键盘、语音/表情/文件基本路径、设置中的测试通知及后台通知。无需用户先验收才打包；交付后用户自行体验。回退时使用同证书、更高 versionCode 的兼容 APK，绝不要求清库降级。

本任务仅在必要范围内修复，不加入新大功能，不重构无关系统，不增加 UI 配置或确认弹窗。普通开发/测试/部署/CI 故障自己解决，完成后汇报，而不是中途停下来询问用户。
