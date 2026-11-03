# 隔离验收部署证据

> 后续正式发布已完成，当前状态见 [production-release.md](production-release.md)；下文保留为当时的检查记录。

- 实际运行构建：`636354746d2933930890cac81ff1416de8af585c`。
- 分支：`codex/yanlan-eleven-v4-tts`，已推送；dev和PR#8均未合并。
- 验收入口：https://phrases-cognitive-xbox-montgomery.trycloudflare.com/tts-v4
- 退出新版测试路由：https://phrases-cognitive-xbox-montgomery.trycloudflare.com/tts-v4-exit
- 路由只在既有隔离验收主机生效，使用非认证的选路Cookie；所有实际API继续使用原会话鉴权。不改DNS/Tunnel，也未新增公网Tunnel。
- 新建明确 `_test` 后缀独立库，只执行既有迁移0000—0036；复用旧隔离PG基础设施，但不读取或迁移旧验收库，更不连接正式库。使用全新虚构账号和伙伴，无正式记忆、会话、附件或凭据。
- 后端及前端从独立不可变代码目录启动；只重新启动了原隔离验收前端以增加可退出的选路包装，旧测试后台与数据库仍保留。正式前后端、Yanlan自有Worker、独立Claude Gateway/Worker、GOST、Xray和Tunnel PID前后未变。
- 实际HTTPS烟雾：入口303、健康200且SHA正确、resources.js包含Turbo、未登录API401；真实测试账号登录200、真实数据库消息发送和模拟Provider Generation completed、历史可读。付费模型及TTS请求均为0（未安装语音凭据）。
- 公开HTTPS入口额外使用真实Chromium390px登录并确认最新打包界面及虚构聊天可见；截图见 live-preview-390.png。此项不代表Android真机或真实TTS验收。
- 专用测试登录资料保存在服务器私有目录的 `private/login.txt`，不提交仓库、不在部署日志输出密码/密钥。用户可安全索取此独立测试账号。账号用于此临时实例，不要使用正式账号密码。
- 真实TTS验收：用户在此实例自行添加ElevenLabs连接并填写Voice ID后发送，才会消耗真实TTS额度；聊天模型仍为本地模拟。测试实例每日最多1800字符、单轮最多一段、并发1。Key沿用既有加密数据库存储，不借用正式连接。

## 回退

移除本次给旧隔离前端添加的运行时systemd drop-in、daemon-reload并仅重启该隔离前端即可恢复旧测试界面；停止独立 `yanlan-tts-v4-acceptance-20261102.service` 即可停止新语音队列。独立测试库和私有文件保留，不做数据删除。不恢复生产数据库、不撤迁移、不重启正式服务。临时服务及运行时选路随VPS重启失效，需显式重新启动，不宣称这是长期正式入口。

## 未完成/不冒充验证

真实ElevenLabs账号的模型访问权、Voice ID兼容、音质和手机真机播放待用户少量验收。旧Android APK仍是既有文字降级；本轮没构建或更新APK。前端仍为每段ready后点击播放，不是同一段音频边生成边播。依赖安全门禁既有告警仍保留；本轮未修复、未声称全绿，也未正式发布。
