# Android 现状、构建与签名收尾

## 实际架构与身份

工程 `apps/android-client`。Capacitor 8.5.3 + Kotlin 原生插件 + OkHttp + SQLite + Android 私有文件存储，复用现有 HTML/CSS/JS 手绘 UI；不是 Compose 重写，也不是直接加载远端网页的简单套壳。`capacitor.config.json` 没有 server.url，界面、字体、Markdown/LaTeX、SVG、Spark 等从 APK 本地资源启动。后端通信经受限 Kotlin 桥接，固定 HTTPS/TLS 校验，不放开全局 CORS/CSRF。

现有身份未修改：namespace/production applicationId `im.maomao.yanlan`；development `im.maomao.yanlan.debug`；既有 preview `im.maomao.yanlan.preview`。versionName 0.4.0，普通 development versionCode 1；minSdk26、compile/target36、JDK21。预览与正式渠道不是同一包，不能把并行安装说成覆盖更新。

当前 Debug 网络策略仍固定原域名，**不会因为新增网页入口自动切换**。本轮只通过原生观测接口读取实际配置用于诊断显示，没有擅自更改 APK 服务地址。后续移动端验收应单独处理新主入口和认证/连接恢复。

## 功能完成度

| 能力 | 已有实现 | 验证边界/待办 |
|---|---|---|
| 本地静态 UI | 真实联网前端的全部必要资源打包，无远程前端 URL | 资源引用测试、浏览器原生桥 Mock离线冷启动通过；真机冷启动/键盘/返回/生命周期待验 |
| SQLite/私有数据 | 版本迁移、按记录 AES-GCM、AndroidKeyStore、系统锁屏解锁；非SQLCipher整库加密 | JVM验证nonce/AAD/篡改；真实KeyStore、进程恢复、升级保留资料未验 |
| 离线聊天/伙伴/草稿 | 已同步副本按需读本地，恢复草稿及待核对发送 | 浏览器Mock通过；不是完整全历史下载/完整多设备冲突系统 |
| 同步/SSE/恢复 | 复用既有游标、Generation、幂等、Last-Event-ID；未知写入结果不自动重发付费生成 | 后端/浏览器Mock回归通过；原生真实断网、杀进程和设备撤销待验 |
| 文件 | 系统文件选择、受限上传、私有加密暂存、进度与部分图片缓存 | 非完整上传/下载任务系统；WorkManager仅依赖，未实现可靠后台/分块续传/完整分享进出 |
| 本地存储管理 | 占用、仅清媒体缓存、待核对记录查看、主动导出 | 完整/按需策略与可验证导入恢复未完成；不应存放唯一私人资料后依赖未验恢复 |
| 诊断中心 | 本轮本地加密诊断记录、真实原生入口元数据、用户主动系统文档导出、打包资源 | Kotlin构建/JVM/Lint与浏览器Mock通过；Android SAF导出/拒绝授权/后台返回待真机验收 |
| FCM/本地通知 | 未完成 | 未配置Firebase文件/Token注册与推送链路；不能声称已有通知 |
| 主动消息 | 未实现 | 默认关闭的调度/预算/持久化后推送仍待建设，本轮未触发模型 |
| UsageStats | 有权限检查和真实前台累计时长接口 | 无完整设置体验/真机测试，不等于真实亮屏时长，不默认传给模型 |
| MediaProjection | 尚未实现 | 系统授权、前台服务、暂停/结束、按需截图与预算仍待开发；没有私下后台截图或无障碍控制 |

签名密钥与每台设备的 AndroidKeyStore 数据加密密钥不同。包名/卸载会影响应用私有存储和密钥访问；本轮不卸载、迁移私人资料或操作用户手机。

## APK 与官方校验结果

原始 GitHub Debug 候选：草稿 Release 中的 `app-development-debug.apk`，来源提交 `37265eadd966089d73812e64aedf93100afff17d`。本轮 `apksigner verify --print-certs` 与 `aapt dump badging` 重新核验，且本地 SHA-256 与 GitHub asset digest 相同：

- APK SHA-256：`241b63328c9ff696262d70d7f412e0d09547798ceda2f51699e50d6741203211`
- 证书 SHA-256：`cdb6ab83c2f3f3335834685a5d05b5667bbfe51e98f1714d16850ce19ad4b938`
- 包名 `im.maomao.yanlan.debug`，versionCode1，versionName0.4.0。
- [原CI成功记录](https://github.com/maocomet/yanlan/actions/runs/39201931835)；[私有草稿入口](https://github.com/maocomet/yanlan/releases/tag/untagged-186f9c46ac27f87b7d02)。草稿不是正式发布。

本轮从源代码再次构建了包含诊断资源的本地 Debug APK，**没有上传或替换草稿**：

- 嵌入提交 `a08441910e619690206086502cc66992b6232145`（后续仅文档提交不改变该 APK）。
- APK SHA-256：`d3c88b0721a0258dfa7ce6869a14a6ad0326040d15e777084003b5e1a9a5027f`
- 证书 SHA-256：`19e18bb1790cfedd9483adf30768e8e9f9dcedbc0b4a3fc669c71407cbd06572`
- 包名/版本同普通 Debug。证书与原CI候选**不同**，不能作为后者的正常覆盖升级。没有实际设备安装失败测试，也没有伪造“覆盖升级已通过”。

本轮只确认本机构建工具原有的临时 Debug keystore 元数据；Git跟踪中没有keystore/jks。未发现已配置的固定preview签名Secrets或对应受保护环境，未创建/导入/替换正式或固定测试私钥。本地 Debug 密钥和 CI Debug 身份不能混为一谈，普通临时 Debug 不应升级成长期发布渠道。原CI匹配私钥是否还存在于用户另行保管处未确认，本轮授权工作区没有找到对应材料；APK与公开证书不能替代签名私钥。

Android更新依赖签名身份连续性，私钥需要安全保管；Debug证书本身不适合正式发布。[Android官方签名说明](https://developer.android.com/studio/publish/app-signing)

## 本轮构建与测试

```sh
npm ci --prefix apps/android-client
npm run sync --prefix apps/android-client
npm test --prefix apps/android-client
cd apps/android-client/android
./gradlew :app:assembleDevelopmentDebug :app:testDevelopmentDebugUnitTest :app:lintDevelopmentDebug --no-daemon --max-workers=2
```

本机使用隔离 JDK/SDK/Gradle目录；构建通过。Node8项与Python2项通过；JVM有10项实际安全/网络/取消测试及1项模板测试，全部通过；Android Lint 0 Error、19 Warning，未为通过测试删除重要校验。SDK analytics尝试写用户配置目录的警告没有靠修改系统目录权限“修复”。原生离线浏览器Mock通过，不能替代模拟器或真实手机。本轮没有运行真机/模拟器、没有覆盖升级、没有付费模型调用。

## 固定签名与持续发布方案（待明确批准）

1. 不修改现有 applicationId，不复用 RikkaHub/其他应用签名。先保留原 Debug 安装及其本地资料；未来沿用已经预留的独立preview身份并行验证，不能以卸载原包作为正常升级方案。
2. 用户在可信个人设备创建长期preview私钥，主副本自行保管并离线加密备份；正式签名另行明确批准、独立保管。不得在聊天发私钥/密码，不放普通VPS或Git。
3. 用户批准后，才将preview材料配置到受保护 GitHub Environment/Secrets；仅显式手动构建使用，在Runner临时目录以严格权限解码并清理。输出只含证书指纹、包名、版本、提交与APK摘要。
4. 现有 `android-preview.yml` 只是工作流代码，尚未成功运行。其版本递增检查依赖保护变量的正确维护，尚未建立完整自动版本台账；不能声称升级保障已完成。需先验证工作流可注册/触发、签名指纹固定、版本记录和两次构建后的覆盖安装。
5. preview连续两个版本使用同一证书、单调递增versionCode，在手机验证 `n→n+1` 数据/KeyStore/草稿/附件保留与回退条件，才进入长期测试。涉及原Debug唯一未同步资料的导出/导入，须独立验证并取得授权；不能假定不同包之间能直接读取私有数据库。
6. 只提供私有候选与人工验收；不自动正式Release。回退通常是发布修复后的更高版本，不能假定Android允许随意降级数据库或versionCode。

## 下一轮验收清单

- 初次安装、拒绝/授予锁屏授权、离线冷启动、字体/安全区/系统返回/键盘、前后台与进程杀死。
- 缓存聊天/伙伴/头像读取、唯一未发送草稿保存、版本迁移失败不清库、缓存清理不影响重要数据。
- 同一preview签名覆盖升级两次，校验证书/包名/版本、加密资料和草稿保持；不卸载验证。
- 联网同步、设备撤销/过期、不同账户隔离、消息提交/生成/SSE中断及恢复、不重复扣费请求；先使用Mock。
- 文件选择/上传失败/权限撤销/后台恢复/系统分享，区别上传完成与模型理解能力。
- 诊断持久化、SAF系统导出、拒绝/取消导出、导出隐私、清理边界与解锁生命周期。
- 完成基础手机验收后，再按依赖继续完整同步/冲突/后台文件任务、FCM、主动消息，最后UsageStats/屏幕共享。当前不应直接扩展到主动付费模型或其他App控制。
