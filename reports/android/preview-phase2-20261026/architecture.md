# Android Preview 第二阶段：执行架构与审计

## 只读基线

2026-10-26，已 fetch 所有远程分支并核对关系：最新 `codex/yanlan-wakeup-isolation-subscription-quota` / `8757329` 完整包含 Android 第一阶段，原 Android 分支无独有未合入提交（0/163），release/yanlan-v0.3 亦为其祖先（0/79）。从该完整基线建立 `codex/yanlan-android-preview-phase2`。原有两份未跟踪域名报告保持原样。没有修改参考仓库。

正式前后端实际运行 b196593，Yanlan 自有 Worker fad92c6，均 active，正式库为既有31迁移；本轮仅只读核对版本/迁移数，不读取用户聊天、记忆或凭据。没有部署或生产迁移授权。

Android 第一阶段为 Capacitor8.5.3 + Kotlin + SQLite v2 + Keystore AES-GCM。复用服务端合成的真实 HTML，APK不配置server.url，不注册PWA SW；不是独立重写聊天。后续已把 Skill/rotation/wakeup/settings 资源纳入打包清单。现存固定API仍指向旧 yanlan 域名，应改到实际正式 miao 入口（不修改DNS）。

现有问题：JS持久化队列一次失败可能阻塞后续写；后台250ms防抖可能丢最后输入；原生SSE在确认HTTP状态之前伪返回200；没有完整文件下载/分享与FCM；5分钟解锁及后台锁定需保留明确隐私语义。离线副本与服务端记忆冲突不能自动覆盖。真正的完整消息修订增量协议仍不完整，不能借本阶段宣称完成多设备合并。

GitHub当前没有Repository Secrets，Environment列表为空；android-preview Secrets/Variables查询404。没有固定签名或Firebase配置，禁止生成临时代替的Preview证书。既有本地Java21/SDK36/Gradle缓存可复用，Debug证书只用于明确的Debug候选，不冒充长期Preview。

## 分阶段实施

1. 修复Android网络/本地资源/恢复与原生生命周期，保留真实聊天状态机和幂等语义；完善显式文件保存/分享/接收，仍不声称字节续传。执行JS、SQLite、JVM、Lint和Debug构建。
2. 完善固定Preview身份、Secrets验证、构建证书/版本报告、上一APK覆盖身份检查与配额不足的私有草稿交付。私钥由用户可信机器创建与保管；本轮不创建/上传长期私钥。
3. 新增持久化推送设备/通知事件/设备投递outbox，复用现有设备会话鉴权与SecretStore。仅在WakeupRunner确认Generation完成、工具完成、回复入库并正式标为sent的同一事务中创建事件/投递，普通回复/沉默/失败不推送；通知失败不重新执行模型。全新0031增量迁移，旧表不改，显式应用角色授权。
4. 原生Firebase SDK、Android权限/渠道、Token更新与注销、前台抑制、通知点击只带不透明eventId，鉴权后解析到真实会话；纸页设置入口与唤醒记录的“FCM接受/手机显示”状态分开。
5. 隔离PostgreSQL+模拟FCM/Provider、真实Chromium、Gradle与构建验证。没有Firebase项目/固定签名/真机，真实推送和长期覆盖升级必须列为未验收，不部署生产后端。

## 推送边界

发送端采用官方 Firebase Admin SDK 的HTTPv1通道，服务账号/ADC仅在服务端；设备Token加密保存，普通DTO和诊断不返回Token。注册绑定当前真实device_session和用户，撤销/过期/退出后的后续发送须拒绝。FCM载荷默认不含聊天正文、思考、记忆、提示词、凭据或跳转URL；隐私模式隐藏/名称/短预览由用户主动选择，默认隐藏。

采用Android标准FirebaseMessagingService数据事件，接收后本地判断前台/对应会话、是否注销及去重，再显示系统通知或应用内提示。Android后台策略可能延迟data-only消息，不保证即时送达；消息权威与恢复始终由服务端同步提供。已被FCM接受的在途消息不能远程撤回；退出时本地关闭展示并注销Token，防止旧账号内容继续显示。

Outbox使用冻结Token版本、事件/设备唯一键、有限退避、租约和领取CAS。FCM没有可保证端到端恰好一次的发送幂等键；响应丢失后可能重复投递，设备按事件ID持久去重。FCM accepted != 手机已显示，接收/显示回执单独记录。无配置时不发任何网络请求，不积压过期私人提醒。

## 迁移与回滚

服务端0031仅新增三表和受限索引/应用角色授权；先在隔离库执行升级、再执行、应用角色读写与禁用推送/旧代码兼容验证。降级优先关闭推送worker与注册入口，保留outbox/设备记录，不恢复旧数据库覆盖用户新数据；不删除旧聊天/记忆/Skill/Session。

本地如需v3仅新增安全的文件/通知状态，保留v1/v2密文与nonce/AAD。Keystore失效或不兼容版本明确拒绝，不清库。缓存清理不删除未上传文件或云端原件。

官方依据：Firebase Android receive-messages/get-started、HTTPv1发送、manage-tokens；Android edge-to-edge/通知权限；版本与实物API以实际依赖编译核对。详情统一保留在最终验收报告。
