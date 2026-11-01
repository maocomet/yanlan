# TTS自主语音消息v1：实施与兼容方案

基线为 `97589895e42b`，继承上一轮 `a241320` 已发布功能；不从dev覆盖。新分支 `codex/yanlan-tts-voice-messages-v1`。

## 阶段与数据

1. 0036兼容增量迁移扩展既有provider_connection供应商约束，增加agent_voice_v1（CAS音色配置）、voice_message_v1（原消息的流解析/分段状态）、voice_job_v1（幂等合成任务及私有资源引用）、voice_preferences_v1（未来STT配置）。四表仍引用既有消息/Generation，不建立另一套聊天历史或Secret Store。
2. 原有Generation创建冻结音色连接/模型/参数（无密钥明文），增加短的可选协议提示并为提示预留输入空间；未配置伙伴不要求语音。不会给模型添加TTS工具。共读/维护输出不启用TTS协议。
3. Lifecycle仅解析assistant可见text事件，reasoning和tool结果不经过解析。合并后的delta同事务保存源文字、普通文字、分段和任务，再发布已有SSE事件的additive content/segments字段；message.completed及历史link保存人类可读原文、没有有效控制标签或音频URL。既有message_id与头像不拆分。
4. 后台持久化队列在闭合段提交后即可处理，不等待模型整轮结束。付费请求前原子claim，稳定hash包含原消息ID、片段位置、完整源文字与冻结配置。网络结果不明/进程终止的processing任务失败退回文字，不自动付费重试；音频写临时文件后rename、再公布ready。旧版本晚到结果不更新新正文，媒体读取再次核验原消息及归属/可见性。
5. Web复用纸张UI，46px单行语音胶囊，点击才播放、互斥播放、单独查看文字；纯文本继续使用原渲染器。分段DOM按索引保留，不因后续文字重播整段动效。短期合成状态仅在当前可见消息轮询、服务端是权威来源，不用浏览器触发合成。

## 安全和容量

默认每段300个Unicode字符、每Generation最多8段、并发2、请求30秒、单资源8MiB、缓存512MiB、每日20000字符（全服务共享，UTC计数）。均有有界环境配置；不是对模型真实能力的声明。超过限额整段回文字，不额外调用LLM。文本/配置哈希按消息版本隔离；旧音频不会顶替新文字。

沿用ProviderConnection加密保存和实时撤销门禁。第一版TTS地址只接受官方HTTPS地址；发送使用既有公网DNS/IP校验并禁止跳转，不开放任意URL。媒体需登录、主账号归属及消息可见性检查，private/no-store，支持单Range。未授权不能用音频URL读取内容。原始音频/私人文字不进诊断日志。

删除/正文变更后媒体立即不可读取，延迟清理7天以上失去来源的文件；孤儿文件有受控目录扫描清理，保留源消息和工具/Generation历史。全局`YANLAN_TTS_ENABLED=false`可停止新合成、旧ready音频仍可读，pending在客户端降级文字。无API密钥/无有效音色保持文字。

## 官方接口核对（2026-11-01）

- [ElevenLabs Stream Speech](https://elevenlabs.io/docs/api-reference/text-to-speech/stream)：xi-api-key，/v1/text-to-speech/{voice_id}/stream，model_id；采用文档默认MP3 44.1kHz/128kbps与eleven_multilingual_v2，不发送需要企业权限的零留存参数。
- [Fish TTS](https://docs.fish.audio/api-reference/endpoint/openapi-v1/text-to-speech)：Bearer，/v1/tts，model请求头、reference_id，MP3；采用明确的s2.1-pro，不依赖未知模型名的隐式回退。
- [ElevenLabs API Pricing](https://elevenlabs.io/pricing/api)：模型/订阅/字符计费不同，不把价格硬编码进账单或伪造实际金额。Fish官方价格页本次抓取不可用，不能确认账户实际单价/额度；需用户在提供商后台确认。程序字符预算只是防滥用上限，不保证具体费用。

## Android与回退

本阶段不构建APK、不改签名/FCM/Keystore。已检查NativeNetwork文本桥与PrivateMediaClient图像白名单：不能声称旧APK可直接播放新增音频。新共用前端在原生桥环境降级为文字，阶段B再做二进制媒体适配并单独授权固定签名构建。

新表可与旧代码共存；代码回退不删除表、不恢复旧数据库覆盖新消息。TTS连接不允许绑定聊天Runtime（既有provider/runtime校验）；回退旧界面看不到TTS配置/音频，但原文仍在原消息。正式切换前必须备份、隔离恢复、验证迁移角色权限与空闲边界，不触碰Claude版本/代理/独立服务。真正发布SHA与测试结果见后续交付记录，本文不代表已经上线。
