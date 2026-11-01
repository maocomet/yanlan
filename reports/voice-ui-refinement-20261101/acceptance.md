# 音色、附件及设置 UI 小修

分支 `codex/yanlan-voice-ui-refinement`，继承 `bafbaec`；业务构建 `2e8a11779e4c2b48368f25004a5adf4c5b6ce2f9`。

## 五项改动

1. ElevenLabs / Fish 既有连接编辑页在保存前增加无箭头手风琴“启用模型”。所选模型通过既有版本化偏好 `tts_models[connection_id]` 保存，后端创建下一轮语音配置时读取并冻结。旧 Generation 和已合成音频不变。沿用原 URL、加密密钥连接，不新增表或密钥存储。没有账户模型探测或真实付费调用。
2. 伙伴基础信息的语音设置改为“语音提供商”和独立“音色 ID”手风琴，无额外连接选择。保留已有有效连接；新选择按提供商使用首个启用连接。输入框受现有表单宽度约束。移除纸页手风琴标记及基础信息选择器的装饰箭头，键盘与原交互保留。
3. 本地工具轮换在首帧渲染禁用的真实开关，读取后以服务器状态替换；不以省略号代替。加载时不可误操作。
4. 发送后的附件进入消息内部布局，用户正文下、时间上。受保护图片使用原鉴权内容接口直接展示，点击原链接预览；其他文件名限制两行且可换行，完整名称保留 title。输入区待发送附件也限制宽度。重复流式绘制不重新创建未变化的图片节点。
5. 设置页删除连接/MCP/Skill/存储/图库各行的第二行提示，不再保留空 small，沿用等长实线分隔；应用信息移除三角标记，原安装与未实现更新提示仍保留。

## 必要验证

- TypeScript、构建、Lint 和 diff 空白检查通过。
- 隔离 PostgreSQL 新增专项用例 1 项通过：连接模型进入新配置、既有快照不变、未知模型安全回默认。其余无关数据库用例未重复执行。
- 真实 Chromium 27 项检查通过，包括原有语音播放/互斥、连接表单、音色保存、模型选择真实进入后端、轮换首帧开关、图片位置、超长文件名及360/390/430/1024宽度。模拟音频及虚构资料，没有真实模型/TTS成本。
- 本轮没有触发远程 CI 或 Android 构建；测试结果为本地隔离实测，不冒充手机真机通过。
- 截图：[音色设置](voice-settings-refined.png)、[图片与文件](attachments-refined.png)、[设置列表](settings-refined.png)。

模型选项按实施时官方文档中已核对的单说话人 API 参数整理，不表示当前账号一定拥有每个模型权限：
[ElevenLabs Stream Speech](https://elevenlabs.io/docs/api-reference/text-to-speech/stream)、[模型资料](https://elevenlabs.io/docs/overview/models)、[Fish TTS](https://docs.fish.audio/api-reference/endpoint/openapi-v1/text-to-speech)。ElevenLabs 列出 Multilingual v2、Flash v2.5、Turbo v2.5、v3；Fish 列出 S2.1 Pro、免费开发档、S2 Pro、Drama3、旧S1。

## 发布与回退

已发布至 https://miao.maomao.im 。前后端 systemd 实际工作目录与后端 health build 均为 `2e8a11779e4c2b48368f25004a5adf4c5b6ce2f9`，ready 检查正常。备份已在隔离库实际恢复并逐项校验1902份文件；切换前后原业务表指纹不变。自有 Worker 依赖重启但仍使用原 `7a9088b` 构建，Claude二进制/代理哈希及无关服务进程不变。没有新增数据库迁移，保持0036/37条迁移。保留既有业务数据及旧产物；偏好新增字段不修改聊天、记忆、Skill或Session。回退可切回前后端 `e4ca198`，无需删除任何字段、恢复旧数据库或覆盖上线后数据；原TTS默认模型仍能正常读取旧数据。

手机验收：刷新PWA；修改连接模型并保存；伙伴基础信息填音色ID；确认本地工具刚打开即有开关；发一张图片和长文件名，图片在正文与时间之间且没有横向撑宽；检查设置列表。APK仍使用其打包版本，本轮未更新。真实供应商可用性、手机图片/音频策略仍需用户实测。
