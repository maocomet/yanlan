# 需要猫猫完成的配置（不要把私钥、密码或Token发到聊天）

## 长期内测签名

请在自己可信的电脑上创建**仅供檐岚Preview**使用的证书；我不会在VPS替你创建正式或长期内测私钥。既有其他应用签名不可复用。

```sh
keytool -genkeypair -keystore yanlan-preview.jks -alias yanlan-preview -keyalg RSA -keysize 3072 -validity 10000
keytool -list -v -keystore yanlan-preview.jks -alias yanlan-preview
```

密码由命令交互输入，不要放在命令行或聊天。离线安全备份JKS、别名与密码，主副本由你保管。记录第二条命令的证书SHA256公开指纹。

在GitHub仓库 Settings → Environments 新建 `android-preview`，建议要求你本人审批。配置Environment Secrets：

| 名称 | 内容 |
|---|---|
| ANDROID_TEST_KEYSTORE_BASE64 | 你自己JKS的Base64 |
| ANDROID_TEST_STORE_PASSWORD | JKS密码 |
| ANDROID_TEST_KEY_ALIAS | yanlan-preview |
| ANDROID_TEST_KEY_PASSWORD | 对应密钥密码 |
| ANDROID_TEST_CERT_SHA256 | 公开证书SHA256指纹（64位十六进制，可去冒号） |
| ANDROID_FIREBASE_GOOGLE_SERVICES_BASE64 | 下一节下载的Android客户端JSON的Base64；不包含服务端私钥 |

Environment Variable `ANDROID_TEST_LAST_VERSION_CODE` 初始填 `0`；如已有真正签名Preview安装，须填它实际的版本号，不能靠清零绕过升级检查。第一次建议 version_code=2。后续每次成功内测构建使用更大的整数，保留公开构建报告与证书指纹。流水线还会检查私有Preview历史记录的最高版本及签名，不接受同版本重复构建冒充更新。

可以在你自己的电脑用 `base64 < yanlan-preview.jks | gh secret set ANDROID_TEST_KEYSTORE_BASE64 --env android-preview --repo maocomet/yanlan` 安全传到GitHub；其余用GitHub的Secret输入框，不要上传JKS到仓库或共享网盘。GitHub Runner只在临时目录解码，结束删除。未经你手动触发及Environment审批，不启动固定签名构建。

## Firebase Android配置

1. 在Firebase Console创建或选择你自己的项目，开启Cloud Messaging API，不需要为本次功能购买资源。
2. 注册Android App，包名必须是 **im.maomao.yanlan.preview**。若想在Debug渠道测试推送，另注册im.maomao.yanlan.debug，不混用客户端JSON。
3. 下载 `google-services.json`。配置为上述 `ANDROID_FIREBASE_GOOGLE_SERVICES_BASE64` Secret；可信本机构建可放在 `apps/android-client/android/app/src/preview/google-services.json`，该文件已被Git忽略。JSON是Android客户端配置，不是服务账号私钥；不要把服务账号JSON塞进APK。
4. 第一轮目标为具有正常Google Play服务的Android手机；通知权限被拒绝、系统强行停止、无网络或后台省电可能延迟/阻止FCM，不能靠本地JS保活解决。

## Firebase服务端凭据（另行批准部署后）

创建只用于檐岚通知发送的独立服务账号，授予该项目发送FCM消息所需最小权限；不要授予Owner/Editor。目标项目发送权限为 `cloudmessaging.messages.create`；可使用仅含必要权限的自定义角色，或官方文档列出的 `roles/firebasecloudmessaging.admin`，配置后核对实际权限范围（[官方IAM列表](https://docs.cloud.google.com/iam/docs/roles-permissions/firebasecloudmessaging)、[HTTP v1指南](https://firebase.google.com/docs/cloud-messaging/send/v1-api)）。优先采用官方支持的受控ADC/短期身份；确需JSON私钥时，由你安全保管，并通过安全文件渠道交给部署管理员，不能贴聊天、进Git或作为Android构建Secrets。

待你明确批准生产后端升级后，管理员才把服务端凭据放入仅Yanlan应用角色可读的服务端安全目录（示例 `/etc/yanlan-v03/private/firebase-service-account.json`，目录0700/文件0600并设置正确所有者），配置：

- `ANDROID_PUSH_ENABLED=1`
- `FIREBASE_PROJECT_ID=你的项目ID`
- `GOOGLE_APPLICATION_CREDENTIALS=服务端安全文件路径`

这一步涉及生产密钥、迁移0031和后端发布，**本轮不自动执行**。Android APK本地界面和普通聊天可以先验收；未升级后端时，通知设置应显示服务端未就绪，不影响PWA或普通聊天。

## 不能混为一谈的验收

Debug APK可以构建，但不是长期Preview。相同签名、包名及递增版本号的静态检查不是“真机升级保留资料已通过”。模拟FCM接受不是“手机系统通知已弹出”。没有Firebase和长期签名配置前，交付报告必须保持这些待验收状态。
