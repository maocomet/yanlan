# PR #37 · 第二轮语音 UI 细修

按 `docs/tasks/yanlan-voice-input-v1-ui-polish-20261118.md`，在原语音分支快进同步任务书 `7360b0a` 后施工。未合并、未正式发布、未构建 APK。

## 四项改动

1. 用户语音采用现有语音胶囊旁的手绘「查看文字」按钮，44×48px 热区，`aria-expanded/controls`，按需鉴权读取。正文→细线→11px 语气小字；仅 `tone_status=available` 且有实际内容才显示细线及语气。状态随该消息组件保留，处理/失败可收起重试，不影响播放。
2. 真实模板原来无条件创建 `.message-text`，导致附件旁空泡；现在无可见文本/语音段时不创建正文容器。流式文本到达后按需创建，保留思考、状态、附件和元信息；纯附件与头像同排。最后一条消息编辑器在用户明确进入编辑时才建立必要容器，避免无正文时空引用。
3. 预览删除常驻提示，重录/取消/转文字/发送改为同排四枚手绘 SVG，48px 高、可访问名称/标题/焦点、禁用态与轻微按压反馈。错误与上传/转写状态仍保留。
4. 语音底栏为48px键盘按钮 + 剩余宽度的 `speak`；辅助录音说明及原长按状态机不变。移除键盘按钮旧 `voice-text` 类名冲突。

复用原 paper/ink/rule/blue、voice-capsule、voice-transcript-button、voice-transcript 及 reduced-motion。没有新增 UI 库，不改 Ears/STT/声纹/鉴权/发送幂等/草稿存储/Claude P/助手 TTS 协议。

## 验证

- 修改的 JavaScript 语法、相关 ESLint、`git diff --check` 通过。
- 48 项真实 Chromium + 独立 PostgreSQL 交互断言通过：真实 MediaRecorder/Web Audio（合成麦克风），权限拒绝、触控上滑取消、试听、重录、STT、上传未知结果核对、草稿恢复、正常 Generation/SSE、私有音频鉴权、转写折叠/语气/失败重试、纯附件和混合消息历史重载、空白消息拒绝、清理和减少动画。
- 360/390/430/1024px 四图标同排且无水平溢出；390×480 模拟较矮可视区，键盘图标恢复原草稿及焦点。**未模拟 Android 系统中文键盘，需手机实测**。
- ASR、Ears 和聊天模型仍为 Mock，付费请求0；后端/数据库结构没有修改，不重复跑无关服务/模型测试或构建 APK。

截图：`browser/speak-390.png`、`preview-360/390/430.png`、`transcript-tone-390.png`、`sent-390.png`、`attachments-390.png`；断言 `browser/evidence.json`。截图是虚构内容与合成录音，非真机验收。

## 手机预览更新

仅更新原独立预览的前端资源，独立后端仍为 `d9e2f08`，现有测试账号、数据库、录音保持不变。不重启正式或预览后端，不修改生产数据、Ears 或 Tunnel。正式站点未改变。前端版本与公网烟雾结果在切换后记录。

验收：刷新原预览→虚构蓝莓伙伴→语音验收，检查键盘+speak、四图标，发送仅语音，侧边按钮展开/收起。再试纯图片/附件与图文；留意头像旁无空泡。Mock 返回固定转写/语气，并非真实识别，请勿录私人内容。

## 实际预览与回退

- URL 保持： https://charms-readings-ian-research.trycloudflare.com （原临时账号/密码不变，刷新后进入新版；限时至原预览到期约11月21日）。
- 前端实际覆盖层：`6bab39b95a5081bbb820437ce0e3c20173fa97ff`；独立 Mock 后端仍 `d9e2f08`。5个实际UI资源逐字节核对通过。
- 只在任务专属预览目录使用不可变前端资源 + 原子 `frontend-current` 指针；没有重启后端、数据库或 Tunnel，没有迁移/清理任何测试记录，更没有更改正式服务。
- 公网 HTTPS 11 项检查通过：原账号登录、键盘/speak、取消、360/390/430四图标、试听、纯语音无空泡、转写与语气折叠、音频仍需鉴权。新增的“虚构 UI 细修验收”聊天仅用于合成音频展示，不影响原“虚构语音验收”。
- 公网截图：`browser/public-ui-icons-390.png`、`browser/public-ui-transcript-390.png`；断言 `browser/public-ui-polish-evidence.json`。
- 预览回退只需把该专属前端指针切回保留的旧资源，不回退数据库、不重启后端、不触碰正式服务。操作细节留在私有运维目录。
- CI：[44303374931](https://github.com/maocomet/yanlan/actions/runs/44303374931)，运行中；当前报告没有将其写成通过。

PR #37 保持 Draft / NOT MERGED / NOT DEPLOYED；手机真机手感由用户验收。真实 Ears 声纹未就绪的原结论不变，本轮没有改变或绕过声纹策略。

### 最终编辑兼容补查

- 补丁 `19a8d58eb0da9e4421b30b577799a395377ca0b9`：进入纯语音的“最后消息编辑”时暂时移除附件首行布局标记，附件置于编辑器下方；取消后恢复纯附件布局。
- 此补丁已原子更新到同一手机预览，后端/PID/数据库/账号均未改变；5个公网资源再次逐字节核对通过。最终前端SHA为 `19a8d58`，后端仍 `d9e2f08`。
- **公网增加3项真实UI检查通过**：纯语音最后消息编辑无空引用、附件不与编辑器重叠、取消后没有空泡。未提交编辑或启动新生成。证据 `browser/public-editor-evidence.json`。因此公网检查共14项。
- `6bab39b` 的 [CI 44303374931](https://github.com/maocomet/yanlan/actions/runs/44303374931) 已 SUCCESS；最终一行编辑布局补丁的 [CI 44304097757](https://github.com/maocomet/yanlan/actions/runs/44304097757) 仍在运行，不能把上一候选绿灯代替本候选结果。该补丁的针对性公网浏览器检查与相关ESLint已通过。
