# Android Preview 第二阶段交付（2026-10-26）

## 结论与边界

已在独立分支 `codex/yanlan-android-preview-phase2` 实现客户端修复、原生文件操作、通知客户端、服务端通知 outbox 与固定签名构建检查。**尚不能交付可长期安装的固定签名 Preview，也尚未验证真实 FCM 投递**：仓库未配置固定签名及 Firebase。Debug 候选仅供虚构资料测试，不建议作为长期唯一资料存储。正式 PWA、后端、Worker、数据库、网络入口均未修改。

基线调查见 architecture.md。当前开发完整继承最新功能分支8757329，正式前后端仍为b196593、Yanlan自有Worker仍为fad92c6；不是从旧dev覆盖。查询正式健康接口成功只代表这次公共请求可达，不代表所有登录/模型业务已验收。

## 实现与提交

| 提交 | 内容 |
|---|---|
|089ee50|只读基线调查及分阶段架构|
|be1f3c6|miao固定API入口、本地资源、持久化队列与SSE握手修复、原生文件基础|
|6938725|0031三张通知表、鉴权设备注册/刷新/注销、唤醒完成事务outbox、有限退避、通知状态|
|07e4b2c|Firebase客户端、后台Token刷新、权限/渠道、前台抑制与点击鉴权路由、原生文件与通知纸页UI|
|329129e|固定Preview签名门槛、版本/历史证书检查、私有草稿交付、用户配置说明|
|570d8da / 3e22b12|FCM适配与迁移回退测试；禁用推送时不读取新表，兼容旧部署|
|ebb72c4 / 25cf914|恢复已完成的后台回复；同步后再解析通知跳转；云端不通时先在本机关闭通知，后续注销|

主要文件：apps/android-client/src/native.js、notifications.js、android/app/src/main/java/im/maomao/yanlan/{MainActivity,YanlanNativePlugin,NativeFiles,PushController,PushStore,PushPolicy,PushRegistrationWorker,YanlanMessagingService}.kt；src/android-push/；src/wakeup/{runner,routes}.ts；ui/diary/{live,wakeup}.js；drizzle/0031_android_push.sql；两条Android及后端回归工作流。

### 本地界面、聊天、文件

- APK打包真实连接版HTML及502份本地资源：小屋、聊天、伙伴、设置、Skill、轮换、唤醒、诊断、记忆场景、字体、Markdown/SVG/Spark。没有远程server.url，Android不依赖PWA SW启动。
- 修复保存队列一次失败后永久阻塞、输入保存延迟，以及原生SSE未确认HTTP就返回成功的问题。重连会核对当前已选聊天，即便回复已完成、无active Generation且元数据游标未变也能恢复；通知冷启动跳转等同步完成后再执行。SSE仍沿用服务端事件序号、恢复与幂等；网络不确定时不自动重复创建Generation。
- SQLite v2及既有Keystore密文兼容，未清库；后台锁定、系统解锁、账号切换隔离继续生效。通知注册凭据单独Keystore密钥供后台刷新使用，不赋予读取聊天能力。
- 保留既有界面，增加系统安全区域/键盘处理；返回优先关闭dialog、再返回页面、最后退到后台。真实厂商机手势/键盘仍待测。
- 文件选择、图片选择、系统相机、外部分享接收、加密保留原件、显式下载/保存/分享；失败保留待上传原件。相机临时结果可在解锁后恢复。关闭通知遇到网络失败时先在本机关闭，再在联网后注销云端登记，不会把未注销状态误显示为已完成。用户主动系统保存/分享会产生明文导出，需选择可信目标。
- 原生单文件上限20MiB，避免一次性加载压垮手机；上传有进度与超时，但**没有字节断点续传、没有完整后台传输服务**。下载限现有鉴权附件路径，拒绝任意远端URL。退出/进程被杀可能中断传输，保留本机原件后用户手动重试。
- 完整消息修订/记忆冲突的跨设备增量协议未在本轮重写；缓存只做读取，不会自动用旧副本覆盖服务端重要记忆。离线草稿不冒充发送成功。

### 通知链路与数据

`唤醒Generation完成 → 工具/消息已持久化 → 原唤醒事务提交sent及通知事件/设备outbox → 独立投递循环 → FCM accepted → 可选本机接收/展示/点击回执`。

普通聊天、沉默、失败/取消唤醒不创建成功通知；同轮多条回复合并一个事件。事件/设备唯一键、90秒领取租约、最多5次退避、1小时通知有效期；通知重试不再次运行AI。Token失效条件更新设备版本，避免错误注销已经轮换的新Token。

设备注册绑定登录用户及真实device_session；Token服务器加密、普通查询不返回。后台Token刷新用独立可撤销且受限的设备凭据，不能凭它调用聊天API；注销/过期/撤销后不再投递。测试通知不触发模型，带一分钟冷却。

默认仅“檐岚/有一条新的伙伴消息”；用户可选名称或短预览，才允许对应内容进入FCM。点击只携带不透明eventId，解锁和鉴权后查询归属并进入会话。前台同聊天不重复系统提醒、其他页面轻提示；后台按Android通知权限与渠道展示。退出时本机禁用、取消通知和刷新任务。FCM在途消息不能远程撤回，但本机关闭后拒绝展示旧设备事件。

Firebase Messaging 26.0.1与Admin SDK14.5.0采用**注册Token + HTTP v1**成对通道，manifest明确关闭FID-only V2。新版SDK将getToken/deleteToken标为deprecated，目前仍保留兼容路径；未混用新FID与旧发送格式。选择data-only便于注销保护、前台抑制和持久去重，代价是Android省电/强制停止等可能延迟或阻止后台投递，不能保证实时；真实GMS手机验收前不得声称可靠性已通过。消息权威始终为服务端数据库，下次连接恢复。

唤醒运行详情区分“消息已入库”“等待投递”“FCM已接受（本机显示未确认）”“本机已回报展示/打开”。展示回执仅说明本机曾调用通知API，不证明用户看见。FCM网络结果不确定时允许重复投递，客户端持久事件去重；不承诺端到端恰好一次。

## 迁移、权限与回退

0031只新增android_push_device_v1/android_notification_v1/android_push_outbox_v1及索引，不修改原聊天/记忆/Skill/Epoch。显式授予现有应用角色SELECT/INSERT/UPDATE，需在隔离库验证；本轮未在生产执行。默认ANDROID_PUSH_ENABLED=false，不启动发送循环，旧后端也可以继续承载普通Android聊天。

生产将来发布需另获批准、检查空闲并备份恢复验证。回退先关闭推送开关及客户端展示，停止投递后回到现有兼容代码；保留新增表与数据，不DROP列、不还原旧库覆盖新聊天。注册凭据密文及服务端SecretStore主密钥必须按既有安全规则保留。客户端禁止降级本地schema或卸载重装来“修复”；固定同证书、同包名且更大versionCode前向更新。系统Keystore丢失无法凭密文备份自动恢复，不会偷偷清空资料。

## 尚需用户配置

准确操作及Secret名称见 [user-configuration.md](user-configuration.md)。不要把JKS、密码、服务账号私钥或Token发到聊天。

1. 在可信电脑创建专用长期Preview签名并安全备份，配置受保护GitHub Environment android-preview。
2. Firebase项目注册im.maomao.yanlan.preview，提供对应客户端google-services.json到受保护Secret；Debug需另注册其包名。
3. 生产服务端凭据、0031迁移及后端发布另行授权，使用独立最小权限服务账号，禁止Owner/Editor。
4. 手动触发固定Preview工作流、版本号递增。工作流核验所有既有私有Preview报告中的证书与最高版本，拒绝临时证书；私有未发布draft保留APK及版本账本，不自动正式发布。Actions存储满时仍可从该私有draft下载，不删除其他项目产物。

## Android手机最简验收

1. Debug仅用虚构资料；正式长期内测应等待Preview签名。打开后应直接显示本地纸页，登录miao后查看既有聊天。API与Claude P各手动一轮，验证流式正文/思考、工具、用量、取消和返回恢复；这部分会产生真实用量，由用户主动执行。
2. 打开缓存过的虚构聊天、写草稿，断网退出再打开：小屋和已缓存聊天可读、草稿在；离线发送应明确未发送。恢复网络先核对云端，不重复生成。
3. 文件/图片/拍照/外部分享分别验证“已选择→上传→服务端确认”，不能仅凭上传成功认定模型支持。下载后断网保存/分享应可用。中断上传后原件仍在本机文件列表。
4. 固定Preview连续两个递增版本安装：用`adb install -r`或系统覆盖安装；前后核对虚构草稿、缓存文件和聊天。不得卸载。当前未做真机覆盖升级测试。本地新Debug证书与2026-10-19旧CI Debug证书不同，静态检查已明确拒绝其覆盖升级（见previous-debug-upgrade-check.json）；请保留旧安装。新Preview是独立包名，不会自动继承旧Debug数据，不能假称已完成跨渠道迁移。
5. Firebase与服务端就绪后，设置→主动消息通知，授权、开启、默认隐藏内容、点测试通知（不调用AI）。分别验证前台同聊天不弹、其他页面轻提示、锁屏/后台系统通知、点击后解锁进入对应聊天。
6. 用户主动触发已有唤醒计划，检查先回复成功入库再产生通知；沉默/失败不弹成功通知。比较运行记录“FCM接受”和手机真正显示，勿混淆。
7. 注销、撤销设备或关闭开关后不再展示；Token更新、杀进程重启、断网后恢复以及不同账号均需真实手机验证。

## 官方依据

- [Firebase Android接收消息](https://firebase.google.com/docs/cloud-messaging/android/receive-messages)：后台限制及消息类型行为。
- [Firebase Android SDK接口](https://firebase.google.com/docs/reference/android/com/google/firebase/messaging/FirebaseMessaging)：Token/FID接口差异。
- [Firebase Admin发送](https://firebase.google.com/docs/cloud-messaging/send/admin-sdk)：服务端官方发送方式。
- [管理注册Token](https://firebase.google.com/docs/cloud-messaging/manage-tokens)：Token刷新与无效Token清理。
- [Android通知权限](https://developer.android.com/develop/ui/views/notifications/notification-permission)、[签名](https://developer.android.com/studio/publish/app-signing)：系统权限及持续升级身份。

测试命令、结果及构建校验值补充于本目录 validation.md / android-build-report.json。没有真实模型自动调用、没有真机/模拟器安装成功声明（当前环境无/dev/kvm）。

当前候选下载：[Debug 3 私有草稿（需GitHub仓库权限）](https://github.com/maocomet/yanlan/releases)。在发布列表打开“檐岚 Android 第二阶段 Debug 3（非长期 Preview）”草稿的Assets。包名im.maomao.yanlan.debug、versionCode=3，构建提交25cf914，SHA256及公开证书指纹见android-build-report.json。**不是固定签名Preview，不建议用它作为长期唯一客户端**。已有不同签名Debug安装应保留，先不要覆盖或卸载。
