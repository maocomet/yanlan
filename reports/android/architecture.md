# Yanlan Android 分阶段架构与实施记录

## 基线与真实现状（2026-10-19）

只读 `git ls-remote --symref origin HEAD refs/heads/*` 确认最新继承分支为 codex/yanlan-button-network-audit / 6f6cad9；dev 仍为 v0.1，落后255提交。独立功能分支 codex/yanlan-android-local-first。原有两份未跟踪运维报告保留。线上前端5450444、后端565873e；本工作不部署、不迁移生产数据库、不改域名或正式运行单元。

真实 UI 是 prototypes/diary-v1 渲染器 + ui/diary/live.js 数据绑定，不能只打包静态原型。ui/diary/serve.mjs 动态合成 HTML、共享 Markdown/LaTeX/字体/Spark 与记忆组件；PWA SW 为 network-only，现有 sessionStorage 草稿及发送身份不耐进程回收。启动先等待登录、七项资源请求及上次聊天，Cloudflare 故障阻止进入小屋。网页保留原行为。

服务端 /sync/bootstrap 和 /sync/changes?since 已有 watermark、tombstone、偏好 CAS；不是完整消息/记忆副本协议。Generation stream/events、Last-Event-ID、冻结快照及单 active Generation 需原样保留。现有 /sync 不覆盖所有记忆修订、消息选择版本与关系事件，因此不能声称全量离线同步已经完成，不能直接用快照覆盖重要记忆。

## 目标边界

Capacitor 8 本地 HTTPS localhost 页面，APK直接包含原有完整UI静态资源；不配置 server.url。Kotlin Plugin 仅允许固定 https://yanlan.maomao.im/api/v1/，默认验证TLS、拒绝重定向，不接受任意主机、Cookie或Authorization注入。网络 Cookie 只在原生加密存储，JS 不见正文；原生非浏览器请求不携带 Origin，沿用服务端已有非浏览器客户端规则，不关闭 CSRF、不放宽 CORS。SSE 通过原生流桥接，保留既有事件处理器。

本地 SQLite 使用版本迁移及事务，所有私有记录、草稿、操作正文、会话凭证使用 Android Keystore AES-GCM 加密，随机nonce及记录键AAD；系统锁屏授权后才能打开。禁止Android备份携带不可恢复的Keystore密文，明确不提供无密钥解密承诺。长期记录和待核对发送操作不归入可清理媒体缓存。离线资料不证明云端会话仍有效；401不自动清除唯一草稿，网络失败不重发计费操作。登出锁定本地副本，凭证清除，离线数据需重新验证账号/系统身份。换账号不得复用旧账号副本。

本地状态先显示，联网核对会话后在后台刷新；后续增量以既有watermark提交事务推进。发送前先持久化原幂等键及待处理记录，未知结果只标记待核对；WorkManager只允许GET同步，不执行消息/Generation重试。记忆冲突保存双版本，不做自动合并、覆盖或删除；仅用户明确选择后通过现有CAS接口写回。原生私有文件加密，SAF导出/分享必须显式操作，不使用公共可写路径。

## 身份与渠道

正式预留 im.maomao.yanlan；长期内测 im.maomao.yanlan.preview；普通调试 im.maomao.yanlan.debug，显示名明确区分。初版minSdk26、compile/target36、versionName0.4.0、versionCode1；版本递增由发布流水线校验。不借用RikkaHub签名，不提交密钥。当前只允许普通Debug或未签名候选产物；长期内测必须导入固定测试证书及指纹，缺失则失败。正式签名首次生成/导入需用户另行授权，用户保管离线主副本，CI仅使用专用加密Secrets，临时文件在任务结束清除。不能卸载重装冒充覆盖升级。

## 依赖里程碑与门槛

1. 本地完整静态资源、Kotlin桥接、独立身份、可构建Debug APK及资源完整性/离线启动测试。
2. Keystore+SQLite、离线资料与草稿、持久化发送身份、只读增量同步/冲突保护；迁移测试、进程回收与跨账号隔离。
3. 原生SAF文件选择/私有存储/加密缓存/显式导出与进度。现有上传不是分块续传协议，只能持久化文件和明确重新上传；不得伪造字节级续传。
4. FCM需用户Firebase项目配置、设备Token后端注册/撤销与通知outbox数据库迁移，隔离环境先验证。无凭证不能宣称投递通过。WorkManager与通知均不能后台自动发起计费生成。
5. 主动消息默认关闭，需隔离调度器、预算预留、去重触发、持久化后推送。Claude P并发/恢复及用户明确付费授权前不启用生产调度。
6. UsageStats默认关闭，系统单独授权，输出系统确实提供的累计时长，不冒充亮屏时间，不自动上传。MediaProjection需每次系统授权、前台服务及通知、投影回调释放；先提供可测的用户触发最小模块，再集成模型受控工具，禁止无障碍控制。

## 验证与回滚原则

虚构数据/本地隔离服务验证；不读私人记忆、不调用付费模型。各阶段独立提交，保留浏览器/PWA入口。原生数据库升级不删除表或回退覆盖未同步数据；不兼容旧版APK应拒绝降级而非清库。APK签名、证书指纹、SHA256、构建提交、versionCode输出为产物；Debug不得当作固定签名测试渠道发布。真机/模拟器/静态检查/服务器测试分别报告。没有Firebase、长期签名或真机不伪造通过。

官方依据：
- https://capacitorjs.com/docs/updating/8-0
- https://developer.android.com/privacy-and-security/keystore
- https://developer.android.com/develop/background-work/background-tasks/persistent-work
- https://developer.android.com/media/grow/media-projection
- https://firebase.google.com/docs/cloud-messaging/android/receive
