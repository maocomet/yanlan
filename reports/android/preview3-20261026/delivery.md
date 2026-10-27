# Preview 3 交付与验收

已完成代码和固定签名 APK；**正式 PWA、后端、Worker、数据库没有发布或迁移**。真实推送尚未验收。

## 下载与身份

- [私有 Draft 下载](https://github.com/maocomet/yanlan/releases/tag/untagged-aa8826e80305ee819fb6)（使用有仓库权限的 GitHub 账号登录；若链接不可见，从 Releases 中打开“檐岚 Preview 3”草稿）。
- [签名构建](https://github.com/maocomet/yanlan/actions/runs/40367582573)，[全量回归 CI](https://github.com/maocomet/yanlan/actions/runs/40366006694)。
- APK：`app-preview-release.apk`，包名 `im.maomao.yanlan.preview`，版本 `0.4.0-preview.3` / versionCode 3。
- 构建代码 `52fc6f77b0803fdd3f9bd257e84b9e05d9d4d9bd`。独立分支 `codex/yanlan-preview3-joint-update`；为沿用签名环境原有单分支权限，将同一代码快进同步到 `codex/yanlan-android-preview-phase2`。没有改 dev、正式发布分支或签名环境分支权限。
- APK SHA-256：`70b7210431e903cd57ebf1f490f1ebfcc0da5e804e654faab070d562c0185b60`。
- 证书 SHA-256：`0a6ffd7163653d92ec3546f2761ae105e992f6944bbdadd761b6b59342387852`，与 Preview 2 一致。
- 官方 apksigner 校验成功；504 个 APK 本地资源逐个核验；无远程 server.url，无私钥容器，Firebase 客户端资源存在。版本记录校验前版 2 → 新版 3；环境旧基线 0 已补正为 2，未清零、未替换 JKS。
- 初次候选构建 40364616629 在 Draft 保留前取消，补回存储入口后重新构建；没有覆盖既有版本或删除历史 Release。

下载后可在可信电脑运行 `sha256sum app-preview-release.apk`（Windows：`Get-FileHash .\app-preview-release.apk -Algorithm SHA256`）核对上述哈希。**直接覆盖安装 Preview 2，不卸载、不清数据。** 若提示签名冲突或无法升级，先停止并反馈，不要卸载。静态升级条件通过，真实资料保留须手机安装验证。

## 实现与代码

| 部分 | 本轮变化 | 主要文件 |
|---|---|---|
| 共用 UI | 一层临时提示、顶部约 1/8 高度；真实连接符号；紧凑资料区；头像直达既有图库；设备/本机文件/通知顺序；应用信息手风琴，在线更新明确未实现 | prototypes/diary-v1/app.js、ui/diary/status.js、live.js、live.css、serve.mjs |
| 原生安全与体验 | 普通解锁页面默认允许截图，锁定/后台/敏感输入仍保护，可持久化禁止截图；锁定时关闭私人弹层，提示仍可操作；原存储导出能力迁入本机文件 | MainActivity.kt、ScreenshotPolicy.kt、YanlanNativePlugin.kt、native.js/native.css |
| Claude P 额度 | 独立私有授权文件、scope/权限/有效期校验；不替换聊天凭据；保留单飞、10 分钟缓存、退避；只显示真实返回的窗口 | src/cc-worker/quota-auth.ts、quota.ts、main.ts、ui/diary/resources.js |
| 消息提醒 | Generation 完成事务内入队；真实可见消息末尾推进单调已读；后台 FCM、前台轻提醒、两条路径共用去重；不回填历史通知、不重发模型请求 | src/chat/lifecycle.ts、src/android-push/*、ui/diary/new-messages.js、原生 PushController/PushPolicy/MessagingService |
| 构建 | 校验 Android Firebase 客户端配置，拒绝服务端私钥；固定签名、版本账本、私有 Draft 保留 | android-preview.yml、validate-firebase.py、APK 报告/升级脚本 |

阶段提交：824a458（共用 UI/原生策略）、e151383（额度）、56e686c（持久通知与已读）、414fa4a（配置和锁定加固）、3eab75c（纸页折叠）、4233733（网络状态失效）、897ee3e（提醒去重）、815d012（保留存储入口）、52fc6f7（弹层和锁定交互）。其后交付报告提交不改变 APK 业务代码。

## 真实验证与限制

- TypeScript、Lint、构建、脚本构建通过；最终 CI 54 文件 **634 测试**通过。
- 真实浏览器：聊天/设置 **170** 检查；状态层/已读/去重 **39** 检查；额度组件 **33** 检查；另有 Skill、轮换、唤醒、诊断及开屏回归。
- 本地 Android Debug assemble、Lint、**16 项 JVM 测试**通过；最终 Preview 签名构建也执行 Gradle 单元测试和 Preview Lint。前端包测试 8 项、Python 签名/配置测试 6 项通过。
- 隔离数据库：0000—0032 共 33 项迁移、空库与旧库升级、二次执行、安全降级再升级、角色单项权限验证通过。普通回复/唤醒通知、已读、Token 轮换、撤销、失败重试与退出登录使用虚构资料验证。
- 额度真实只读查询在 2026-10-26T16:32:48Z 经现有 Worker 代理返回 HTTP 200，支持 five_hour、seven_day 的已用百分比和重置时间；当时未返回 Opus 独立限额。本次没有把真实数值写死到 UI。授权到期或缺 scope 会明确显示不可用/需要重新授权，不伪造 0%。兼容用量端点非稳定公开 API，不承诺长期可用；未实现自动刷新 OAuth 凭据。
- Firebase 客户端配置已通过构建校验并注入 APK；服务端 HTTP v1/Admin SDK 和 outbox 为**模拟发送验证**，没有真实服务端凭据，**没有证明真实 FCM 送达**。FCM 接受与手机实际显示分别记录，不混为一谈。data-only 投递受系统、省电、Google Play 服务和网络影响，强制停止后不能保证到达。
- 已读系统是当前 V1 的可见消息游标与持久去重，不等同于 QQ 的完整同步协议。网络回执未及时到达仍可能收到提醒；退出账户会清理临时游标/设备注册状态。PWA 无浏览器后台 Web Push。
- 无真机、无模拟器安装验收；没有在手机上验证覆盖升级资料保留、系统截图/录屏、锁定行为或真实推送。没有调用真实收费模型。
- 网页代码已完成但未发布，因此正式 PWA 仍是旧版本；APK 可先测原有聊天和本轮客户端功能。现有后端未发布时，额度和通知会如实显示尚未启用/不可用。

## 数据库与待审批的上线

正式只读台账：31 项、最后 0030；0031（设备/事件/outbox）、0032（已读游标/普通回复事件）均未执行。正式应用角色匹配新迁移 GRANT；正式库本轮零写入。正式前后端仍为 b1965937b2e9018d2ec13d5ff344f4a6ef4f2400，自有 Worker 仍为 fad92c6b5cdd8cb12b9475e5c8864cb7a50d8c24，均 active；正式入口健康接口 HTTP 200。

后续需要一次单独批准：发布正式前端和后端、自有 Worker；执行 0031/0032；配置独立额度凭据路径；配置目标 Firebase 项目最小权限的服务端 ADC 凭据并启用 ANDROID_PUSH_ENABLED。服务端私钥只进受保护的服务器凭据位置，绝不进入 Android Secrets/APK/Git。审批前不改正式部署，也不新建公网入口。

上线前检查安全空闲，备份数据库、附件、Skill、配置和 Session，实际恢复到隔离库验证，再迁移并以有效应用角色检查新表权限，保留原产物与可原子切换的回退位置。本轮没有授权生产备份/切换，因此不能把开发库的恢复演练说成正式数据备份已完成。

兼容回退：关闭推送及新功能后切回现有兼容代码，保留新增表、列和所有新增聊天；不执行删除迁移列、还原旧生产库或清空数据。0032 回退到 0031 代码时保持推送关闭，避免旧发送器误解释新增 generation 事件。客户端不能常规降装 versionCode 2，若需回退，应使用同一证书以更高 versionCode 打包兼容代码，保留本地数据库。

## 手机最简验收

1. 下载并覆盖安装；在 Android 应用信息确认 0.4.0-preview.3。解锁后检查旧伙伴、聊天、草稿和文件仍在。
2. 断网重开：本地小屋及缓存聊天可看；恢复网络后云端符号根据真实连接改变。“正在打开”位于顶部，无常驻连接框，不挡输入框。
3. 设置：头像可修改；设备登录、本机文件、消息通知入口可用；本机文件→本地存储与导出可查看用量和待核对记录。应用信息展开收起；APK 在线更新明确未实现。
4. 普通页面截图/录屏；隐私开关启用后再试；打开弹层再切后台/返回，确认私人内容被锁住且解锁按钮可点击。
5. 任选普通 API 和 Claude P 原会话聊天，检查流式、思考、工具、附件、取消、断线恢复。你主动进行真实模型验收会使用自身额度；本轮自动测试未消耗模型额度。
6. 额度和通知在正式后端获批部署前只验收不可用状态。之后先用“不启动 AI”的测试通知验证真实 FCM，再验证后台唤醒完成后通知、默认隐私、点击解锁跳转、当前聊天不重复提醒及其他页面的轻提醒。

[架构与边界](architecture.md) · [测试细节](validation.md) · [独立 APK 核验](independent-verification.json) · [apksigner 原始公开验证输出](apksigner-verification.txt)

截图使用虚构测试资料：[小屋](screenshots/home.png)、[设置](screenshots/settings.png)。
