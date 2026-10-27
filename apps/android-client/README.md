> 当前维护说明（2026-10-27）：当前已有固定签名 Preview 3（versionCode=3），用户已确认覆盖升级、资料保留、截图及通知测试通过。下面的早期阶段说明保留为工程背景；Firebase/签名不再处于全部未配置状态。当前生产与测试边界见 [根 README](../../README.md) 和 [Preview 3 记录](../../reports/android/preview3-20261026/delivery.md)。本次只验证 Debug，不更换 Preview 证书。

# Android 本地优先候选版

本目录复用真实网页版渲染器和业务绑定，Capacitor加载APK内部资源，无远程server.url。不是Android全功能完成声明。架构与阶段边界见 ../../reports/android/architecture.md。

构建需要Python3、Node22+、Java21、AndroidSDK36、build-tools35。不需要生产密钥。

```
cd apps/android-client
npm ci --ignore-scripts
npm run sync
npm test
cd android
./gradlew :app:testDevelopmentDebugUnitTest :app:assembleDevelopmentDebug :app:lintDevelopmentDebug --no-daemon --max-workers=2
```

输出 app/build/outputs/apk/development/debug/app-development-debug.apk，包名 im.maomao.yanlan.debug。**普通Debug，不是长期测试渠道**。本地普通Debug证书仅当前工具目录稳定，CI临时Debug证书不能保证连续覆盖，不给长期使用作承诺。长期使用应等固定preview证书配置完成后安装preview包，两者包名不同，不需要卸载PWA或RikkaHub。

固定preview包名 im.maomao.yanlan.preview，正式预留im.maomao.yanlan，v0.4.0/min26/target36。首次配置应由用户在可信本地机器创建专用测试签名，离线备份；绝不借用其他应用。GitHub环境android-preview存放ANDROID_TEST_KEYSTORE_BASE64/STORE_PASSWORD/KEY_ALIAS/KEY_PASSWORD/CERT_SHA256对应Secrets和ANDROID_TEST_LAST_VERSION_CODE变量。流水线在缺失固定身份或版本号不递增时拒绝构建，不生成临时替代证书。正式私钥创建/导入/上传必须另行取得用户明确授权；本阶段未执行。受保护Environment建议启用人工审核。preview验收后由发布负责人更新LAST_VERSION_CODE；流水线不自动正式发布。

本地SQLite schema v1→v2只新增操作日志/记忆版本表，不删除草稿。已确认新schema不可直接降级旧APK，应保留数据等待新版，不能卸载重装作为回滚。私有记录用AndroidKeystore AES-GCM加密；系统锁屏解锁，退到后台锁定。密钥失效时不会自动清库，需用户导出/恢复评估。禁用Android自动备份：密文备份没有原设备Keystore无法恢复。显式SAF导出为明文，必须用户主动选择可信位置，导出不含设备Cookie。

当前已保存的渲染状态/会话、草稿和发送身份优先本地读取。联网仅核对会话、增量同步已支持的资源；消息/重要记忆的全量修订增量协议仍需补全。原生待处理发送只供核对，不在后台重放计费请求。文件选择后保留加密原件，上传成功不等于模型可理解；当前上传接口不支持字节续传，不能宣称断点续传已完成。

测试清理媒体缓存只操作cache/media，不动数据库、待上传文件或云端。第二阶段已加入原生文件列表、显式下载/保存/分享、系统分享接收、图片选择及相机入口；不宣称字节续传或可在系统强杀后继续上传。FCM注册、后台Token刷新、通知策略及服务端outbox已实现，尚待用户提供Firebase配置后真机验证。主动调度复用后端已有唤醒；MediaProjection不在本轮范围。UsageStats接口需系统单独授权，不自动启用或上传。

第二阶段配置及验收见 [用户配置](../../reports/android/preview-phase2-20261026/user-configuration.md) 与本轮交付报告。当前联网入口固定为 `https://miao.maomao.im`，不会接受通知载荷中的任意URL。
