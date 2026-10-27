# 额度与 FCM 最终上线准备（2026-10-27，未部署）

本记录补充并更新 acceptance.md 和 readiness.json。候选业务/测试快照 a1910ded1998bdc5b8f218711bbdbefeb87f5f76；完整 CI 40417958386 成功（168 文件、1665 测试）。本轮只读检查及隔离演练，未启用任何生产凭据、发送真实通知、修改生产数据库或重启服务。

## 真实环境核对

- 正式后端和纸页面：b1965937b2e9018d2ec13d5ff344f4a6ef4f2400；自有 Worker：fad92c6b5cdd8cb12b9475e5c8864cb7a50d8c24，均 active。当前 shell 已在实际 CC 主机直接读取 systemd 状态；不是未经验证地假定 SSH 别名可用。
- 后端运行用户/组 yanlan-v03；Worker 用户 yanlan-v03-cc、组 yanlan-v03；ProtectHome=yes。systemd 255。
- 只读事务查询：正式迁移 31 条，最后 0030；0031/0032 尚未执行，应用角色与迁移授权目标一致。检查瞬间正常 Generation、轮换、唤醒活跃计数均为 0；这不是未来部署时空闲的保证。磁盘可用约 51 GiB，正式备份前仍需计算实际体积。
- Firebase JSON：用户指定文件存在、普通文件、非符号链接、root 所有、0600；两级父目录 root 所有、0700、非链接。仅在内存解析，类型为 service_account，项目 yanlan、预期专用服务账号、官方 token_uri 匹配，私钥字段和 key ID 存在。未输出或复制密钥。**这只是文件和元数据验证，不证明 Google 端 IAM 授权、密钥未撤销或推送成功**；用户已确认 IAM 及 API 启用，本轮未联网兑换凭据验证。
- 正式后端 push 关闭，未配置项目或 ADC 路径；新文件未被服务使用。
- 额度接口开关已开，但当前 Worker 没有独立授权路径，部署代码也仍旧。用户确认独立额度授权与聊天同账号；原聊天 profile 缺少可比对 UUID，故记录为“用户确认同账号”，不能把此前 metadata_match=false 解读为已证实不同账号。仍保留独立 profile 账号 pin 校验。
- 独立授权有 user:profile 和 refresh credential，但检查时 access token 已过期约 10 分钟；上次真实 HTTP200 是 2026-10-26T22:01:39Z，不代表现在仍可用。过期的是额度 access token，不是 Firebase 私钥或聊天凭据。目前没有自动续期实现，禁止声称长期免维护；正式启用前需要独立续授权，后续自动续期须验证官方 CLI 支持方式、单写入者及账号 pin，不擅自调用未验证的 refresh 端点。

## 凭据挂载设计（尚未安装）

仅后端 systemd drop-in 使用以下设置；不会重置已有 LoadCredential 列表，也不会修改 /root 权限：

```ini
[Service]
LoadCredential=yanlan-fcm.json:/root/.yanlan-secrets/fcm-sender.json
Environment=GOOGLE_APPLICATION_CREDENTIALS=%d/yanlan-fcm.json
Environment=FIREBASE_PROJECT_ID=yanlan
Environment=ANDROID_PUSH_ENABLED=false
```

systemd 管理器读取 root 文件并向该 unit 提供只读运行时凭据；环境变量仅放路径。网页、APK、Worker 不获得该私钥。凭据会供同一服务用户读取，不能声称能够防御该用户本身被攻陷。systemd 凭据不是自动密钥轮换，源文件替换后需在获批安全边界重载服务获得新副本。

使用**虚构 JSON**和临时 unit 执行 systemd-analyze verify，退出 0、无诊断；本机手册确认 LoadCredential 与 Environment 中 %d 语法。没有启动虚构 unit，没有将真实凭据交给测试。真实挂载及服务用户 ADC 读取仍须批准后验证。

参考：[systemd.exec Credentials](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html#Credentials)、[Firebase 官方 ADC/HTTP v1](https://firebase.google.com/docs/cloud-messaging/send/v1-api)。

## 本轮隔离复核

- 独立临时 PostgreSQL 集群，仅虚构资料：cc-worker-quota-auth、cc-worker-quota、android-push 共 3 文件、24 测试通过。
- restore-rehearsal.mjs 再次通过：0030→0032、重复迁移、真实 pg_dump/pg_restore、哨兵数据一致、关推送保留增量 schema 后再升级。
- 这不是正式数据库备份恢复证明，也不是完整旧发布产物兼容性演练。正式备份会涉及短维护窗口，本轮未获批准，因此未执行。
- 安全评估已修复原 7 high 与开发链 2 critical，见 security/assessment.md；候选根项目生产依赖 0 告警、全依赖仍 6 moderate 开发告警，不能宣称零风险。Android 子项目另有已记录 moderate，不在本轮修改范围。旧正式依赖和旧回退产物不能因候选扫描通过而被视为已修复。

## 一次受控上线的批准清单及顺序

1. **批准范围**：只涉及 Yanlan 后端 yanlan-v03-preview.service、纸页前端 yanlan-paper-ui-review.service、自有 Worker yanlan-v03-worker-preview.service。允许短维护窗口、正式备份的受限隔离恢复、0031/0032、上述组件更新/重启、独立额度续授权及账号 pin 配置、后端 LoadCredential 配置、真实 FCM 启用及用户主动测试通知。不包含其他服务、网络、DNS、APK 构建或收费模型测试。
2. 执行前 fetch 并重新比较正式 SHA 与候选继承关系，记录构建/配置/资源哈希；复核全部 CI 与安全扫描。制作保留安全依赖补丁且兼容增量 schema 的回退产物，实际运行测试，不能直接使用仍带已知漏洞的原始旧依赖。未通过不得进入切换。
3. 关闭新任务领取/新生成受理并等待现有聊天和维护任务自然完成；再次核验自有 Worker，不强杀、不重置 Session。仅必要的自有组件进入短维护窗口。遇到活跃任务或未知进程归属立即延后。
4. 一致性备份正式 DB、附件/头像、Skill/记忆持久化、配置、旧构建和必要 Session 绑定/状态；root 私有目录加密或严格权限保存，记录校验和。实际恢复到与生产完全隔离、禁用调度/推送且不连接模型的库及目录，比对表计数、内容摘要、序列、约束、迁移账本和文件清单。私有恢复资料不用于模型测试、不进入 Git。失败则保留旧版，不迁移、不切换。
5. 增量执行 0031_android_push、0032_message_read_state，核查有效应用角色对所有新表/序列实际权限，包含真实角色的受控事务回滚读写探针。核验旧聊天/记忆/Skill 仍可读取。保留 schema，不执行 down migration。
6. 先以 push=false 发布后端/Worker/纸页构建，原子切换且保留旧目录。新 Worker 的额度先关闭；检查登录、历史、附件权限、MCP 配置读取、SSE 恢复及实际运行 SHA。不自动运行付费模型。前端不修改 UI、不重建 APK；检查资源版本/缓存兼容。
7. 独立额度续授权：只在独立 profile 通过官方流程、保留既有代理、避免继承聊天 Token/API Key；必要时用户在浏览器确认同账号。检查权限、有效期、账号 pin 后配置 CC_QUOTA_AUTH_FILE 和 CC_QUOTA_EXPECTED_ACCOUNT_ID，开启 CC_QUOTA_ENDPOINT_ENABLED=1。不替换聊天凭据。查询频率受缓存/退避约束；失败不影响聊天，过期如实显示重新授权。
8. 安装上述后端凭据挂载，先保持 push=false 验证 ADC 路径/权限（不输出内容）。批准后才进行 Google 认证与有限发送验证，并开启 ANDROID_PUSH_ENABLED=true。只在 Preview 3 用户主动点击“测试通知”后发送一条无私人正文通知，不用 AI 生成消息测试推送。
9. 分别记录 FCM accepted、设备 received、system displayed、opened；接受不代表手机显示。再由用户测试已有唤醒和普通生成切后台，不自动调用模型。检查已读取消、前台当前聊天抑制、其他页面轻提示、点击解锁后跳转、注销/Token 更新及重试不触发模型。问题立即独立禁用对应功能。

## 回退与停止条件

- 额度：关 CC_QUOTA_ENDPOINT_ENABLED，仅停独立额度读取；不动聊天 token、Session 或代理。
- 通知：关 ANDROID_PUSH_ENABLED，停 outbox 领取；保留新设备、事件、回执、已读游标及消息，待发任务继续受 TTL/去重/有效性检查，不批量重放过期通知。已被 FCM 接受的通知不能承诺撤回。
- 登录/聊天/持久化/Session 严重异常：阻止相关新写入、保护最新数据，在安全边界切到已经实测且保留安全补丁的兼容回退产物。保留 0031/0032、新聊天和审核记录；不恢复旧 DB 覆盖新增资料、不删列、不重置原生 Session。
- 未完成正式备份恢复、补丁回退产物测试、角色权限或账号验证时，不允许切换。任何服务 SHA 不符、活跃任务无法安全结束、恢复不一致时停止操作。

## Preview 3 手机验收（上线获批后）

1. 保留现有 APK 和本地资料，打开设置→提供商→Claude P：核对五小时/每周**已用**百分比、重置时间和更新时间；无可靠字段不显示假 0%。
2. 设置→消息通知：申请系统权限、核对设备注册，主动点测试通知；分别在前台当前对话、其他页面、后台/锁屏检查，默认隐藏正文。
3. 点击通知应完成必要解锁/鉴权并进入对应聊天；重新联网仍从服务器取真实消息。通知权限拒绝、退出登录后不得泄漏私人内容。
4. 用户自行以真实聊天和原有唤醒确认消息持久化后才通知，沉默/失败不发成功通知；缓存统计仅显示真实返回值。本轮未声称这些真机项目通过。

当前无需重新提供 Firebase JSON、无需重建 APK。需要用户批准的是上述生产操作范围，额度续授权可能仍需要一次浏览器交互；其余在批准后继续自主执行。
