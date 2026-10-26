# 第二阶段验证记录

所有数据库来自本轮专用Unix Socket PostgreSQL测试集群，使用虚构用户、记忆、文件、模型/FCM返回值。没有连接生产数据库进行测试，没有真实收费模型请求。

## 本地已验证

| 检查 | 实际结果 |
|---|---|
|npm run lint / typecheck / build / build:scripts|通过；最终新增测试后再次lint/typecheck通过|
|Android npm test|Node8项、Python4项通过；包括真实SQLite迁移/事务回滚、资源清单、权限路径、升级身份检查|
|Gradle testDevelopmentDebugUnitTest|14项通过（含模板示例1项）；密码封套/网络策略/取消/通知策略|
|Gradle assembleDevelopmentDebug / lintDevelopmentDebug|成功；最终源码候选构建1m49s；SDK存在deprecated Token与锁屏API编译警告，无Lint错误|
|大组后端回归，--retry 0|35文件/491用例：初次490通过，1项旧断言错误（迁移总数仍写31）；修为32后单独升级/只读回退/再次升级用例通过。未削弱数据保留断言|
|官方FCM适配层mock专项|6项通过（另含禁用功能对旧schema的兼容），覆盖：不配置不初始化、不发网络、真实HTTP-v1形状及安全错误映射|
|新增推送隔离数据库测试|6项在35项wakeup DB用例中通过；事后入库/单轮去重、沉默失败不推送、通知重试不重跑AI、注销/Token刷新/隐私、上限与冷却|
|完整迁移验证|32迁移；空库、0010/v0.1/0012升级、二次执行幂等、哨兵保留全部通过；隔离真实yanlan-v03角色SELECT/INSERT/UPDATE权限通过|
|真实Chromium + 原生桥mock|本地离线冷启动、已缓存消息/伙伴/草稿、无远端资源/写请求；持久化队列失败恢复；SSE HTTP拒绝/握手/数据/终态；元数据未变且Generation已完成时仍恢复真实聊天；通知权限拒绝、缺Firebase、前台抑制、鉴权定位、锁定不丢跳转事件均通过|
|Web兼容浏览器回归|ui/diary/browser.test.mjs与splash-browser.test.mjs通过，含320/390/768/1280屏宽、聊天/SSE恢复、工具/附件、回忆互斥、设置/开屏；开屏25项|
|诊断与缓存Node测试|15项通过，不记录推送Token/正文到诊断|
|真实APK校验|apksigner verify通过；applicationId/版本/证书/文件SHA见android-build-report.json。私有草稿重新下载后APK SHA匹配|
|旧Debug升级静态检查|明确不兼容：旧CI临时证书与本地新Debug证书不同。已拒绝覆盖升级，不要求卸载；详见previous-debug-upgrade-check.json|

关键命令：

```sh
npm run lint && npm run typecheck && npm run build && npm run build:scripts
npx vitest run tests/android-push.test.ts tests/wakeup.db.test.ts tests/wakeup-cc.db.test.ts --retry 0
# 在专用隔离数据库环境中执行：
node dist/scripts/verify-migrations.js
node tests/wakeup-permissions.mjs
cd apps/android-client
npm run sync && npm test
cd android
./gradlew :app:testDevelopmentDebugUnitTest :app:assembleDevelopmentDebug :app:lintDevelopmentDebug --no-daemon --max-workers=2
# 回到仓库根目录，已配置Playwright Chromium：
node apps/android-client/test/offline-browser.mjs
node apps/android-client/test/notifications-browser.mjs
node ui/diary/browser.test.mjs
node ui/diary/splash-browser.test.mjs
```

## GitHub及下载

- 最终APK源码：25cf9140e1b97873cb7e14d0324f1cd4973a650d，versionCode3；本地2→3静态升级检查通过（同包名/证书、递增版本），不代表真机资料保留已验证。较早329129e候选保留作历史。
- [Android CI 40275435963](https://github.com/maocomet/yanlan/actions/runs/40275435963)：编译/JVM/Lint/校验成功；Actions产物配额已满，私有草稿备用交付被集成Token以HTTP403拒绝，故作业整体失败。没有更改仓库权限或清理其他项目产物。
- 已使用当前维护会话授权上传**本地通过验证的最终提交Debug 3包**到[私有未发布草稿](https://github.com/maocomet/yanlan/releases)，不是声称自动交付成功。下载需你的GitHub仓库权限。CI编译的临时证书与本地上传证书不应混为一谈，下载以附带JSON为准。
- [首轮后端CI](https://github.com/maocomet/yanlan/actions/runs/40275435808)：623通过、1个旧迁移数量断言失败；已修正。
- [修正后的后端CI](https://github.com/maocomet/yanlan/actions/runs/40275902063)：已全部通过：53测试文件/629用例，迁移、权限及全部浏览器步骤均通过。
- 固定Preview工作流尚未触发；缺少签名Secrets/Firebase配置。Actions自动draft交付仍需仓库负责人核查集成Token权限；配额/权限问题未通过增加PAT或扩大现有权限绕过。

## 尚未验证

没有真机/模拟器安装（环境无/dev/kvm）；没有固定签名Preview构建；没有实际覆盖升级保留资料；没有真实Firebase Token注册/接收、后台/锁屏投递和厂商省电测试；没有真实普通API/Claude P聊天调用。不能把模拟Provider/FCM测试当作这些验收已通过。

正式服务未部署、生产迁移未执行，原PWA/正式后端/Worker及其他进程保持原样。生产公网healthz本轮只读请求成功，不代表手机网络或登录业务全部健康。

追加：3e22b12上的[后端回归CI](https://github.com/maocomet/yanlan/actions/runs/40276713016)与[Android CI](https://github.com/maocomet/yanlan/actions/runs/40276713024)均成功；包含新的已完成回复恢复、旧schema禁用兼容测试。最终25cf914又修复离线关闭通知的状态显示，Gradle/JVM/Lint、两个原生桥浏览器测试本地再验证成功；[最终后端CI](https://github.com/maocomet/yanlan/actions/runs/40287095026)及[最终Android CI](https://github.com/maocomet/yanlan/actions/runs/40287095027)均已成功；最终后端53文件/630项测试、数据库迁移、权限及全部浏览器回归步骤通过。

固定Preview无签名配置时的Gradle dry-run按预期拒绝，提示Fixed preview signing is not provisioned，没有生成替代证书。
