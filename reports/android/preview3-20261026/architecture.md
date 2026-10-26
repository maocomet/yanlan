# Preview 3 联合更新：架构与发布边界

## 基线

开发从 Android 第二阶段 `284de36d42617c9718b9fd25b2adc01b56cedb9c` 建立独立 `codex/yanlan-preview3-joint-update`，完整继承当时正式功能；未从旧 dev 取业务代码。只读核对正式前后端为 `b1965937b2e9018d2ec13d5ff344f4a6ef4f2400`，自有 Worker 为 `fad92c6b5cdd8cb12b9475e5c8864cb7a50d8c24`。本轮不改变这些部署。

Preview 2：Actions `40320372946`，applicationId `im.maomao.yanlan.preview`，versionCode 2，versionName `0.4.0-preview.2`。固定证书 SHA-256 `0a6ffd7163653d92ec3546f2761ae105e992f6944bbdadd761b6b59342387852`。继续使用同一环境的 JKS，不导出私钥。Environment 仍只允许 `codex/yanlan-android-preview-phase2`；最终经检查以快进方式将完整候选同步到该分支用于签名，不扩大授权分支，不修改 dev 业务。

## 共用前端

真实连接入口由 `ui/diary/serve.mjs` 组合 `prototypes/diary-v1/app.js` 渲染器及 `ui/diary/live.js` 数据适配器。Android bundler 打包这份入口和全部本地资源，仍无远程 `server.url`。不是重新开发第二套界面。

- `status.js` 统一临时提示、导航加载、锁定操作；小屋云端符号根据真实请求/同步结果更新，网络 online 事件不是成功依据。
- 资料头像直接复用已有选择器；设备、本机文件、通知统一入口；应用信息使用已有纸页折叠结构。未实现 APK 在线升级明确说明并禁用按钮。
- 普通前台解锁页面可截图；锁定、后台预览、敏感输入及用户主动禁止截图时仍使用 FLAG_SECURE。偏好与加密聊天分开保存，不改变 Keystore 或系统解锁。

## Claude P 额度

保留既有经过后端登录鉴权的额度接口、10 分钟单飞刷新、退避和过期缓存。新增可选 `CC_QUOTA_AUTH_FILE`，只读取运维预先配置的私有 OAuth 文件，验证文件/目录权限、符号链接、大小、有效期及 `user:profile` scope。此文件授权与聊天 OAuth 独立，不改变 CLI 环境或正常聊天授权；不可用时拒绝回退到聊天凭据。授权到期需要重新授权，未实现偷偷刷新凭据。

来源仍为已验证兼容端点 `/api/oauth/usage`，非向模型发送 `/usage`。这不是稳定公开配额 API，不保证上游长期提供。UI 标明“已用”，支持五小时、每周及上游实际返回的 Opus/Sonnet 周限额、重置及观察时间；没有字段就不显示，不按模型名称推造 5.5 限额。

本轮不更新正式 Worker、不挂载生产额度凭据；因此候选 UI 在现有后端上可能仍显示“额度服务尚未启用”。将代码接上正式真实额度属于待单独批准的后续部署。

## 消息事件、已读与 FCM

复用 0031 设备、通知事件、outbox，新增兼容增量迁移 0032：每个账号/Conversation 的单调 read_seq，通知事件关联最后输出序号，Generation 唯一事件索引。项目现有单用户边界由 ManagedMemoryService.authorizeUser 沿用；不是臆造多租户会话所有权。

正常 Generation 的输出与终态事务内创建事件/outbox，不在推送时重新生成；维护任务、失败、取消和没有可见回复不创建成功事件。唤醒仍在 status=sent 的原事务内入队，沉默无通知。已有历史不回填通知。

前端只有在可见、解锁、无活动生成且实际回复末尾进入视口后才提交已读；不是按“处于前台”批量标记。持久化游标跨设备同步、单调前进；发送前重新检查已读、设备、会话撤销和消息有效性。稍作延迟让当前聊天的实际已读回执赶上。网络失败或回执未到时仍可能收到提醒，不承诺绝对无重复。

Android 保存加密的 ID/已读序号和通知去重账本；确认已读后抑制延迟通知，其余前台走应用内提示、后台走系统通知。FCM 默认不含私人正文；选择名称/短预览才允许相应内容。点击仍经本地解锁、后端鉴权及 event lookup 跳转。PWA 只提供应用内提醒，无 Web Push。

FCM 使用现有官方 Admin SDK HTTP v1 与注册 Token 通路；Android 26.x 的兼容开关保留，不擅自转为 FID V2。data-only 在省电/断网/系统限制时可能延迟，强制停止应用后不能保证收到；云端消息才是权威。参见 [接收消息](https://firebase.google.com/docs/cloud-messaging/android/receive-messages)、[Token 管理](https://firebase.google.com/docs/cloud-messaging/manage-tokens)、[FLAG_SECURE](https://developer.android.com/security/fraud-prevention/activities)。

## 尚未授权的生产变更与回退

没有生产迁移、服务重启、代理变更或推送启用。本轮仅固定签名 Preview Draft 构建；Firebase 客户端配置只在私有 CI 注入，服务端私钥不进入 APK 或 Android Secrets。

后续审批清单：正式前端发布；后端 0031/0032 增量迁移与权限；新后端及自有 Worker；独立额度授权文件配置；最小权限 Firebase 服务端凭据与 ANDROID_PUSH_ENABLED。须先检查空闲、备份数据库/附件/Skill/Session 配置，实际恢复到隔离库并验证，再短窗口部署。

代码回退：关闭推送后回到当前正式兼容构建，保留新增表列及所有新数据，不执行 down/drop、不用旧数据库覆盖新聊天。0032 回退至 0031 客户端/服务时保持推送关闭，因 source='generation' 为新增语义。SQLite 结构本轮未改变，Preview 3 使用原别名、数据库和包名，真机覆盖升级仍需用户验证。
