# 聊天、记忆手势和 Claude P 用量修复

2026-10-18。分支 `codex/yanlan-chat-memory-polish`，基于已部署的断网恢复版本 `0820967`，没有使用旧 dev 或未接后端的静态入口。

## 本轮七项

1. 具体聊天 Header 左侧改为“返回”，复用原导航栈返回上一级；右侧小屋保持。删除空闲页脚的“消息与附件发送到 CC…”文字，保留发送失败、停止、连接恢复等必要状态提示。用户消息右侧使用当前用户的实际头像，32px，与 AI 一致；长气泡保持头像顶对齐。保留行内编辑、Markdown、附件及字体缩放。
2. 固定记忆滑动保存：旧手势要求触点落到轨道最左侧 2px 内，手机上极易视觉上拉完却未触发；改为以手柄有效行程计算，完整滑到左端触控区才保存，并在抬手时重新核对最终坐标。半程仍不保存。修复子元素隐式触摸捕获冒泡导致手势被误清除的问题；失败时原编辑文字保留，继续使用原后端更新接口。
3. 移除河流划分星空/天空/海洋的 portal 页面。原三类记忆入口仍在联系人记忆页，直接进入各自页面；各页面返回直接关闭并回到联系人设置，Escape 同理。默认入口降落星空，不再产生河流页面。这是前端入口调整，不是清空或替换记忆数据库。
4. 人物卡片：横向滑动使用 pointer capture，保留原生纵向滚动；忽略子元素捕获切换造成的 lostpointercapture 冒泡。允许从事件按钮区域开始滑动，并抑制拖动后的点击，避免误开事件编辑。右滑显示当前人物自己的事件，左滑回资料，原键盘操作保留。
5. Claude P 输入：只读核对真实用量元数据发现多次 input_tokens=10，同时其中一次 cache_read_tokens=39743；没有读取聊天或私人记忆。Anthropic 原 input_tokens 只表示未缓存输入。新结果在三个官方字段完整时计算 `input_tokens + cache_read_input_tokens + cache_creation_input_tokens`，作为显示的总输入；derived_fields 标明派生，原计数均来自公开 result.usage，不估算、不请求模型。仍只有输入、输出、缓存读取三项；不显示缓存建立单独字段。旧记录缺少缓存写入数据，不能重算，不伪造补齐。字段不完整时保留原计数。缓存读取是总输入的子集，不是需要再次相加的额外输入。
6. 三点加载旁增加轻量呼吸状态文字：用户消息/生成提交等待确认显示“发送中”；服务端接受、等待公开输出显示“思考中”；真实 text.delta 到达显示“回复中”；停止期间保留“停止中”，结束/异常移除。两种模式消费同一真实事件链路，不模拟 token 或推理；没有公开思考时不会编造内容。支持减少动态效果。
7. 外观字号输入恢复同行最右，宽约 62px、高约 38px；用更明确的表单选择器覆盖通用 grid label 规则。原 1–100、持久化、用户气泡/正文/更小思考字体逻辑保持。

官方计数依据：[Claude Prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)。动效参考：[assistant-ui Elements / Thinking indicator](https://www.assistant-ui.com/elements)，只借鉴状态文字与轻量节奏，不安装或迁移框架。

## 文件与提交

- `prototypes/diary-v1/app.js`、`style.css`：实际连接版共用的纸页渲染器，Header、头像、阶段提示、字体布局。
- `ui/diary/live.js`：将真实 flow 阶段绑定到渲染器，公开事件推进状态，删除空闲说明。
- `ui/memory-scene.js`、`ui/star-save.js`：移除 portal 及修复两类触摸手势。
- `src/cc-worker/public-usage.ts`、`ui/reply-usage.js`：公开计数合计及可解释的 tooltip。
- 对应浏览器、用量和隔离数据库测试文件。
- `c73637f`：UI、记忆触摸与生成阶段。
- `4162653`：Claude P 总输入计数。
- 后续测试修正仅分离之前人工缓冲 SSE 的测试条件，保证阶段检查观察真实到达的增量，不通过延迟已完成回复来制造动画。

## 验证与边界

- `node prototypes/paper-ui-review/browser.test.mjs`：35/35，包含真实 Chromium touch 事件右滑/左滑、四份固定资料完整触摸拖动后保存重读、半程不写、无 portal、移动端/桌面及减少动态。
- `npx vitest run tests/public-cli-usage.test.ts tests/cc-worker-protocol.test.ts tests/cc-worker-server.test.ts tests/external-runtime.test.ts tests/reply-usage-client.test.ts`：57/57；包含合计、缺字段不捏造、0、溢出保护及公开协议链路。
- 隔离数据库：记忆测试 14/14、事件/用量查询测试 4/4，共 18 项。包含四份资料实际持久化与跨助手越权写入拒绝。
- `node ui/diary/browser.test.mjs`：107/107；覆盖头像对齐、返回入口、两模式阶段文字、行内编辑、断网恢复、字号布局、设置和多尺寸回归。
- `npm run typecheck`、`npm run build`、`npm run lint`：通过。移除 portal 后，lint 检出其遗留导航 helper 未再使用，已删除该无效 helper 并重新通过 35 项记忆浏览器检查。

数据库测试只使用 `/tmp/yanlan-features-pg` 的隔离库 `yanlan_features_20261017_test`，没有对验收或正式库运行测试截断/迁移。触摸浏览器使用明确 mock 数据，数据库用虚构助手与记忆；未改真实记忆。没有真实模型请求或私人对话/思考读取。

本轮不修改 Claude P session/resume/fork、Provider 请求、工具审批、记忆召回规则或数据库 Schema。没有实现新功能领域。

## 人工验收

1. 从聊天列表进入会话，点击返回确认回原页；检查无旧页脚说明、自己的实际头像位于气泡右侧顶部。
2. 普通 API 和 Claude P 各发一条消息，观察发送中→思考中→回复中；正常结束、主动停止、错误后加载消失。未提供公开思考的模型仍不出现虚假思考文字。
3. 伙伴→记忆→星空，依次编辑 AI 档案、猫猫档案、纪念日、亲密偏好：半程松手不保存，完整从右向左拉过三颗星才保存；关闭重进检查。真实记忆修改应由用户自行验收，本次未代写。
4. 海洋点人物卡片，右滑查看该人物事件，左滑回资料；点击事件仍可编辑，拖动不能误点编辑。
5. 各记忆页面返回直接回伙伴设置，不出现河流分区页。
6. 外观字号输入与文字同行；修改后检查用户/AI 字号、较小思考字号及头像对齐。
7. 新 Claude P 回复检查总输入和缓存读取；旧记录仍可能是 10，属于旧字段含义与缺数据，不宣称已回填。


## 独立验收部署

入口：https://dish-fall-mixed-proc.trycloudflare.com/ ，刷新后使用；`/review/` 仅为明确 mock 数据演示。外网手机尺寸浏览器已验证纯虚构卡片的完整触摸保存、加载的新资源与无页面异常，没有写入真实数据库，也没有模型请求。

后端与专属 Worker：`3237d60cdbfa7588fc8d68d6238f1fbe0be151fb`；最终独立前端：`4357bc11d552d51d9ec810b6e36b8e1033ef4013`，后者仅额外删除旧 portal 未使用 helper，没有后端代码差异。两个版本均含本轮全部功能提交。交付报告提交不再改变业务代码。

已更新：`yanlan-v03-preview.service`、`yanlan-v03-worker-preview.service`、`yanlan-paper-ui-review.service`。原 `yanlan-diary-connected.service` PID 1228194、隧道 PID 1234797 未变；RikkaHub Gateway PID 881334、Worker PID 836404 未变且 active。没有正式入口、域名、DNS 切换。

备份 `/var/backups/yanlan-v03/20261018T044413Z`，恢复验证库 `yanlan_v03_stream_restore_20261018t044414z_test`，恢复校验与 5 个附件/头像校验和通过。Worker 会话文件归档不承诺活动状态原子快照。无 Schema 修改、无正式库迁移。

回滚：上一整套前后端版本 `1305bc4646e0f24a0166d2a849557e63ff1b788a` 保留。确认无活动生成后恢复其 backend unit/current 指针、对应独立 UI unit，仅重启自己的 Yanlan 验收服务；不覆盖数据库、不删除真实记忆、附件或备份。

日志：`/tmp/yanlan-polish-chat-browser-final.log`、`/tmp/yanlan-polish-memory-browser-final.log`、`/tmp/yanlan-polish-unit.log`、`/tmp/yanlan-polish-memory-db-final.log`、`/tmp/yanlan-polish-db.log`、`/tmp/yanlan-polish-lint-clean.log`。

完成度：代码及自动化验证通过，独立验收部署及外网纯虚构 UI 验证通过；真实模型新回复用量、真机手感和用户真实资料保存仍待用户人工验收。旧 Claude P 回复不回填缺失计数；“总输入”是该次 CLI 结果报告的累计处理输入，不等同于最后一轮上下文窗口长度。
