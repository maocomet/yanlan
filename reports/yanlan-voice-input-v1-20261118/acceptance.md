# 语音输入 V1 · 怎样验收

本轮只开发，**没有正式网址、没有生产更新、没有 APK**。Draft PR 合并/部署需另行批准。截图在 [browser](browser/)；交互使用真实 diary 页面，下面的本地预览不是静态 Demo。

## 本机交互预览（开发者执行）

准备 Node 24、PostgreSQL 16 + pgvector 0.8.2、系统 ffprobe。只提供一个**隔离的本机 `_test` 数据库**作为建库连接，绝对不用生产连接。可自行使用一次性本机容器：

```bash
docker run --rm --name yanlan-voice-dev-pg \
  -e POSTGRES_USER=fixture -e POSTGRES_PASSWORD=fixture-only \
  -e POSTGRES_DB=yanlan_voice_test -p 127.0.0.1:55489:5432 \
  pgvector/pgvector:0.8.2-pg16
```

另一终端，在本分支根目录：

```bash
npm ci
npm run build
VOICE_INPUT_PREVIEW=1 \
TEST_DATABASE_URL=postgresql://fixture:fixture-only@127.0.0.1:55489/yanlan_voice_test \
node tests/browser/voice-input.browser.mjs
```

脚本只监听 `127.0.0.1`，打印实际随机端口、本次虚构账号和临时密码。浏览器打开该地址登录，进入虚构伙伴和聊天。Ctrl-C 会关闭实例并删除**它自己创建的随机测试库和临时附件目录**，不删除连接所指的种子库。这里麦克风、MediaRecorder、波形、上传、数据库、消息与 SSE 是真实实现；**ASR、Ears 返回内容和普通聊天模型均是明确的虚构 mock**，不会向云端发录音/调用收费模型。请勿把它当真实转写效果验收，也不要把该本机端口直接开放公网。远端手机预览需另行安全入口授权；本轮没有创建公网入口。

## 操作清单

1. 文字输入：多行、中文选字、长文本、附件按钮、发送/停止；确认上层文字、下层操作，窄屏无横向溢出。
2. 点麦克风：折叠成一行；回到文字仍保留原草稿。首次授权麦克风后再长按；拒绝权限应说明原因，不能发消息。
3. 按住说话：中央麦克风、计时和真实波形。上滑取消；松手出现预览，聊天没有新消息。试听/暂停、重录、取消都可操作。
4. 转成文字：只把 mock 转写追加至原文字草稿，自己编辑后再发送，不调用完整 Ears，不自动产生 Generation。
5. 发送语音：上传并转写就绪后，经原消息与生成链路发送。用户消息下方有纸张语音胶囊；点击播放，展开「转写」只读取该音频的私有结果。
6. 录好后刷新：同账号同聊天恢复 Blob 草稿。切另一聊天不能带过去；回到原聊天可恢复。退出账号后草稿清理。
7. 录音时切后台、返回或关闭页面：麦克风停止，不后台偷录。上传丢响应后手动重试先核对已有结果，不重复创建消息/ASR。
8. 360/390/430px、桌面、系统深浅偏好、减少动画、触屏上滑、空格/Enter 长按与 Esc、软键盘、系统返回。

## 上线前单独批准与真机项目

- 生产后端/前端部署及服务器 Ears 配置。需要受信 HTTPS Ears base、受保护 Token 文件，选择实际 `authenticated-adapter` 协议；不要把 API Key 或 Ears 地址放前端。旧 upstream 若带 speaker 字段需匹配经核验的 owner label。
- STT 在现有设置→功能模型选择支持 `/audio/transcriptions` 的 OpenAI 兼容连接和转写模型。真实上传音频属于向该连接外发，必须先确认用户选择及费用。
- 核验生产 ffprobe 可用；缺失时语音格式验证会拒绝而不会假成功。不因本轮安装/重启 Ears 或改服务器软件。
- 真 Ears 鉴权、声纹模型/主人验证、中文 ASR、语气结果、限流与未知结果仍未实测。任何声纹拒绝都不能转到另一家 ASR。
- Android 新权限、后台/来电/锁屏、Keystore 媒体播放和系统授权须下一次获准构建后在真机验收；本轮没有构建、签名或替换 Preview。iOS Safari 也未真机验收。

服务端无新迁移；回退保留所有已发音频、附件、转写与聊天。语音不可用时文字与原附件功能继续使用，不要求卸载或清库。
